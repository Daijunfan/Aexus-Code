#!/usr/bin/env node
// Local, newline-delimited JSON. One connection per command, including nested secretary calls.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const dir = path.join(os.homedir(), '.aexus-code', 'run');
const args = process.argv.slice(2);
function output(data) {
	console.log(JSON.stringify(data));
	if (!data.ok) { process.exitCode = 1; }
}
function invoke(id, argv) {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection(path.join(dir, id + '.sock'));
		let result = '';
		socket.setEncoding('utf8');
		socket.on('connect', () => socket.write(JSON.stringify(argv) + '\n'));
		socket.on('data', chunk => { result += chunk; });
		socket.on('error', reject);
		socket.on('end', () => {
			try { resolve(JSON.parse(result)); } catch { reject(new Error('Aexus Code closed the connection')); }
		});
	});
}
async function main() {
	const idx = args.indexOf('--window');
	const target = idx >= 0 ? args.splice(idx, 2)[1] : process.env.AEXUS_CODE_WINDOW;
	if (!args.length || ['-h', '--help', 'help'].includes(args[0])) {
		const { usage, groups, notes } = require('./ade-api.json');
		console.log(usage);
		for (const { title, commands } of groups) {
			console.log('\n' + title);
			for (const [command, params, description] of commands) {
				console.log('  ' + [command, params].filter(Boolean).join(' ') + '  ·  ' + description);
			}
		}
		console.log('\n' + notes.join('\n'));
		return;
	}
	const ids = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(n => /^\d+\.sock$/.test(n))
		.map(n => n.split('.')[0]).filter(id => { try { process.kill(Number(id), 0); return true; } catch { return false; } });
	if (args[0] === 'windows') {
		const windows = await Promise.all(ids.map(id => invoke(id, ['status']).catch(() => null)));
		output({ ok: true, windows: windows.filter(Boolean) });
		return;
	}
	if (!target && ids.length > 1) { throw new Error('Multiple windows. Run windows and specify --window ID.'); }
	const id = target || ids[0];
	if (!ids.includes(id)) { throw new Error('Open Aexus Code first or select a running window with --window ID.'); }
	output(await invoke(id, args.map(a => a === '-' ? fs.readFileSync(0, 'utf8') : a)));
}
main().catch(error => output({ ok: false, error: error.message }));
