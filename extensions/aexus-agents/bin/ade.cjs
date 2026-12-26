#!/usr/bin/env node
// Local, newline-delimited JSON. One connection per command, including nested secretary calls.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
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
// Work keeps its connection open after a newline-delimited reply. Only a missing
// listener permits an offline lookup, never a denial or a broken response.
function workIdentity(endpoint, auth) {
	return new Promise(resolve => {
		const socket = net.createConnection(endpoint);
		const finish = value => { socket.destroy(); resolve(value); };
		let buffer = '';
		socket.setEncoding('utf8');
		socket.setTimeout(2000, () => finish(false));
		socket.once('error', error => finish(['ENOENT', 'ECONNREFUSED'].includes(error.code) ? undefined : false));
		socket.once('end', () => finish(false));
		socket.once('connect', () => socket.write(JSON.stringify({ cmd: 'auth.whoami', auth }) + '\n'));
		socket.on('data', chunk => {
			buffer += chunk;
			const end = buffer.indexOf('\n');
			if (end < 0) { return; }
			try {
				const reply = JSON.parse(buffer.slice(0, end));
				finish(reply.ok === true && reply.data || false);
			} catch { finish(false); }
		});
	});
}
async function verifyWorkAccess(env) {
	const home = env.AEXUS_BOT_HOME || path.join(os.homedir(), '.aexus-bot');
	const token = env.AEXUS_AGENT_ACCESS_TOKEN?.trim() || (env.AEXUS_BOT_TOKEN_FILE && fs.readFileSync(env.AEXUS_BOT_TOKEN_FILE, 'utf8').trim());
	if (!token) { return false; }
	const matches = id => !!id && (!env.AEXUS_BOT_EMPLOYEE || env.AEXUS_BOT_EMPLOYEE === id);
	const endpoints = env.AEXUS_BOT_SOCKET ? [env.AEXUS_BOT_SOCKET] : ['agents.sock', 'control.sock'].map(name => path.join(home, name));
	for (const endpoint of endpoints) {
		const identity = await workIdentity(endpoint, token);
		if (identity !== undefined) {
			return identity.principal?.kind === 'agent' && matches(identity.principal.employeeId) && identity.buildApiGranted === true;
		}
	}
	const digest = createHash('sha256').update(token).digest('hex');
	const tokens = JSON.parse(fs.readFileSync(path.join(home, 'agent-access', 'tokens.json'), 'utf8'));
	const id = tokens.find(entry => entry.hash === digest)?.employeeId;
	if (!matches(id)) { return false; }
	const { sessions } = JSON.parse(fs.readFileSync(path.join(home, 'sessions.json'), 'utf8'));
	return sessions.some(card => card.id === id && !card.deleting && card.buildApiGranted === true);
}
async function main() {
	const work = ['AEXUS_BOT_EMPLOYEE', 'AEXUS_AGENT_ACCESS_TOKEN', 'AEXUS_BOT_TOKEN_FILE', 'AEXUS_BOT_SOCKET'].some(key => key in process.env);
	if (work && !await verifyWorkAccess(process.env).catch(() => false)) {
		throw new Error('Build API access is disabled for this Work agent. Grant access via @Build-API in a Work private chat.');
	}
	const idx = args.indexOf('--window');
	const target = idx >= 0 ? args.splice(idx, 2)[1] : process.env.AEXUS_CODE_WINDOW;
	const helpFlags = ['-h', '--help'];
	const help = ['-h', '--help', 'help'];
	if (args.length >= 2 && args.length <= 4 && helpFlags.includes(args[args.length - 1]) && !help.includes(args[0])) {
		args.splice(0, args.length, 'help', ...args.slice(0, -1));
	}
	const groupHelp = args.length === 2 && args[1] === 'help' && !help.includes(args[0]);
	if (!args.length || help.includes(args[0]) || groupHelp) {
		const filter = args[0] === 'help'
			? args.slice(1).filter(token => !token.startsWith('-')).join(' ')
			: undefined;
		const topic = (groupHelp ? args[0] : filter ?? '').trim().toLowerCase();
		const { usage, groups, notes } = require('./ade-api.json');
		const startsCommand = ([command]) => {
			const name = command.toLowerCase();
			return name === topic || name.startsWith(topic + ' ');
		};
		const matchesCommand = topic && groups.some(group => group.commands.some(startsCommand))
			? startsCommand : ([command]) => command.toLowerCase().includes(topic);
		console.log(usage);
		let matchedGroups = 0;
		for (const { category, title, commands } of groups) {
			const matches = [category, title].some(s => s.toLowerCase().includes(topic))
				? commands : commands.filter(matchesCommand);
			if (!matches.length) { continue; }
			matchedGroups++;
			console.log('\n' + title);
			for (const [command, params, description] of matches) {
				console.log('  ' + [command, params].filter(Boolean).join(' ') + '  ·  ' + description);
			}
		}
		if (!topic || matchedGroups === groups.length) { console.log('\n' + notes.join('\n')); }
		return;
	}
	const ids = (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [])
		.filter(file => file.isSocket() && /^\d+\.sock$/.test(file.name)).map(file => file.name.slice(0, -5))
		.filter(id => { try { process.kill(Number(id), 0); return true; } catch (error) { return error.code === 'EPERM'; } });
	if (args[0] === 'windows') {
		const windows = await Promise.all(ids.map(id => invoke(id, ['status']).catch(() => null)));
		output({ ok: true, windows: windows.filter(Boolean) });
		return;
	}
	// Work inherits the main PID, while window sockets belong to extension hosts.
	const discover = idx < 0 && (!target || (work && !ids.includes(target)));
	if (discover && ids.length > 1) { throw new Error('Multiple windows. Run windows and specify --window ID.'); }
	const id = discover ? ids[0] : target;
	if (!ids.includes(id)) { throw new Error('Open Aexus Code first or select a running window with --window ID.'); }
	output(await invoke(id, args.map(a => a === '-' ? fs.readFileSync(0, 'utf8') : a)));
}
main().catch(error => output({ ok: false, error: error.message }));
