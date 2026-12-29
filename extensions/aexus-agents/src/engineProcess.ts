/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as cp from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/**
 * Escapes an argument for Windows `CreateProcess` + `cmd.exe /d /s /c "..."` (`windowsVerbatimArguments: true`)
 * so paths with spaces and arguments containing quotes or cmd metacharacters (`%&|<>()^`) never split or expand,
 * while avoiding Node 24's `EINVAL` on direct `.cmd`/`.bat` spawns (CVE-2024-27980).
 */
/**
 * Checks whether a `.cmd`/`.bat` executable and its arguments can be passed safely via
 * `cmd.exe /d /s /c "..."` without risking BatBadBut / batch metacharacter injection.
 */
function canUseWinCmdSafely(executable: string, args: readonly string[]): boolean {
	if (/[\r\n\0"&|<>^()%!]/.test(executable)) {
		return false;
	}
	// Reject quotes & batch metacharacters (prevents BatBadBut / CVE-2024-27980 `\"&cmd` injection).
	return args.every(a => !/[\r\n\0%"&|<>^()!]/.test(a));
}

function escapeWinCmdToken(arg: string, isCommand = false): string {
	if (isCommand) {
		return `"${arg.replace(/"/g, '')}"`;
	}
	let escaped = arg.replace(/(\\*)"/g, '$1$1\\"');
	escaped = escaped.replace(/(\\+)$/, '$1$1');
	escaped = `"${escaped}"`;
	return escaped.replace(/[()%!^"<>&|]/g, '^$&');
}

async function resolveWindowsCommandIfBare(cmd: string, env: NodeJS.ProcessEnv): Promise<string> {
	if (process.platform !== 'win32' || !cmd || path.isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\')) {
		return cmd;
	}
	if (/\.(exe|cmd|bat|com|ps1)$/i.test(cmd)) {
		return cmd;
	}
	const rawPath = env.Path ?? env.PATH ?? '';
	const dirs = rawPath.split(path.delimiter).map(d => d.trim().replace(/^"+|"+$/g, '')).filter(Boolean);
	for (const dir of dirs) {
		for (const ext of ['.exe', '.cmd', '.bat', '.com', '.ps1']) {
			const candidate = path.join(dir, cmd + ext);
			try {
				const st = await fs.stat(candidate);
				if (st.isFile()) {
					return candidate;
				}
			} catch { /* continue */ }
		}
	}
	return cmd;
}

/**
 * Unwraps Windows npm/node `.cmd` shims (`"%dp0%\node_modules\...\cli.js" %*` or `"node.exe" "script.js" %*`)
 * so Node CLI agents spawn directly via `CreateProcessW` without going through `cmd.exe` (which truncates
 * multiline CLI arguments at `\n`).
 */
async function tryUnwrapWindowsCmdNodeShim(cmdPath: string, env: NodeJS.ProcessEnv): Promise<{ nodeExe: string; jsEntry: string; useElectronAsNode: boolean } | undefined> {
	try {
		const st = await fs.stat(cmdPath);
		if (!st.isFile() || st.size > 32 * 1024) {
			return undefined;
		}
		const content = await fs.readFile(cmdPath, 'utf8');
		const cmdDir = path.dirname(cmdPath);

		const dp0Match = content.match(/"%(?:~)?dp0%?\\([^"]+\.(?:c|m)?js)"\s+%\*/i);
		if (dp0Match) {
			const jsEntry = path.resolve(cmdDir, dp0Match[1].replace(/\\/g, path.sep));
			const stJs = await fs.stat(jsEntry).catch(() => undefined);
			if (stJs?.isFile()) {
				const siblingNode = path.join(cmdDir, 'node.exe');
				const stSibling = await fs.stat(siblingNode).catch(() => undefined);
				if (stSibling?.isFile()) {
					return { nodeExe: siblingNode, jsEntry, useElectronAsNode: false };
				}
				const pathNode = await resolveWindowsCommandIfBare('node', env);
				if (/\.exe$/i.test(pathNode)) {
					return { nodeExe: pathNode, jsEntry, useElectronAsNode: false };
				}
				return { nodeExe: process.execPath, jsEntry, useElectronAsNode: true };
			}
		}

		const directNodeMatch = content.match(/^"([^"]*node(?:\.exe)?)"\s+"([^"]+\.(?:c|m)?js)"\s+%\*\s*$/im);
		if (directNodeMatch) {
			const nodeExe = directNodeMatch[1];
			const jsEntry = directNodeMatch[2];
			const [stNode, stJs] = await Promise.all([fs.stat(nodeExe).catch(() => undefined), fs.stat(jsEntry).catch(() => undefined)]);
			if (stNode?.isFile() && stJs?.isFile()) {
				return { nodeExe: nodeExe, jsEntry, useElectronAsNode: false };
			}
		}
	} catch { /* fallback to cmd.exe */ }
	return undefined;
}

function killSingleProcess(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(pid, signal);
	} catch { /* already exited */ }
}

function killPosixProcessGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
		return;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
			return;
		}
	}
	killSingleProcess(pid, signal);
}

function isSameExecutablePath(candidate: string, current: string): boolean {
	if (!candidate || !current) {
		return false;
	}
	if (candidate === current) {
		return true;
	}
	if (!path.isAbsolute(candidate) && !candidate.includes('/') && !candidate.includes('\\')) {
		return false;
	}
	const resolvedCandidate = path.resolve(candidate);
	const resolvedCurrent = path.resolve(current);
	return process.platform === 'win32'
		? resolvedCandidate.toLowerCase() === resolvedCurrent.toLowerCase()
		: resolvedCandidate === resolvedCurrent;
}

async function main(): Promise<void> {
	// Node IPC tracks the host lifetime without consuming the engine's stdio protocol.
	const [rawExecutable, ...args] = process.argv.slice(2);
	const env: NodeJS.ProcessEnv = { ...process.env };
	const requestedRunAsNode = env.AEXUS_ENGINE_RUN_AS_NODE === '1';
	delete env.AEXUS_ENGINE_RUN_AS_NODE;
	delete env.ELECTRON_RUN_AS_NODE;
	delete env.NODE_CHANNEL_FD;
	delete env.NODE_CHANNEL_SERIALIZATION_MODE;

	const isPosix = process.platform !== 'win32';
	const reapTreeOnDisconnect = env.AEXUS_REAP_TREE_ON_DISCONNECT !== '0';
	let child: cp.ChildProcess | undefined;
	let terminatedBeforeSpawn = false;
	const pendingTerminateRef: { fn?: (signal: NodeJS.Signals, killTree: boolean) => void } = {};
	let preKillTreeRequested = false;
	let prePreserveTreeRequested = false;

	const dispatchEarlyOrLive = (signal: NodeJS.Signals, killTree: boolean): void => {
		if (pendingTerminateRef.fn) {
			pendingTerminateRef.fn(signal, killTree);
		} else {
			terminatedBeforeSpawn = true;
			process.exit(0);
		}
	};

	process.on('SIGTERM', () => {
		if (!prePreserveTreeRequested) {
			preKillTreeRequested = true;
		}
		dispatchEarlyOrLive('SIGTERM', preKillTreeRequested);
	});
	process.on('SIGINT', () => {
		if (!preKillTreeRequested) {
			prePreserveTreeRequested = true;
		}
		dispatchEarlyOrLive('SIGINT', preKillTreeRequested);
	});
	process.on('SIGHUP', () => {
		if (!prePreserveTreeRequested) {
			preKillTreeRequested = true;
		}
		dispatchEarlyOrLive('SIGTERM', preKillTreeRequested);
	});
	process.on('disconnect', () => {
		if (!pendingTerminateRef.fn) {
			if (!prePreserveTreeRequested) {
				terminatedBeforeSpawn = true;
				process.exit(0);
			}
			return;
		}
		if (!prePreserveTreeRequested && reapTreeOnDisconnect && child && child.exitCode === null && child.signalCode === null) {
			preKillTreeRequested = true;
			pendingTerminateRef.fn('SIGTERM', true);
		}
	});
	process.on('message', (msg: unknown) => {
		if (msg && typeof msg === 'object' && (msg as { type?: unknown }).type === 'terminate') {
			const sig = (msg as { signal?: unknown }).signal;
			const explicitKillTree = (msg as { killTree?: unknown }).killTree === true;
			if (explicitKillTree) {
				preKillTreeRequested = true;
				prePreserveTreeRequested = false;
			} else if (!preKillTreeRequested) {
				prePreserveTreeRequested = true;
			}
			dispatchEarlyOrLive(sig === 'SIGINT' || sig === 'SIGKILL' ? sig : 'SIGTERM', preKillTreeRequested);
		}
	});

	const executable = await resolveWindowsCommandIfBare(rawExecutable, env);
	if (terminatedBeforeSpawn) {
		process.exit(0);
	}

	// Preserve ELECTRON_RUN_AS_NODE=1 when spawning our own Electron/Node executable (or when explicitly
	// requested via AEXUS_ENGINE_RUN_AS_NODE=1), so helper scripts like codex-proxy.cjs run as Node
	// instead of launching a second Electron GUI instance that forwards script args as editor tabs.
	const preserveElectronAsNode = requestedRunAsNode || isSameExecutablePath(executable, process.execPath);
	if (preserveElectronAsNode) {
		env.ELECTRON_RUN_AS_NODE = '1';
	} else {
		delete env.ELECTRON_RUN_AS_NODE;
	}

	if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
		const unwrapped = await tryUnwrapWindowsCmdNodeShim(executable, env);
		if (terminatedBeforeSpawn) {
			process.exit(0);
		}
		if (unwrapped) {
			const childEnv = unwrapped.useElectronAsNode ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env;
			child = cp.spawn(unwrapped.nodeExe, [unwrapped.jsEntry, ...args], {
				stdio: 'inherit',
				env: childEnv,
				windowsHide: true,
			});
		} else if (canUseWinCmdSafely(executable, args)) {
			const comspec = env.ComSpec || path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
			const innerCmd = [escapeWinCmdToken(executable, true), ...args.map(a => escapeWinCmdToken(a, false))].join(' ');
			child = cp.spawn(comspec, ['/d', '/s', '/c', `"${innerCmd}"`], {
				stdio: 'inherit',
				env,
				windowsHide: true,
				windowsVerbatimArguments: true,
			});
		} else {
			// Fail closed: invoking a non-Node `.cmd`/`.bat` wrapper via cmd.exe OR PowerShell still delegates through
			// cmd.exe, where embedded quotes / `%VAR%` / `&|<>^()!` / newlines allow BatBadBut command injection.
			process.stderr.write(`Refusing to launch Windows batch wrapper "${executable}" with unsafe shell metacharacters. Configure a native .exe or Node CLI path instead.\n`);
			process.exit(1);
		}
	} else if (process.platform === 'win32' && /\.ps1$/i.test(executable)) {
		const psExe = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
		child = cp.spawn(psExe, ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', executable, ...args], {
			stdio: 'inherit',
			env,
			windowsHide: true,
		});
	} else {
		// Dedicated POSIX process group (`detached: true`) ensures `-child.pid` kills the CLI and ALL
		// grandchild subshells/compilers without prematurely killing this supervisor before SIGKILL escalation.
		child = cp.spawn(executable, args, {
			stdio: 'inherit',
			env,
			windowsHide: true,
			detached: isPosix,
		});
	}

	if (child.pid && typeof process.send === 'function') {
		try {
			process.send({ type: 'spawned', pid: child.pid });
		} catch { /* parent IPC may have closed */ }
	}

	let terminating = false;
	let terminatingTree = false;

	const terminate = (initialSignal: NodeJS.Signals = 'SIGTERM', killTree = false) => {
		if (!child.pid) {
			process.exit(1);
			return;
		}
		if (process.platform === 'win32') {
			if (!killTree) {
				try { child.kill(initialSignal); } catch { /* ignore */ }
				if (initialSignal === 'SIGKILL' || terminating) {
					return;
				}
				terminating = true;
				const singleKillTimer = setTimeout(() => {
					if (child.exitCode === null && child.signalCode === null) {
						try { child.kill('SIGKILL'); } catch { /* ignore */ }
					}
				}, 1400);
				singleKillTimer.unref?.();
				return;
			}
			if (terminatingTree && initialSignal !== 'SIGKILL') {
				return;
			}
			terminating = true;
			terminatingTree = true;
			const taskkill = cp.spawn(
				path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
				['/PID', String(child.pid), '/T', '/F'],
				{ windowsHide: true, stdio: 'ignore' },
			);
			const hardExit = setTimeout(() => {
				try { child.kill('SIGKILL'); } catch { /* ignore */ }
				process.exit(0);
			}, 2000);
			hardExit.unref?.();
			taskkill.on('exit', () => {
				clearTimeout(hardExit);
				process.exit(0);
			});
			taskkill.on('error', () => {
				clearTimeout(hardExit);
				try { child.kill(); } catch { /* ignore */ }
				process.exit(1);
			});
			return;
		}

		const sendSignal = (sig: NodeJS.Signals) => {
			if (!child.pid) {
				return;
			}
			if (killTree) {
				killPosixProcessGroup(child.pid, sig);
			} else {
				killSingleProcess(child.pid, sig);
			}
		};

		sendSignal(initialSignal);
		if (initialSignal === 'SIGKILL') {
			const finalExit = setTimeout(() => process.exit(0), 150);
			finalExit.unref?.();
			return;
		}
		if (terminating) {
			return;
		}
		terminating = true;
		if (initialSignal === 'SIGINT') {
			const termTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					sendSignal('SIGTERM');
				}
			}, 650);
			termTimer.unref?.();
		}
		const killTimer = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) {
				sendSignal('SIGKILL');
			}
			const hardExit = setTimeout(() => process.exit(0), 200);
			hardExit.unref?.();
		}, 1400);
		killTimer.unref?.();
	};

	pendingTerminateRef.fn = terminate;
	child.on('error', error => {
		console.error(error.message);
		process.exit(1);
	});
	child.on('exit', (code, signal) => {
		if (preKillTreeRequested && child?.pid && isPosix) {
			// Sweep remaining grandchildren ONLY on explicit whole-tree session destruction or host crash reap.
			killPosixProcessGroup(child.pid, 'SIGKILL');
		}
		process.exit(code ?? (signal ? 1 : 0));
	});
}

void main();
