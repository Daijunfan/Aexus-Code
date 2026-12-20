/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import product from '../../product.json' with { type: 'json' };
import { getElectronVersion, shouldDownloadElectron } from './electronVersion.ts';

const root = resolve(import.meta.dirname, '../..');
const target = join(root, '.build', 'aexus-bot');

export function stageAexusBot(dev = false): void {
	const subtree = join(root, 'aexus-bot');
	const source = existsSync(subtree) ? subtree : resolve(process.env.AEXUS_BOT_SOURCE_DIR || join(root, '../Aexus-Bot'));
	const script = join(source, 'scripts', 'stage-embedded-server.mjs');
	if (!existsSync(script)) {
		if (dev && !existsSync(subtree) && !process.env.AEXUS_BOT_SOURCE_DIR) {
			console.warn('[build-fast] Aexus Bot subtree not yet available. Skipping Work staging.');
			return;
		}
		throw new Error(`Missing Aexus Bot staging script: ${script}`);
	}

	// The subtree uses npm and is not installed by the root pnpm workspace.
	const lockfile = join(source, 'package-lock.json');
	if (!existsSync(lockfile)) {
		throw new Error(`Missing Aexus Bot lockfile: ${lockfile}. Restore it before running npm ci.`);
	}
	if (!existsSync(join(source, 'node_modules', 'esbuild')) || !existsSync(join(source, 'node_modules', 'vite'))) {
		console.log('[aexus-bot] Installing build dependencies with npm ci...');
		const windows = process.platform === 'win32';
		try {
			execFileSync(windows ? 'npm.cmd' : 'npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], {
				cwd: source, stdio: 'inherit', windowsHide: true, shell: windows
			});
		} catch (error) {
			throw new Error(`Aexus Bot npm ci failed in ${source}: ${error.message}`, { cause: error });
		}
	}

	const electron = join(root, '.build', 'electron', process.platform === 'darwin'
		? `${product.nameLong}.app/Contents/MacOS/${product.nameShort}`
		: process.platform === 'win32' ? `${product.nameShort}.exe` : product.applicationName);
	if (shouldDownloadElectron(root, {})) {
		execFileSync(process.execPath, ['build/lib/electron.ts'], { cwd: root, stdio: 'inherit', windowsHide: true });
	}

	// Avoid a second web build and npm ci when packaging immediately after build-fast.
	const stamp = target + '.stamp';
	const hash = createHash('sha256').update([source, process.platform, process.arch, getElectronVersion().electronVersion].join('\n'));
	const inputs = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', '.'], { cwd: source, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
	for (const file of (inputs.stdout || '').split('\0')) {
		const stat = file && statSync(join(source, file), { throwIfNoEntry: false });
		if (stat) {
			hash.update(`${file}:${stat.size}:${stat.mtimeMs}:${stat.mode}\n`);
		}
	}
	const key = hash.digest('hex');
	const required = ['out/main/daemon.js', 'out/renderer/index.html', 'node_modules/node-pty', 'node_modules/@napi-rs/canvas'];
	if (inputs.status === 0 && inputs.stdout && existsSync(stamp) && readFileSync(stamp, 'utf8') === key && required.every(file => existsSync(join(target, file)))) {
		return;
	}

	rmSync(stamp, { force: true });
	execFileSync(process.execPath, [script, '--target', target, '--node-bin', electron], { cwd: source, stdio: 'inherit', windowsHide: true });
	for (const file of required) {
		if (!existsSync(join(target, file))) {
			throw new Error(`Missing staged Aexus Bot resource: ${file}`);
		}
	}
	writeFileSync(stamp, key);
}

if (import.meta.main) {
	stageAexusBot();
}
