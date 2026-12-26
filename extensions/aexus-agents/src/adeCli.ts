/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

export async function listenForCli(context: vscode.ExtensionContext): Promise<void> {
	if (process.platform === 'win32' || !context.extensionPath || vscode.env?.remoteName) { return; }
	const dir = path.join(os.homedir(), '.aexus-code', 'run');
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	await fs.chmod(dir, 0o700);
	const file = path.join(dir, process.pid + '.sock');
	await fs.rm(file, { force: true });
	const server = net.createServer(socket => {
		socket.on('error', () => socket.destroy());
		let input = '';
		socket.setEncoding('utf8');
		socket.on('data', async chunk => {
			input += chunk;
			if (!input.includes('\n')) { return; }
			socket.pause();
			try {
				const args = JSON.parse(input);
				if (!Array.isArray(args) || !args.every(s => typeof s === 'string')) { throw Error('Expected string arguments'); }
				const result = await dispatch(args);
				socket.end(JSON.stringify({ ok: true, window: process.pid, result }) + '\n');
			} catch (error) {
				socket.end(JSON.stringify({ ok: false, window: process.pid, error: error instanceof Error ? error.message : String(error) }) + '\n');
			}
		});
	});
	server.on('error', error => console.error('ADE CLI', error));
	server.listen(file, () => void fs.chmod(file, 0o600).catch(() => undefined));
	context.subscriptions.push({ dispose: () => server.close() });
}

function fileUri(value: string): vscode.Uri {
	if (!value) { throw Error('Expected an absolute path or URI'); }
	return path.isAbsolute(value) ? vscode.Uri.file(value) : vscode.Uri.parse(value, true);
}

const workCommand = /workView|aexusBot|^workbench\.action\.aexus\.(?:switchToWork|switchToBuild|toggleBuildWork)$/i;

export async function dispatch(args: string[]): Promise<unknown> {
	const [group, action, first, second] = args;
	if (group === 'command') {
		const ids = (await vscode.commands.getCommands(true)).filter(id => !workCommand.test(id));
		if (action === 'list') { return ids.filter(id => id.toLowerCase().includes((first ?? '').toLowerCase())).sort(); }
		if (action !== 'run' || !ids.includes(first)) { throw Error('Choose a registered command with command list'); }
		const params = JSON.parse(second ?? '[]', (key, value) => {
			// runCommands can contain nested command batches.
			if (first === 'runCommands' && key === 'commands' && Array.isArray(value)
				&& value.some(item => workCommand.test(typeof item === 'string' ? item : item?.command))) {
				throw Error('Choose a registered command with command list');
			}
			return typeof value?.$uri === 'string' ? fileUri(value.$uri) : value;
		});
		if (!Array.isArray(params)) { throw Error('Expected a JSON array'); }
		return vscode.commands.executeCommand(first, ...params);
	}
	if (group === 'settings') {
		if (!first) { throw Error('Expected a setting name'); }
		const config = vscode.workspace.getConfiguration();
		if (action === 'get') { return config.get(first); }
		if (action === 'set' || action === 'reset') {
			await config.update(first, action === 'set' ? JSON.parse(second) : undefined, vscode.ConfigurationTarget.Global);
			return config.get(first);
		}
	}
	if (group === 'extensions' && action === 'list') {
		return vscode.extensions.all.map(e => ({ id: e.id, version: e.packageJSON.version, active: e.isActive }));
	}
	if (group === 'editor') {
		const editor = vscode.window.activeTextEditor;
		switch (action) {
			case 'list': return vscode.window.tabGroups.all.flatMap(group => group.tabs.map(t => ({ label: t.label, active: t.isActive, uri: t.input instanceof vscode.TabInputText ? t.input.uri.toString() : undefined })));
			case 'open': {
				const line = Math.max(0, Number(second ?? 1) - 1);
				await vscode.window.showTextDocument(fileUri(first), { preview: false, selection: new vscode.Range(line, 0, line, 0) });
				return first;
			}
			case 'create': {
				const uri = fileUri(first);
				const edit = new vscode.WorkspaceEdit();
				edit.createFile(uri, { overwrite: false });
				if (!await vscode.workspace.applyEdit(edit)) { throw Error('Cannot create file'); }
				await vscode.window.showTextDocument(uri, { preview: false });
				return uri.toString();
			}
			case 'selection': {
				if (!editor) { throw Error('No active editor'); }
				return { uri: editor.document.uri.toString(), text: editor.document.getText(editor.selection), selection: editor.selection };
			}
			case 'insert': {
				if (!editor || !first) { throw Error('Select an editor and supply text'); }
				return editor.edit(edit => edit.replace(editor.selection, first));
			}
			case 'read': {
				const doc = first ? await vscode.workspace.openTextDocument(fileUri(first)) : editor?.document;
				if (!doc) { throw Error('No active editor'); }
				return { uri: doc.uri.toString(), text: doc.getText(), dirty: doc.isDirty };
			}
			case 'write': {
				if (second === undefined) { throw Error('Expected text'); }
				const doc = await vscode.workspace.openTextDocument(fileUri(first));
				const edit = new vscode.WorkspaceEdit();
				edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), second);
				if (!await vscode.workspace.applyEdit(edit)) { throw Error('Edit rejected'); }
				await vscode.window.showTextDocument(doc);
				return { dirty: doc.isDirty, uri: doc.uri.toString() };
			}
			case 'save': if (!editor) { throw Error('No active editor'); } return editor.document.save();
			case 'close': return vscode.commands.executeCommand('workbench.action.closeActiveEditor');
		}
	}
	if (group === 'terminal') {
		const terminal = vscode.window.activeTerminal;
		if (action === 'list') { return vscode.window.terminals.map(t => ({ name: t.name, active: t === terminal })); }
		if (action === 'select') {
			const target = vscode.window.terminals[Number(first)];
			if (!target) { throw Error('Unknown terminal index'); }
			target.show();
			return target.name;
		}
		if (action === 'new') { return vscode.commands.executeCommand('aexus.ade.control', args); }
		if (!terminal) { throw Error('No active terminal'); }
		if (action === 'close') { terminal.dispose(); return terminal.name; }
		if (action === 'send' && first) { terminal.sendText(first); return terminal.name; }
	}
	if (group === 'project' && action === 'add') {
		const info = await vscode.workspace.fs.stat(fileUri(first));
		if (!(info.type & vscode.FileType.Directory)) { throw Error('Expected a directory'); }
	}
	return vscode.commands.executeCommand('aexus.ade.control', args);
}
