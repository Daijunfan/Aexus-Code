/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const SHARED_PURE_SCOPE_KEY = '__shared_ide_pure__';

export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface AgentChildIdentity {
	readonly sessionId?: string;
}

const strippedKeys = new Set([
	'ADE_AGENT_TOKEN',
	'ADE_REMOTE_CLI_BIN_DIR',
	'ADE_INVOKED_CMD',
	'ADE_CLI_CMD',
	'AGENTS_SOCKET',
]);

export function stripAdeControlEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { ...baseEnv };
	for (const key of Object.keys(out)) {
		const upper = key.toUpperCase();
		if (strippedKeys.has(upper) || upper.startsWith('AEXUS_ADE_') || upper.startsWith('ADE_CONTROL_') || upper.startsWith('AEXUS_BOT_')) {
			delete out[key];
		}
	}
	return out;
}


export function isPathWithinOrEqual(candidatePath: string, rootDir: string): boolean {
	const isWin = process.platform === 'win32';
	const absCand = path.resolve(candidatePath);
	const absRoot = path.resolve(rootDir);
	const normCand = isWin ? absCand.toLowerCase() : absCand;
	const normRoot = isWin ? absRoot.toLowerCase() : absRoot;
	if (normCand === normRoot) {
		return true;
	}
	const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
	return normCand.startsWith(prefix);
}

/**
 * Symlink-safe local containment check: resolves `realpath` for both `rootDir` and the
 * deepest existing ancestor of `candidatePath` (rejecting any symlink leaf or intermediate link
 * that escapes `rootDir`).
 */
export async function isRealPathWithinOrEqual(candidatePath: string, rootDir: string): Promise<boolean> {
	if (!candidatePath || candidatePath.includes('\0')) {
		return false;
	}
	try {
		const realRoot = await fs.realpath(path.resolve(rootDir));
		const absCand = path.resolve(candidatePath);
		try {
			const st = await fs.lstat(absCand);
			if (st.isSymbolicLink()) {
				return false;
			}
		} catch { /* Non-existent leaf is allowed if parent resolves inside realRoot */ }

		let probe = absCand;
		const trailing: string[] = [];
		while (true) {
			try {
				const resolved = await fs.realpath(probe);
				const reconstructed = trailing.length > 0 ? path.join(resolved, ...trailing.reverse()) : resolved;
				return isPathWithinOrEqual(reconstructed, realRoot);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
					return false;
				}
				const parent = path.dirname(probe);
				if (parent === probe) {
					return false;
				}
				trailing.push(path.basename(probe));
				probe = parent;
			}
		}
	} catch {
		return false;
	}
}

export function resolveCodexSandboxMode(
	options?: { readonly sandboxMode?: string },
	explicitSandboxMode?: string,
	autonomous = true,
): CodexSandboxMode {
	const raw = (explicitSandboxMode ?? options?.sandboxMode ?? '').trim();
	if (raw === 'read-only' || raw === 'workspace-write' || raw === 'danger-full-access') {
		return raw;
	}
	return autonomous ? 'danger-full-access' : 'workspace-write';
}
