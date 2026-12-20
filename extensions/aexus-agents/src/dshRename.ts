/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as vscode from 'vscode';
import { CloudHostTarget, resolveRemoteRealpath } from './cloudTransport';
import { spawnEngine, stopEngineWithFallback } from './runtime';

// DSH exposes rename through its profile API, not ACP. Use the installation's
// own modules for the writer lock, session/title event, and projection checkpoint.
const renameScript = String.raw`
const [anchor, id, title] = process.argv.slice(1);
const load = require('node:module').createRequire(anchor);
const { runProfile } = load('@deepseek-ai/dsh/profile-boot');
const { createLaunchEnvironmentSnapshot } = load('@deepseek-ai/dsh-launch-environment');
const { foldSessionTitle, normalizeSessionTitle } = load('@deepseek-ai/dsh-session-title');
const { interruptedTurnClosers } = load('@deepseek-ai/dsh-session');
async function rename() {
	process.env.DSH_TELEMETRY_DISABLED = '1';
	const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]);
	const { ctx } = await runProfile({ environment, profile: 'acp', args: [], patchFiles: [] });
	async function read() {
		const handle = await ctx.sessionPersistence.open(id, 'read');
		try { return (await handle.read()).events; } finally { await handle.close(); }
	}
	try {
		const limit = ctx.sessionTitle.config.maxTitleBytes;
		if (normalizeSessionTitle(title, limit) !== title) {
			throw new Error('DeepSeek Harness requires a normalized title within ' + limit + ' UTF-8 bytes.');
		}
		// Resume repairs interrupted turns. A rename must never do that.
		if (interruptedTurnClosers(await read()).length) {
			throw new Error('DeepSeek Harness has an unfinished turn.');
		}
		const owner = await ctx.agents.resume({ resumeSessionId: id });
		try {
			const session = owner.agent.session;
			ctx.sessionTitle.rename(session, title);
			await ctx.sessionProjectionCache.write(session);
		} finally { await owner.dispose(); }
		const saved = foldSessionTitle(await read());
		if (saved?.title !== title || saved.source.kind !== 'user') {
			throw new Error('DeepSeek Harness did not save the conversation title.');
		}
	} finally { await ctx.fiber.dispose(); }
}
rename().then(
	() => process.stdout.write('DSH_TITLE_SAVED', () => process.exit(0)),
	error => process.stderr.write(error.message, () => process.exit(1)),
);
`;

export async function renameDshSession(executable: string, target: CloudHostTarget | undefined, id: string, title: string, token: vscode.CancellationToken): Promise<void> {
	const cli = target ? await resolveRemoteRealpath(target, executable, token) : await fs.realpath(executable);
	if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
	if (!cli) { throw new Error(vscode.l10n.t('Cannot locate the DeepSeek Harness installation.')); }
	// The macOS desktop launcher uses its bundled Node runtime and ASAR modules.
	const app = cli.match(/^(.+\.app\/Contents)\/Resources\/runtime\/cli\/bin\/dsh$/)?.[1];
	const anchor = app ? `${app}/Resources/app.asar/dsh/index.js` : cli;
	const args = ['--expose-internals', '-e', renameScript, '--', anchor, id, title];
	if (app) { args.unshift('ELECTRON_RUN_AS_NODE=1', `${app}/MacOS/DeepSeek Harness`); }
	// ACP shuts down on stdin EOF, so keep its pipe open until the profile exits.
	const child = spawnEngine(app ? '/usr/bin/env' : 'node', args, undefined, undefined, target);
	let output = '';
	let error = '';
	child.stdout.on('data', data => output += data);
	child.stderr.on('data', data => error += data);
	const cancel = token.onCancellationRequested(() => stopEngineWithFallback(child));
	try {
		const [code] = await once(child, 'close');
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		if (code !== 0 || !output.includes('DSH_TITLE_SAVED')) {
			throw new Error(error.trim() || vscode.l10n.t('DeepSeek Harness did not save the conversation title.'));
		}
	} finally { cancel.dispose(); }
}
