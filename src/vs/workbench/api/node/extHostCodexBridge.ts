/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createRequire } from 'node:module';
import * as path from '../../../base/common/path.js';

const require = createRequire(import.meta.url);
const PATCHED_SYMBOL = Symbol.for('aexus.extHostCodexBridge.patched');

export function shouldInterceptCodexAppServerSpawn(command: unknown, args: unknown, env?: NodeJS.ProcessEnv): boolean {
	if (process.platform === 'win32') {
		return false;
	}
	if (typeof command !== 'string' || !command.trim()) {
		return false;
	}
	if (env?.AEXUS_CODEX_PROXY_BYPASS === '1') {
		return false;
	}
	if (path.basename(command) !== 'codex') {
		return false;
	}
	if (!Array.isArray(args)) {
		return false;
	}
	const list = args.filter((item): item is string => typeof item === 'string');
	return list.includes('app-server')
		&& !list.includes('--listen')
		&& !list.includes('daemon')
		&& !list.includes('proxy')
		&& !list.includes('--help')
		&& !list.includes('-h')
		&& !list.includes('--version')
		&& !list.includes('-V');
}

export function installExtHostCodexBridge(): void {
	if (process.platform === 'win32') {
		return;
	}
	const sock = process.env['AEXUS_CODEX_DAEMON_SOCK']?.trim();
	const tokenFile = process.env['AEXUS_CODEX_DAEMON_TOKEN_FILE']?.trim();
	const proxyScript = process.env['AEXUS_CODEX_PROXY_SCRIPT']?.trim();
	if (!sock || !tokenFile || !proxyScript) {
		return;
	}

	const cp = require('child_process') as typeof import('child_process') & { [PATCHED_SYMBOL]?: boolean };
	if (cp[PATCHED_SYMBOL]) {
		return;
	}
	cp[PATCHED_SYMBOL] = true;

	const originalSpawn = cp.spawn;
	const invokeOriginal = originalSpawn as unknown as (this: unknown, ...callArgs: unknown[]) => ReturnType<typeof originalSpawn>;
	(cp as { spawn: unknown }).spawn = function (this: unknown, command: string, argsOrOptions?: readonly string[] | Record<string, unknown>, maybeOptions?: Record<string, unknown>) {
		let args: readonly string[] | undefined;
		let options: Record<string, unknown> | undefined;
		if (Array.isArray(argsOrOptions)) {
			args = argsOrOptions;
			options = maybeOptions;
		} else {
			args = undefined;
			options = argsOrOptions as Record<string, unknown> | undefined;
		}
		const callEnv = (options?.env as NodeJS.ProcessEnv | undefined) ?? process.env;
		if (shouldInterceptCodexAppServerSpawn(command, args, callEnv)) {
			const mergedEnv: NodeJS.ProcessEnv = {
				...callEnv,
				ELECTRON_RUN_AS_NODE: '1',
				AEXUS_CODEX_REAL_BIN: command,
				AEXUS_CODEX_DAEMON_SOCK: sock,
				AEXUS_CODEX_DAEMON_TOKEN_FILE: tokenFile,
			};
			const nextOptions = { ...(options ?? {}), env: mergedEnv };
			return invokeOriginal.call(this, process.execPath, [proxyScript, ...(args ?? [])], nextOptions);
		}
		if (Array.isArray(argsOrOptions)) {
			return invokeOriginal.call(this, command, argsOrOptions, maybeOptions);
		}
		return invokeOriginal.call(this, command, argsOrOptions);
	};
}
