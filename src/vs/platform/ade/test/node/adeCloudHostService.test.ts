/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as cp from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import { VSBuffer } from '../../../../base/common/buffer.js';
import * as path from '../../../../base/common/path.js';
import { isWindows } from '../../../../base/common/platform.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IAdeCloudHost } from '../../common/adeCloudHosts.js';
import { AdeCloudHostNodeService, IAdeCloudHostNodeServiceOptions, parseOpenSshConfigFiles } from '../../node/adeCloudHostService.js';

/**
 * A minimal stand-in for OpenSSH used by the remote transport tests. It consumes the
 * `[options] -- <target> <remote-command>` argument shape and executes the remote command
 * locally through `sh`, so no network, sshd or credentials are ever required.
 */
const MOCK_SSH_SCRIPT = [
	'#!/bin/sh',
	'# Test double for OpenSSH: run the requested remote command on the local machine.',
	'while [ $# -gt 0 ]; do',
	'  if [ "$1" = "--" ]; then',
	'    shift',
	'    break',
	'  fi',
	'  shift',
	'done',
	'target="$1"',
	'shift',
	'remote_command="$1"',
	'if [ "$target" = "broken-host" ]; then',
	'  echo "ssh: connect to host broken-host port 22: Connection refused" >&2',
	'  exit 255',
	'fi',
	'exec /bin/sh -c "$remote_command"',
	'',
].join('\n');

async function writeText(filePath: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, content, 'utf8');
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await writeText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function exists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function createMockSsh(root: string): Promise<string> {
	const scriptPath = path.join(root, 'mock-ssh.sh');
	await fs.writeFile(scriptPath, MOCK_SSH_SCRIPT, { encoding: 'utf8', mode: 0o755 });
	await fs.chmod(scriptPath, 0o755);
	return scriptPath;
}

function runGitSync(cwd: string, args: string[]): void {
	cp.execFileSync('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

function summarizeHost(host: IAdeCloudHost) {
	return {
		name: host.name,
		alias: host.alias,
		hostName: host.hostName,
		user: host.user,
		port: host.port,
		os: host.os,
		identityFile: host.identityFile,
		defaultDirectory: host.defaultDirectory,
		recentDirectories: host.recentDirectories,
		source: host.source,
	};
}

interface IMockEnvironment {
	readonly homedir: string;
	readonly userDataPath: string;
	readonly vsCodeUserDataDir: string;
	readonly sshConfigPath: string;
}

/**
 * Seeds a fake VS Code / Aexus profile: SSH config, VS Code `settings.json`, `storage.json`,
 * Project Manager projects plus the legacy Aexus `hosts.json` / `workspaces.json`.
 */
async function seedMockEnvironment(root: string): Promise<IMockEnvironment> {
	const homedir = path.join(root, 'home');
	const userDataPath = path.join(root, 'aexus');
	const vsCodeUserDataDir = path.join(root, 'vscode');
	const sshConfigPath = path.join(homedir, '.ssh', 'config');

	await writeText(sshConfigPath, [
		'Host gpu-box',
		'    HostName 10.1.2.3',
		'    User gpu',
		'    Port 2200',
		'',
		'Host ssh-host-alias',
		'    HostName dev.example.com',
		'    User dev',
		'    IdentityFile ~/.ssh/id_dev',
		'',
		'Host ip-alias',
		'    HostName 192.168.7.9',
		'    User ubuntu',
		'',
		'Host 192.168.7.9',
		'    HostName 192.168.7.9',
		'    User ubuntu',
		'',
		'Host win-box',
		'    HostName win.example.com',
		'    User admin',
		'',
	].join('\n'));

	await writeText(path.join(vsCodeUserDataDir, 'User', 'settings.json'), [
		'{',
		'  // Mock VS Code user settings: JSONC comments must be tolerated.',
		'  "remote.SSH.remotePlatform": {',
		'    "gpu-box": "linux",',
		'    "ssh-host-alias": "macos",',
		'    "win-box": "windows",',
		'    "192.168.7.9": "linux"',
		'  }',
		'}',
		'',
	].join('\n'));

	await writeJson(path.join(vsCodeUserDataDir, 'User', 'globalStorage', 'storage.json'), {
		profileAssociations: {
			workspaces: {
				'vscode-remote://ssh-remote+ssh-host-alias/home/dev/proj': { profile: 'default' },
				'vscode-remote://local-only/tmp/local': { profile: 'default' },
			},
		},
		backupWorkspaces: {
			folders: [
				{ folderUri: 'vscode-remote://ssh-remote+gpu-box/srv/gpu' },
				{ folderUri: 'vscode-remote://ssh-remote+deploy%40win-box%3A2222/C%3A/Users/deploy/work' },
			],
		},
	});

	await writeJson(path.join(vsCodeUserDataDir, 'User', 'globalStorage', 'alefragnani.project-manager', 'projects.json'), [
		{ name: 'Remote app', rootPath: 'vscode-remote://ssh-remote+ssh-host-alias/work/other' },
		{ name: 'Local app', rootPath: '/Users/someone/local-app' },
	]);

	await writeJson(path.join(userDataPath, 'hosts.json'), [
		{
			id: 'legacy-1',
			name: 'Legacy Box',
			alias: 'legacy-box',
			host: 'root@legacy.example.com',
			port: 2201,
			os: 'linux',
			defaultDirectory: '/srv/legacy',
			identityFile: '/home/ci/.ssh/id_legacy',
			password: 'super-secret-password',
			privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
			passphrase: 'super-secret-passphrase',
			token: 'super-secret-token',
		},
		{
			id: 'legacy-2',
			name: 'Orphan Legacy',
			alias: 'orphan-legacy',
			host: 'orphan.example.com',
		},
	]);

	await writeJson(path.join(userDataPath, 'workspaces.json'), {
		entries: [
			{ hostId: 'legacy-1', directory: '/srv/legacy-app' },
		],
	});

	return { homedir, userDataPath, vsCodeUserDataDir, sshConfigPath };
}

suite('AdeCloudHosts', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	let tmpDir: string;

	setup(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ade-cloud-host-'));
	});

	teardown(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	suite('parseOpenSshConfigFiles', () => {
		test('parses multi-alias Host lines and keeps OpenSSH first-seen-wins semantics', async () => {
			const homedir = path.join(tmpDir, 'home');
			const sshDir = path.join(homedir, '.ssh');
			const configPath = path.join(sshDir, 'config');
			await writeText(configPath, [
				'# Leading comment must be ignored',
				'Host web-prod db-prod   # two aliases on one line',
				'  HostName 10.0.0.5',
				'  User deploy',
				'  Port 2222',
				'  IdentityFile "~/.ssh/id_prod"',
				'',
				'Host web-prod',
				'  HostName ignored.example.com',
				'  User ignored',
				'  Port 9999',
				'',
				'Host=auth-box',
				'  HostName auth.example.com',
				'  ProxyJump bastion',
				'  UserKnownHostsFile ~/.ssh/known_auth',
				'  StrictHostKeyChecking accept-new',
				'',
			].join('\n'));

			const parsed = await parseOpenSshConfigFiles(configPath, homedir);

			assert.deepStrictEqual([...parsed.keys()], ['web-prod', 'db-prod', 'auth-box']);
			assert.deepStrictEqual(parsed.get('web-prod'), {
				alias: 'web-prod',
				hostName: '10.0.0.5',
				user: 'deploy',
				port: 2222,
				identityFile: path.join(homedir, '.ssh', 'id_prod'),
			});
			assert.deepStrictEqual(parsed.get('db-prod'), {
				alias: 'db-prod',
				hostName: '10.0.0.5',
				user: 'deploy',
				port: 2222,
				identityFile: path.join(homedir, '.ssh', 'id_prod'),
			});
			assert.deepStrictEqual(parsed.get('auth-box'), {
				alias: 'auth-box',
				hostName: 'auth.example.com',
				port: 22,
				proxyJump: 'bastion',
				knownHostsFile: path.join(homedir, '.ssh', 'known_auth'),
				strictHostKeyChecking: 'accept-new',
			});
		});

		test('follows recursive Include directives with quoted paths, globs and cycle protection', async () => {
			const homedir = path.join(tmpDir, 'home');
			const sshDir = path.join(homedir, '.ssh');
			const confDir = path.join(sshDir, 'conf.d');
			const sharedDir = path.join(homedir, 'shared');
			const spacedDir = path.join(tmpDir, 'config maps');
			const configPath = path.join(sshDir, 'config');
			const spacedConfigPath = path.join(spacedDir, 'spaced.conf');

			await writeText(path.join(confDir, '01-base.conf'), [
				'Include conf.d/02-nested.conf',
				'',
				'Host base-host',
				'    HostName base.example.com',
				'    User base',
				'',
			].join('\n'));
			await writeText(path.join(confDir, '02-nested.conf'), [
				'Include conf.d/01-base.conf',
				'',
				'Host nested-host',
				'    HostName nested.example.com',
				'    Port 2200',
				'',
			].join('\n'));
			await writeText(path.join(sharedDir, 'extra.conf'), [
				'Host extra-host',
				'    HostName extra.example.com',
				'',
			].join('\n'));
			await writeText(spacedConfigPath, [
				'Host spaced-host',
				'    HostName spaced.example.com',
				'',
			].join('\n'));
			await writeText(configPath, [
				'Include "conf.d/01-base.conf"',
				'Include ~/shared/*.conf',
				'Include conf.d/01-base.conf',
				`Include "${spacedConfigPath}"`,
				'',
				'Host base-host',
				'    HostName override.example.com',
				'    User override',
				'',
			].join('\n'));

			const parsed = await parseOpenSshConfigFiles(configPath, homedir);

			assert.deepStrictEqual([...parsed.keys()], ['nested-host', 'base-host', 'extra-host', 'spaced-host']);
			assert.deepStrictEqual(parsed.get('nested-host'), {
				alias: 'nested-host',
				hostName: 'nested.example.com',
				port: 2200,
			});
			// The included file is parsed first, so its options win over the later entry file block.
			assert.deepStrictEqual(parsed.get('base-host'), {
				alias: 'base-host',
				hostName: 'base.example.com',
				user: 'base',
				port: 22,
			});
			assert.deepStrictEqual(parsed.get('extra-host'), {
				alias: 'extra-host',
				hostName: 'extra.example.com',
				port: 22,
			});
			assert.deepStrictEqual(parsed.get('spaced-host'), {
				alias: 'spaced-host',
				hostName: 'spaced.example.com',
				port: 22,
			});
		});

		test('applies Host * defaults without overriding explicit values or creating wildcard records', async () => {
			const homedir = path.join(tmpDir, 'home');
			const configPath = path.join(homedir, '.ssh', 'config');
			await writeText(configPath, [
				'Host *',
				'    User global-user',
				'    Port 2201',
				'    IdentityFile "~/.ssh/id_global"',
				'',
				'Host *.corp.example.com',
				'    User wildcard-user',
				'',
				'Host defaults-only',
				'',
				'Host explicit',
				'    HostName explicit.example.com',
				'    User explicit-user',
				'    Port 2222',
				'',
			].join('\n'));

			const parsed = await parseOpenSshConfigFiles(configPath, homedir);

			assert.deepStrictEqual([...parsed.keys()], ['defaults-only', 'explicit']);
			assert.deepStrictEqual(parsed.get('defaults-only'), {
				alias: 'defaults-only',
				hostName: 'defaults-only',
				user: 'global-user',
				port: 2201,
				identityFile: path.join(homedir, '.ssh', 'id_global'),
			});
			assert.deepStrictEqual(parsed.get('explicit'), {
				alias: 'explicit',
				hostName: 'explicit.example.com',
				user: 'explicit-user',
				port: 2222,
				identityFile: path.join(homedir, '.ssh', 'id_global'),
			});
		});
	});

	suite('importFromVsCodeAndSshConfig', () => {
		test('auto-imports hosts from SSH config, VS Code state, Project Manager and legacy Aexus files', async () => {
			const env = await seedMockEnvironment(tmpDir);
			const svc = disposables.add(new AdeCloudHostNodeService({ ...env }));

			const hosts = await svc.listHosts();
			const byAlias = new Map(hosts.map(h => [h.alias, h]));

			assert.deepStrictEqual([...byAlias.keys()].sort(), [
				'gpu-box', 'ip-alias', 'legacy-box', 'orphan-legacy', 'ssh-host-alias', 'win-box',
			]);
			assert.deepStrictEqual(summarizeHost(byAlias.get('gpu-box')!), {
				name: 'gpu-box',
				alias: 'gpu-box',
				hostName: '10.1.2.3',
				user: 'gpu',
				port: 2200,
				os: 'linux',
				identityFile: undefined,
				defaultDirectory: '/srv/gpu',
				recentDirectories: ['/srv/gpu'],
				source: 'vscode',
			});
			assert.deepStrictEqual(summarizeHost(byAlias.get('ssh-host-alias')!), {
				name: 'ssh-host-alias',
				alias: 'ssh-host-alias',
				hostName: 'dev.example.com',
				user: 'dev',
				port: 22,
				os: 'macos',
				identityFile: path.join(env.homedir, '.ssh', 'id_dev'),
				defaultDirectory: '/home/dev/proj',
				recentDirectories: ['/home/dev/proj', '/work/other'],
				source: 'vscode',
			});
			assert.deepStrictEqual(summarizeHost(byAlias.get('ip-alias')!), {
				name: 'ip-alias',
				alias: 'ip-alias',
				hostName: '192.168.7.9',
				user: 'ubuntu',
				port: 22,
				os: 'linux',
				identityFile: undefined,
				defaultDirectory: undefined,
				recentDirectories: [],
				source: 'ssh-config',
			});
			assert.deepStrictEqual(summarizeHost(byAlias.get('win-box')!), {
				name: 'win-box',
				alias: 'win-box',
				hostName: 'win.example.com',
				user: 'admin',
				port: 22,
				os: 'windows',
				identityFile: undefined,
				defaultDirectory: '/C:/Users/deploy/work',
				recentDirectories: ['/C:/Users/deploy/work'],
				source: 'vscode',
			});
			assert.deepStrictEqual(summarizeHost(byAlias.get('legacy-box')!), {
				name: 'Legacy Box',
				alias: 'legacy-box',
				hostName: 'legacy.example.com',
				user: 'root',
				port: 2201,
				os: 'linux',
				identityFile: '/home/ci/.ssh/id_legacy',
				defaultDirectory: '/srv/legacy',
				recentDirectories: ['/srv/legacy-app', '/srv/legacy'],
				source: 'vscode',
			});
			assert.deepStrictEqual(summarizeHost(byAlias.get('orphan-legacy')!), {
				name: 'Orphan Legacy',
				alias: 'orphan-legacy',
				hostName: 'orphan.example.com',
				user: undefined,
				port: 22,
				os: 'linux',
				identityFile: undefined,
				defaultDirectory: undefined,
				recentDirectories: [],
				source: 'aexus-legacy',
			});

			// Duplicate raw-IP aliases are folded into the equivalent named alias.
			assert.strictEqual(byAlias.has('192.168.7.9'), false);
			// Legacy IDs survive the migration.
			assert.strictEqual(byAlias.get('legacy-box')!.id, 'legacy-1');
			assert.strictEqual(byAlias.get('orphan-legacy')!.id, 'legacy-2');

			// Secrets stored by the legacy file must never be carried over.
			const serialized = JSON.stringify(hosts);
			assert.strictEqual(serialized.includes('super-secret'), false);
			assert.strictEqual(serialized.includes('BEGIN OPENSSH PRIVATE KEY'), false);
			assert.strictEqual(serialized.includes('passphrase'), false);
			assert.strictEqual(serialized.includes('password'), false);

			// Auto-import persists the imported hosts.
			assert.strictEqual(await exists(path.join(env.userDataPath, 'cloud-hosts.json')), true);
		});

		test('reports import counts and is idempotent on subsequent imports', async () => {
			const env = await seedMockEnvironment(tmpDir);
			const svc = disposables.add(new AdeCloudHostNodeService({ ...env, autoImportOnFirstLoad: false }));

			const first = await svc.importFromVsCodeAndSshConfig();
			assert.deepStrictEqual(
				{
					importedCount: first.importedCount,
					updatedCount: first.updatedCount,
					totalHosts: first.totalHosts,
					importedRecentFolders: first.importedRecentFolders,
				},
				{
					importedCount: 6,
					updatedCount: 0,
					totalHosts: 6,
					importedRecentFolders: 6,
				},
			);

			const second = await svc.importFromVsCodeAndSshConfig();
			assert.deepStrictEqual(
				{
					importedCount: second.importedCount,
					updatedCount: second.updatedCount,
					totalHosts: second.totalHosts,
					importedRecentFolders: second.importedRecentFolders,
				},
				{
					importedCount: 0,
					updatedCount: 0,
					totalHosts: 6,
					importedRecentFolders: 0,
				},
			);
		});

		test('honors remote.SSH.configFile from the VS Code user settings', async () => {
			const homedir = path.join(tmpDir, 'home');
			const customSshConfigPath = path.join(homedir, 'custom', 'ssh_config');
			const vsCodeUserDataDir = path.join(tmpDir, 'vscode');
			await writeText(customSshConfigPath, [
				'Host custom-host',
				'    HostName custom.example.com',
				'    User custom-user',
				'    Port 2022',
				'',
			].join('\n'));
			await writeJson(path.join(vsCodeUserDataDir, 'User', 'settings.json'), {
				'remote.SSH.configFile': '~/custom/ssh_config',
			});

			const svc = disposables.add(new AdeCloudHostNodeService({
				homedir,
				userDataPath: path.join(tmpDir, 'aexus'),
				vsCodeUserDataDir,
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				autoImportOnFirstLoad: false,
			}));

			const result = await svc.importFromVsCodeAndSshConfig();
			assert.deepStrictEqual(result.hosts.map(h => summarizeHost(h)), [{
				name: 'custom-host',
				alias: 'custom-host',
				hostName: 'custom.example.com',
				user: 'custom-user',
				port: 2022,
				os: 'linux',
				identityFile: undefined,
				defaultDirectory: undefined,
				recentDirectories: [],
				source: 'ssh-config',
			}]);

			const effectiveContent = await fs.readFile(await svc.getEffectiveSshConfigPath(), 'utf8');
			assert.ok(effectiveContent.includes(`Include "${customSshConfigPath}"`));
		});
	});

	suite('host management', () => {
		function createService(root: string, options: Partial<IAdeCloudHostNodeServiceOptions> = {}): AdeCloudHostNodeService {
			return new AdeCloudHostNodeService({
				homedir: path.join(root, 'home'),
				userDataPath: path.join(root, 'aexus'),
				vsCodeUserDataDir: path.join(root, 'vscode'),
				sshConfigPath: path.join(root, 'home', '.ssh', 'config'),
				autoImportOnFirstLoad: false,
				...options,
			});
		}

		test('upserts, updates and persists a host without duplicating it', async () => {
			const svc = disposables.add(createService(tmpDir));
			let changeEvents = 0;
			disposables.add(svc.onDidChangeHosts(() => changeEvents++));

			const created = await svc.upsertHost({
				name: 'My Staging Box',
				hostName: 'deploy@staging.example.com:2222',
				defaultDirectory: 'srv/app',
				identityFile: '~/.ssh/id_staging',
			});
			assert.deepStrictEqual(summarizeHost(created), {
				name: 'My Staging Box',
				alias: 'My-Staging-Box',
				hostName: 'staging.example.com',
				user: 'deploy',
				port: 2222,
				os: 'linux',
				identityFile: path.join(tmpDir, 'home', '.ssh', 'id_staging'),
				defaultDirectory: '/srv/app',
				recentDirectories: ['/srv/app'],
				source: 'user',
			});
			assert.strictEqual(changeEvents, 1);

			// Lookup by id, alias and name (case-insensitive fallback).
			assert.deepStrictEqual(await svc.getHost(created.id), created);
			assert.deepStrictEqual(await svc.getHost('My-Staging-Box'), created);
			assert.deepStrictEqual(await svc.getHost('my staging box'), created);

			const updated = await svc.upsertHost({
				id: created.id,
				name: 'My Staging Box',
				hostName: 'staging2.example.com',
				user: 'admin',
				port: 2200,
				defaultDirectory: '/deploy/app',
				recentDirectories: ['/srv/extra', 'deploy/current'],
			});

			assert.strictEqual(updated.id, created.id);
			assert.strictEqual(updated.createdAt, created.createdAt);
			assert.ok(updated.updatedAt >= created.updatedAt);
			assert.deepStrictEqual(summarizeHost(updated), {
				name: 'My Staging Box',
				alias: 'My-Staging-Box',
				hostName: 'staging2.example.com',
				user: 'admin',
				port: 2200,
				os: 'linux',
				identityFile: path.join(tmpDir, 'home', '.ssh', 'id_staging'),
				defaultDirectory: '/deploy/app',
				recentDirectories: ['/deploy/app', '/srv/extra', '/deploy/current', '/srv/app'],
				source: 'user',
			});
			assert.strictEqual((await svc.listHosts()).length, 1);
			assert.strictEqual(changeEvents, 2);

			const persisted = JSON.parse(await fs.readFile(path.join(tmpDir, 'aexus', 'cloud-hosts.json'), 'utf8')) as IAdeCloudHost[];
			assert.deepStrictEqual(persisted.map(h => ({ id: h.id, alias: h.alias, hostName: h.hostName })), [{
				id: created.id,
				alias: 'My-Staging-Box',
				hostName: 'staging2.example.com',
			}]);
		});

		test('rejects upserts without a name or address', async () => {
			const svc = disposables.add(createService(tmpDir));

			await assert.rejects(() => svc.upsertHost({ name: '', hostName: '' }), /Cloud Host name is required/);
			await assert.rejects(() => svc.upsertHost({ name: 'No Address', hostName: '   ' }), /Cloud Host address/);
			assert.deepStrictEqual(await svc.listHosts(), []);
		});

		test('deletes hosts by alias and id and reports misses', async () => {
			const svc = disposables.add(createService(tmpDir));
			let changeEvents = 0;
			disposables.add(svc.onDidChangeHosts(() => changeEvents++));

			const alpha = await svc.upsertHost({ name: 'Alpha', hostName: 'alpha.example.com' });
			const beta = await svc.upsertHost({ name: 'Beta', hostName: 'beta.example.com' });

			assert.strictEqual(await svc.deleteHost('Alpha'), true);
			assert.strictEqual(await svc.deleteHost(alpha.id), false);
			assert.strictEqual(await svc.getHost('Alpha'), undefined);
			assert.strictEqual(await svc.deleteHost(beta.id), true);
			assert.deepStrictEqual(await svc.listHosts(), []);
			assert.strictEqual(await svc.deleteHost('beta'), false);
			assert.strictEqual(changeEvents, 4);

			const raw = await fs.readFile(path.join(tmpDir, 'aexus', 'cloud-hosts.json'), 'utf8');
			assert.deepStrictEqual(JSON.parse(raw), []);
		});

		test('records recent directories with de-duplication and OS-specific path normalization', async () => {
			const svc = disposables.add(createService(tmpDir));

			const linuxHost = await svc.upsertHost({
				name: 'Linux Box',
				hostName: 'linux.example.com',
				defaultDirectory: '/srv/app',
			});
			const first = await svc.recordRecentDirectory(linuxHost.id, '/srv/other');
			assert.deepStrictEqual(first?.recentDirectories, ['/srv/other', '/srv/app']);
			assert.strictEqual(first?.defaultDirectory, '/srv/app');

			const second = await svc.recordRecentDirectory(linuxHost.alias, '/srv/app');
			assert.deepStrictEqual(second?.recentDirectories, ['/srv/app', '/srv/other']);
			assert.strictEqual(second?.defaultDirectory, '/srv/app');

			assert.strictEqual(await svc.recordRecentDirectory('does-not-exist', '/srv/x'), undefined);

			const windowsHost = await svc.upsertHost({
				name: 'Win Box',
				hostName: 'win.example.com',
				os: 'windows',
				defaultDirectory: 'C:\\work\\app',
			});
			assert.strictEqual(windowsHost.defaultDirectory, '/C:/work/app');
			const winUpdated = await svc.recordRecentDirectory(windowsHost.id, 'D:\\data');
			assert.deepStrictEqual(winUpdated?.recentDirectories, ['/D:/data', '/C:/work/app']);
		});

		test('generates an effective SSH config where managed hosts precede the user config', async () => {
			const homedir = path.join(tmpDir, 'home');
			const userSshConfigPath = path.join(homedir, '.ssh', 'config');
			await writeText(userSshConfigPath, 'Host personal\n    HostName personal.example.com\n');

			const svc = disposables.add(createService(tmpDir));
			await svc.upsertHost({
				name: 'My Staging Box',
				hostName: 'deploy@staging.example.com:2222',
				defaultDirectory: 'srv/app',
				identityFile: '~/.ssh/id_staging',
			});

			const effectivePath = await svc.getEffectiveSshConfigPath();
			const managedPath = path.join(tmpDir, 'aexus', 'ssh', 'aexus-managed-hosts.conf');
			assert.strictEqual(effectivePath, path.join(tmpDir, 'aexus', 'ssh', 'effective_ssh_config'));

			const effectiveContent = await fs.readFile(effectivePath, 'utf8');
			const uidTag = typeof process.getuid === 'function' ? String(process.getuid()) : 'u';
			const muxLines = isWindows ? [] : [
				'    ControlMaster auto',
				`    ControlPath /tmp/aexus-cm-${uidTag}/%C`,
				'    ControlPersist 1800s',
			];
			assert.deepStrictEqual(effectiveContent, [
				'# Effective SSH config generated by Aexus Code (Aexus managed hosts take precedence, then user ~/.ssh/config).',
				`Include "${managedPath}"`,
				`Include "${userSshConfigPath}"`,
				'',
				'Host *',
				'    StrictHostKeyChecking accept-new',
				...muxLines,
				'',
			].join('\n'));
			assert.ok(effectiveContent.indexOf(`Include "${managedPath}"`) < effectiveContent.indexOf(`Include "${userSshConfigPath}"`));

			const managedContent = await fs.readFile(managedPath, 'utf8');
			assert.deepStrictEqual(managedContent, [
				'# Managed by Aexus Code Cloud Hosts. Private keys and credentials are never stored in this file.',
				'',
				'Host My-Staging-Box my-staging-box',
				'    HostName staging.example.com',
				'    User deploy',
				'    Port 2222',
				`    IdentityFile "${path.join(homedir, '.ssh', 'id_staging')}"`,
				'    IdentitiesOnly yes',
				'    ServerAliveInterval 15',
				'    ServerAliveCountMax 3',
				'',
			].join('\n'));
		});

		test('omits the user Include when ~/.ssh/config does not exist yet', async () => {
			const svc = disposables.add(createService(tmpDir));
			await svc.upsertHost({ name: 'Solo', hostName: 'solo.example.com' });

			const effectivePath = await svc.getEffectiveSshConfigPath();
			const managedPath = path.join(tmpDir, 'aexus', 'ssh', 'aexus-managed-hosts.conf');
			const uidTag = typeof process.getuid === 'function' ? String(process.getuid()) : 'u';
			const muxLines = isWindows ? [] : [
				'    ControlMaster auto',
				`    ControlPath /tmp/aexus-cm-${uidTag}/%C`,
				'    ControlPersist 1800s',
			];
			assert.deepStrictEqual(await fs.readFile(effectivePath, 'utf8'), [
				'# Effective SSH config generated by Aexus Code (Aexus managed hosts take precedence, then user ~/.ssh/config).',
				`Include "${managedPath}"`,
				'',
				'Host *',
				'    StrictHostKeyChecking accept-new',
				...muxLines,
				'',
			].join('\n'));
		});

		test('routes effective SSH config to a space-free directory and preserves HostKeyAlias when userDataPath contains spaces', async () => {
			const homedir = path.join(tmpDir, 'home');
			const spacedUserData = path.join(tmpDir, 'Application Support', 'Aexus Code');
			const userSshCfg = path.join(homedir, '.ssh', 'config');
			await writeText(userSshCfg, [
				'Host ubuntu-target1',
				'    HostName 127.0.0.1',
				'    Port 12237',
				'    User "lab"',
				'    ProxyJump GPU-server',
				'    HostKeyAlias vmlab-gpubupt208-ubuntu-target1',
				'',
			].join('\n'));

			const svc = disposables.add(new AdeCloudHostNodeService({
				homedir,
				userDataPath: spacedUserData,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode'),
				sshConfigPath: userSshCfg,
				syncUserSshDir: false,
				autoImportOnFirstLoad: true,
			}));

			const effectivePath = await svc.getEffectiveSshConfigPath();
			assert.strictEqual(/\s/.test(effectivePath), false, `Expected space-free SSH config path, got: ${effectivePath}`);
			assert.strictEqual(effectivePath, path.join(homedir, '.aexus-code', 'ssh', 'effective_ssh_config'));

			const managedPath = path.join(homedir, '.aexus-code', 'ssh', 'aexus-managed-hosts.conf');
			const managedContent = await fs.readFile(managedPath, 'utf8');
			assert.ok(managedContent.includes('ProxyJump GPU-server'));
			assert.ok(managedContent.includes('HostKeyAlias vmlab-gpubupt208-ubuntu-target1'));
		});

		test('defaults syncUserSshDir to false and never mutates ~/.ssh/config or creates ~/.ssh/aexus-code-hosts.conf', async () => {
			const homedir = path.join(tmpDir, 'home');
			const userSshCfg = path.join(homedir, '.ssh', 'config');
			const originalContent = 'Host personal\n    HostName personal.example.com\n    StrictHostKeyChecking yes\n';
			await writeText(userSshCfg, originalContent);

			const prevXdg = process.env.XDG_CONFIG_HOME;
			const prevAppData = process.env.APPDATA;
			delete process.env.XDG_CONFIG_HOME;
			delete process.env.APPDATA;
			try {
				// Omit BOTH `syncUserSshDir` and `userDataPath` to verify the default never touches ~/.ssh/config.
				const svc = disposables.add(new AdeCloudHostNodeService({
					homedir,
					vsCodeUserDataDir: path.join(tmpDir, 'vscode'),
					sshConfigPath: userSshCfg,
					autoImportOnFirstLoad: false,
				}));

				await svc.upsertHost({
					name: 'GPU Cluster',
					alias: 'gpu-cluster',
					hostName: '10.42.8.100',
					user: 'ubuntu',
					strictHostKeyChecking: 'no',
				});

				assert.strictEqual(await fs.readFile(userSshCfg, 'utf8'), originalContent);
				assert.strictEqual(await exists(path.join(homedir, '.ssh', 'aexus-code-hosts.conf')), false);

				const effectiveCfg = await fs.readFile(await svc.getEffectiveSshConfigPath(), 'utf8');
				assert.ok(effectiveCfg.includes(`Include "${userSshCfg}"`));
			} finally {
				if (prevXdg === undefined) { delete process.env.XDG_CONFIG_HOME; } else { process.env.XDG_CONFIG_HOME = prevXdg; }
				if (prevAppData === undefined) { delete process.env.APPDATA; } else { process.env.APPDATA = prevAppData; }
			}
		});

		test('reorderHosts persists custom order across reloads, matches case-insensitively, and preserves omitted hosts', async () => {
			const homedir = path.join(tmpDir, 'home');
			const userDataPath = path.join(tmpDir, 'aexus-reorder');
			const opts = {
				homedir,
				userDataPath,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				syncUserSshDir: false,
				autoImportOnFirstLoad: false,
			};
			const svc = disposables.add(new AdeCloudHostNodeService(opts));
			await svc.upsertHost({ name: 'Alpha Box', alias: 'alpha', hostName: '10.0.0.1', os: 'linux' });
			await svc.upsertHost({ name: 'Beta Box', alias: 'BetaHost', hostName: '10.0.0.2', os: 'linux' });
			await svc.upsertHost({ name: 'Gamma Box', alias: 'gamma', hostName: '10.0.0.3', os: 'macos' });
			await svc.upsertHost({ name: 'Delta Box', alias: 'delta', hostName: '10.0.0.4', os: 'windows' });

			let changeCount = 0;
			disposables.add(svc.onDidChangeHosts(() => { changeCount++; }));

			// Partial reorder with case-insensitive alias + display name + duplicate + unknown ref:
			// listed hosts come first in requested order, omitted hosts follow in original relative order.
			const reordered = await svc.reorderHosts(['GAMMA', 'betahost', 'GAMMA', 'missing-host']);
			assert.deepStrictEqual(reordered.map(h => h.alias), ['gamma', 'BetaHost', 'alpha', 'delta']);
			assert.strictEqual(changeCount, 1);

			// No-op reorder does not fire duplicate change events.
			const noop = await svc.reorderHosts(['gamma', 'BetaHost', 'alpha', 'delta']);
			assert.deepStrictEqual(noop.map(h => h.alias), ['gamma', 'BetaHost', 'alpha', 'delta']);
			assert.strictEqual(changeCount, 1);

			// Re-instantiate service from the same userDataPath to verify cloud-hosts.json persisted the custom order.
			const reloaded = disposables.add(new AdeCloudHostNodeService(opts));
			const reloadedHosts = await reloaded.listHosts();
			assert.deepStrictEqual(reloadedHosts.map(h => h.alias), ['gamma', 'BetaHost', 'alpha', 'delta']);
		});
	});

	(isWindows ? suite.skip : suite)('remote transport', () => {
		async function createService(root: string): Promise<AdeCloudHostNodeService> {
			const homedir = path.join(root, 'home');
			const svc = new AdeCloudHostNodeService({
				homedir,
				userDataPath: path.join(root, 'aexus'),
				vsCodeUserDataDir: path.join(root, 'vscode'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				autoImportOnFirstLoad: false,
				sshExecutable: await createMockSsh(root),
			});
			await svc.upsertHost({ name: 'Mock Host', alias: 'mock-host', hostName: 'mock.example.com', os: 'linux' });
			return svc;
		}

		test('reports successful and failed connection checks', async () => {
			const svc = disposables.add(await createService(tmpDir));

			const check = await svc.testConnection('mock-host');
			const expectedOs = os.type() === 'Darwin' ? 'macos' : 'linux';
			assert.deepStrictEqual(
				{ ok: check.ok, os: check.os, remoteHome: check.remoteHome },
				{ ok: true, os: expectedOs, remoteHome: os.homedir() },
			);
			assert.ok(
				check.remoteUname === os.type() || Boolean(check.remoteUname?.startsWith(`${os.type()} (`)),
				`Expected remoteUname to match "${os.type()}" or "${os.type()} (<distro>)", got ${JSON.stringify(check.remoteUname)}`,
			);
			assert.strictEqual(typeof check.latencyMs, 'number');
			const stored = await svc.getHost('mock-host');
			assert.deepStrictEqual(
				{ ok: stored?.lastTestStatus?.ok, os: stored?.lastTestStatus?.os },
				{ ok: true, os: expectedOs },
			);

			await svc.upsertHost({ name: 'Broken Host', alias: 'broken-host', hostName: 'broken.example.com', os: 'linux' });
			const failed = await svc.testConnection('broken-host');
			assert.strictEqual(failed.ok, false);
			assert.ok(failed.error?.includes('Connection refused'));
			assert.strictEqual((await svc.getHost('broken-host'))?.lastTestStatus?.ok, false);
		});

		test('stats, lists and reads remote files and directories', async () => {
			const remoteRoot = path.join(tmpDir, 'remote');
			await writeText(path.join(remoteRoot, 'hello.txt'), 'hello world\n');
			await writeText(path.join(remoteRoot, 'sub', 'nested.txt'), 'nested\n');
			await writeText(path.join(remoteRoot, 'plain.txt'), 'plain\n');
			const svc = disposables.add(await createService(tmpDir));

			const dirStat = await svc.remoteStat('mock-host', remoteRoot);
			assert.strictEqual(dirStat.type, 'directory');
			assert.ok(dirStat.mtime > 0);
			assert.strictEqual(dirStat.ctime, dirStat.mtime);

			const fileStat = await svc.remoteStat('mock-host', path.join(remoteRoot, 'hello.txt'));
			assert.deepStrictEqual({ type: fileStat.type, size: fileStat.size }, { type: 'file', size: 'hello world\n'.length });

			const entries = await svc.remoteReadDir('mock-host', remoteRoot);
			assert.deepStrictEqual(
				entries.map(e => `${e.type}:${e.name}`).sort(),
				['directory:sub', 'file:hello.txt', 'file:plain.txt'],
			);

			assert.strictEqual((await svc.remoteReadFile('mock-host', path.join(remoteRoot, 'hello.txt'))).toString(), 'hello world\n');
			assert.strictEqual((await svc.remoteReadFile('mock-host', path.join(remoteRoot, 'sub', 'nested.txt'))).toString(), 'nested\n');

			await assert.rejects(() => svc.remoteStat('mock-host', path.join(remoteRoot, 'missing.txt')), /\[ENOENT\]/);
			await assert.rejects(() => svc.remoteReadDir('mock-host', path.join(remoteRoot, 'missing')), /\[ENOENT\]/);
			await assert.rejects(() => svc.remoteReadDir('mock-host', path.join(remoteRoot, 'plain.txt')), /\[ENOTDIR\]/);
			await assert.rejects(() => svc.remoteReadFile('mock-host', path.join(remoteRoot, 'missing.txt')), /\[ENOENT\]/);
			await assert.rejects(() => svc.remoteReadFile('mock-host', path.join(remoteRoot, 'sub')), /\[EISDIR\]/);
		});

		test('writes, creates directories, renames, copies and deletes remote paths', async () => {
			const remoteRoot = path.join(tmpDir, 'remote');
			await fs.mkdir(remoteRoot, { recursive: true });
			const svc = disposables.add(await createService(tmpDir));

			// Write (with implicit parent directory creation) and overwrite semantics.
			const nestedFile = path.join(remoteRoot, 'nested', 'deep', 'created.txt');
			await svc.remoteWriteFile('mock-host', nestedFile, VSBuffer.fromString('created content'), { create: true, overwrite: true });
			assert.strictEqual(await fs.readFile(nestedFile, 'utf8'), 'created content');
			await assert.rejects(
				() => svc.remoteWriteFile('mock-host', nestedFile, VSBuffer.fromString('again'), { create: true, overwrite: false }),
				/\[EEXIST\]/,
			);
			await svc.remoteWriteFile('mock-host', nestedFile, VSBuffer.fromString('replaced content'), { create: true, overwrite: true });
			assert.strictEqual(await fs.readFile(nestedFile, 'utf8'), 'replaced content');
			await assert.rejects(
				() => svc.remoteWriteFile('mock-host', path.join(remoteRoot, 'missing.txt'), VSBuffer.fromString('x'), { create: false, overwrite: true }),
				/\[ENOENT\]/,
			);

			// Mkdir is recursive.
			const madeDir = path.join(remoteRoot, 'made', 'nested');
			await svc.remoteMkdir('mock-host', madeDir);
			assert.strictEqual((await fs.stat(madeDir)).isDirectory(), true);
			assert.deepStrictEqual(await svc.remoteReadDir('mock-host', madeDir), []);

			// Rename with and without overwrite.
			const renameFrom = path.join(remoteRoot, 'move-me.txt');
			await writeText(renameFrom, 'move\n');
			const renameTo = path.join(remoteRoot, 'moved', 'dest.txt');
			await svc.remoteRename('mock-host', renameFrom, renameTo, false);
			assert.strictEqual(await fs.readFile(renameTo, 'utf8'), 'move\n');
			assert.strictEqual(await exists(renameFrom), false);

			const occupied = path.join(remoteRoot, 'occupied.txt');
			await writeText(occupied, 'occupied\n');
			await assert.rejects(() => svc.remoteRename('mock-host', renameTo, occupied, false), /\[EEXIST\]/);
			await svc.remoteRename('mock-host', renameTo, occupied, true);
			assert.strictEqual(await fs.readFile(occupied, 'utf8'), 'move\n');
			await assert.rejects(
				() => svc.remoteRename('mock-host', path.join(remoteRoot, 'missing.txt'), occupied, true),
				/\[ENOENT\]/,
			);

			// Copy files and directories.
			const copySource = path.join(remoteRoot, 'copy-src.txt');
			await writeText(copySource, 'copy me\n');
			const copyTarget = path.join(remoteRoot, 'copies', 'copy-dst.txt');
			await svc.remoteCopy('mock-host', copySource, copyTarget, false);
			assert.strictEqual(await fs.readFile(copyTarget, 'utf8'), 'copy me\n');
			await assert.rejects(() => svc.remoteCopy('mock-host', copySource, copyTarget, false), /\[EEXIST\]/);
			await svc.remoteCopy('mock-host', copySource, copyTarget, true);
			assert.strictEqual(await fs.readFile(copyTarget, 'utf8'), 'copy me\n');

			const dirCopyTarget = path.join(remoteRoot, 'sub-copy');
			await writeText(path.join(remoteRoot, 'sub', 'nested.txt'), 'nested\n');
			await svc.remoteCopy('mock-host', path.join(remoteRoot, 'sub'), dirCopyTarget, true);
			assert.strictEqual(await fs.readFile(path.join(dirCopyTarget, 'nested.txt'), 'utf8'), 'nested\n');
			await assert.rejects(
				() => svc.remoteCopy('mock-host', path.join(remoteRoot, 'missing.txt'), copyTarget, true),
				/\[ENOENT\]/,
			);

			// Delete files, empty directories and trees.
			await svc.remoteDelete('mock-host', copyTarget, false);
			assert.strictEqual(await exists(copyTarget), false);
			await assert.rejects(() => svc.remoteStat('mock-host', copyTarget), /\[ENOENT\]/);
			await svc.remoteDelete('mock-host', madeDir, false);
			assert.strictEqual(await exists(madeDir), false);

			// A non-recursive delete refuses to remove a non-empty directory.
			await assert.rejects(() => svc.remoteDelete('mock-host', remoteRoot, false));
			assert.strictEqual(await exists(remoteRoot), true);
			await svc.remoteDelete('mock-host', dirCopyTarget, true);
			assert.strictEqual(await exists(dirCopyTarget), false);

			await assert.rejects(() => svc.remoteDelete('mock-host', path.join(remoteRoot, 'missing-dir'), true), /\[ENOENT\]/);
			await assert.rejects(() => svc.remoteDelete('mock-host', '/', true), /\[EACCES\]/);
		});

		test('parses git status and HEAD contents over the mock transport', async () => {
			const repoDir = path.join(tmpDir, 'repo');
			await fs.mkdir(repoDir, { recursive: true });
			runGitSync(repoDir, ['init']);
			runGitSync(repoDir, ['config', 'user.name', 'Test']);
			runGitSync(repoDir, ['config', 'user.email', 'test@example.com']);
			await writeText(path.join(repoDir, 'tracked.txt'), 'original\n');
			await writeText(path.join(repoDir, 'gone.txt'), 'gone\n');
			runGitSync(repoDir, ['add', '.']);
			runGitSync(repoDir, ['commit', '-m', 'initial']);

			await writeText(path.join(repoDir, 'tracked.txt'), 'modified\n');
			await writeText(path.join(repoDir, 'staged.txt'), 'staged\n');
			runGitSync(repoDir, ['add', 'staged.txt']);
			await writeText(path.join(repoDir, 'untracked.txt'), 'untracked\n');
			await fs.rm(path.join(repoDir, 'gone.txt'));

			const svc = disposables.add(await createService(tmpDir));

			const statuses = await svc.remoteGitStatus('mock-host', repoDir);
			assert.deepStrictEqual(
				statuses
					.map(s => ({ relativePath: s.relativePath, status: s.status, staged: s.staged }))
					.sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
				[
					{ relativePath: 'gone.txt', status: 'D', staged: false },
					{ relativePath: 'staged.txt', status: 'A', staged: true },
					{ relativePath: 'tracked.txt', status: 'M', staged: false },
					{ relativePath: 'untracked.txt', status: 'U', staged: false },
				],
			);
			assert.strictEqual(await svc.remoteGitShowHead('mock-host', repoDir, 'tracked.txt'), 'original\n');

			// Non repositories and Windows hosts report no status.
			assert.deepStrictEqual(await svc.remoteGitStatus('mock-host', tmpDir), []);
			await svc.upsertHost({ name: 'Win Host', alias: 'win-host', hostName: 'win.example.com', os: 'windows' });
			assert.deepStrictEqual(await svc.remoteGitStatus('win-host', 'C:\\repo'), []);
		});

		test('scopes git status and HEAD contents to a subdirectory inside a larger repository', async () => {
			const repoDir = path.join(tmpDir, 'monorepo');
			const appDir = path.join(repoDir, 'packages', 'app');
			await fs.mkdir(appDir, { recursive: true });
			runGitSync(repoDir, ['init']);
			runGitSync(repoDir, ['config', 'user.name', 'Test']);
			runGitSync(repoDir, ['config', 'user.email', 'test@example.com']);
			await writeText(path.join(appDir, 'tracked.txt'), 'original app\n');
			await writeText(path.join(appDir, 'other.txt'), 'other app\n');
			await writeText(path.join(repoDir, 'packages', 'other', 'tracked.txt'), 'original other\n');
			runGitSync(repoDir, ['add', '.']);
			runGitSync(repoDir, ['commit', '-m', 'initial']);

			// Changes inside packages/app plus changes outside it (sibling package and repo root).
			await writeText(path.join(appDir, 'tracked.txt'), 'modified app\n');
			await writeText(path.join(appDir, 'untracked.txt'), 'untracked app\n');
			await writeText(path.join(repoDir, 'packages', 'other', 'tracked.txt'), 'modified other\n');
			await writeText(path.join(repoDir, 'root-untracked.txt'), 'root untracked\n');

			const svc = disposables.add(await createService(tmpDir));

			// The repository-root-relative paths emitted by `git status --porcelain` must be
			// stripped of the `packages/app/` prefix, and changes outside packages/app ignored.
			const statuses = await svc.remoteGitStatus('mock-host', appDir);
			assert.deepStrictEqual(
				statuses
					.map(entry => ({ relativePath: entry.relativePath, status: entry.status, staged: entry.staged }))
					.sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
				[
					{ relativePath: 'tracked.txt', status: 'M', staged: false },
					{ relativePath: 'untracked.txt', status: 'U', staged: false },
				],
			);

			// HEAD resolves both from the subdirectory and from the repository root.
			assert.strictEqual(await svc.remoteGitShowHead('mock-host', appDir, 'tracked.txt'), 'original app\n');
			assert.strictEqual(await svc.remoteGitShowHead('mock-host', repoDir, 'packages/app/tracked.txt'), 'original app\n');
		});

		test('respects user ~/.ssh/config StrictHostKeyChecking without overriding via CLI unless host specifies it', async () => {
			const argsLog = path.join(tmpDir, 'ssh-args.log');
			const spySsh = path.join(tmpDir, 'spy-ssh.sh');
			await fs.writeFile(spySsh, [
				'#!/bin/sh',
				`printf '%s\\n' "$@" > "${argsLog}"`,
				'echo "linux"',
				'echo "Linux spy 6.0"',
				'echo "/home/tester"',
				'',
			].join('\n'), { encoding: 'utf8', mode: 0o755 });
			await fs.chmod(spySsh, 0o755);

			const homedir = path.join(tmpDir, 'home');
			const userSshCfg = path.join(homedir, '.ssh', 'config');
			await writeText(userSshCfg, 'Host *\n    StrictHostKeyChecking yes\n');

			const svc = disposables.add(new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode'),
				sshConfigPath: userSshCfg,
				syncUserSshDir: false,
				autoImportOnFirstLoad: false,
				sshExecutable: spySsh,
			}));

			await svc.upsertHost({ name: 'Default Policy Box', alias: 'default-policy', hostName: '10.0.0.10' });
			const effectiveCfg = await fs.readFile(await svc.getEffectiveSshConfigPath(), 'utf8');
			const userIncludeIdx = effectiveCfg.indexOf(`Include "${userSshCfg}"`);
			const fallbackIdx = effectiveCfg.indexOf('StrictHostKeyChecking accept-new');
			assert.ok(userIncludeIdx >= 0, 'effective_ssh_config must include user ssh config');
			assert.ok(fallbackIdx > userIncludeIdx, 'fallback StrictHostKeyChecking must appear after user ssh config (first-match-wins)');

			await svc.testConnection('default-policy');
			const defaultArgs = await fs.readFile(argsLog, 'utf8');
			assert.strictEqual(defaultArgs.includes('StrictHostKeyChecking='), false, 'CLI must not override user ssh_config when host has no explicit strictHostKeyChecking');

			await svc.upsertHost({ name: 'Explicit Policy Box', alias: 'explicit-policy', hostName: '10.0.0.11', strictHostKeyChecking: 'yes' });
			await svc.testConnection('explicit-policy');
			const explicitArgs = await fs.readFile(argsLog, 'utf8');
			assert.strictEqual(explicitArgs.includes('StrictHostKeyChecking=yes'), true, 'CLI should pass explicit per-host StrictHostKeyChecking');
		});

		test('strips all AEXUS_ADE_* control-plane env vars before spawning ssh', async () => {
			const envLog = path.join(tmpDir, 'ssh-env.log');
			const spySsh = path.join(tmpDir, 'spy-env-ssh.sh');
			await fs.writeFile(spySsh, [
				'#!/bin/sh',
				`{`,
				`  echo "CONTROL_FILE=\${AEXUS_ADE_CONTROL_FILE:-}"`,
				`  echo "TOKEN=\${AEXUS_ADE_TOKEN:-}"`,
				`  echo "SOCKET=\${AEXUS_ADE_SOCKET:-}"`,
				`  echo "SESSION_TOKEN=\${AEXUS_ADE_SESSION_TOKEN:-}"`,
				`  echo "CALLER=\${AEXUS_ADE_CALLER:-}"`,
				`  echo "BENIGN=\${AEXUS_BENIGN_SSH_TEST:-}"`,
				`} > "${envLog}"`,
				'echo "Linux (ubuntu)|/home/tester"',
				'',
			].join('\n'), { encoding: 'utf8', mode: 0o755 });
			await fs.chmod(spySsh, 0o755);

			const testVars: Record<string, string> = {
				AEXUS_ADE_CONTROL_FILE: '/tmp/secret-control.json',
				AEXUS_ADE_TOKEN: 'master-secret-token',
				AEXUS_ADE_SOCKET: '/tmp/secret-control.sock',
				AEXUS_ADE_SESSION_TOKEN: 'aexus-cap.secret.sig',
				AEXUS_ADE_CALLER: 'governor',
				AEXUS_BENIGN_SSH_TEST: 'preserved',
			};
			const prev: Record<string, string | undefined> = {};
			for (const [k, v] of Object.entries(testVars)) {
				prev[k] = process.env[k];
				process.env[k] = v;
			}
			try {
				const homedir = path.join(tmpDir, 'home');
				const svc = disposables.add(new AdeCloudHostNodeService({
					userDataPath: path.join(tmpDir, 'aexus'),
					homedir,
					vsCodeUserDataDir: path.join(tmpDir, 'vscode'),
					sshConfigPath: path.join(homedir, '.ssh', 'config'),
					autoImportOnFirstLoad: false,
					sshExecutable: spySsh,
				}));
				await svc.upsertHost({ name: 'Env Scrub Box', alias: 'env-scrub', hostName: '10.0.0.12' });
				const res = await svc.testConnection('env-scrub');
				assert.strictEqual(res.ok, true);

				const captured = await fs.readFile(envLog, 'utf8');
				assert.deepStrictEqual(captured.trim().split('\n'), [
					'CONTROL_FILE=',
					'TOKEN=',
					'SOCKET=',
					'SESSION_TOKEN=',
					'CALLER=',
					'BENIGN=preserved',
				]);
			} finally {
				for (const [k, v] of Object.entries(prev)) {
					if (v === undefined) { delete process.env[k]; } else { process.env[k] = v; }
				}
			}
		});

		test('remoteIsPidAlive returns true for ALIVE, false for DEAD, and throws on SSH transport failure (P1-7)', async () => {
			const modeFile = path.join(tmpDir, 'pid-probe-mode.txt');
			const spySsh = path.join(tmpDir, 'spy-pid-ssh.sh');
			await fs.writeFile(spySsh, [
				'#!/bin/sh',
				`MODE="$(cat "${modeFile}")"`,
				'if [ "$MODE" = "alive" ]; then printf ALIVE; exit 0; fi',
				'if [ "$MODE" = "dead" ]; then printf DEAD; exit 0; fi',
				'echo "ssh: connect to host timed out" >&2',
				'exit 255',
				'',
			].join('\n'), { encoding: 'utf8', mode: 0o755 });
			await fs.chmod(spySsh, 0o755);

			const homedir = path.join(tmpDir, 'home-pid');
			const svc = disposables.add(new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus-pid'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode-pid'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				autoImportOnFirstLoad: false,
				sshExecutable: spySsh,
			}));
			await svc.upsertHost({ name: 'PID Box', alias: 'pid-box', hostName: '10.0.0.15' });

			await fs.writeFile(modeFile, 'alive', 'utf8');
			assert.strictEqual(await svc.remoteIsPidAlive('pid-box', 4242), true);

			await fs.writeFile(modeFile, 'dead', 'utf8');
			assert.strictEqual(await svc.remoteIsPidAlive('pid-box', 4242), false);

			await fs.writeFile(modeFile, 'ssh_err', 'utf8');
			await assert.rejects(
				() => svc.remoteIsPidAlive('pid-box', 4242),
				/Remote PID probe failed/i,
				'SSH transport error must throw instead of falsely reporting PID dead',
			);
		});

		test('remoteBatchProbe executes single-SSH POSIX batch (NOW, PIDs, files, non-git dir, persistent sessions) cleanly', async () => {
			const batchSsh = path.join(tmpDir, 'mock-batch-ssh.sh');
			const sessionBaseDir = path.join(tmpDir, 'remote-sessions');
			const liveSessDir = path.join(sessionBaseDir, 'claude-sess1-aaaa');
			const deadSessDir = path.join(sessionBaseDir, 'claude-sess1-bbbb');
			const existingFile = path.join(tmpDir, 'ckpt.bin');
			const missingFile = path.join(tmpDir, 'does-not-exist.bin');
			const nonGitDir = path.join(tmpDir, 'not-a-git-repo');
			await fs.mkdir(liveSessDir, { recursive: true });
			await fs.mkdir(deadSessDir, { recursive: true });
			await fs.mkdir(nonGitDir, { recursive: true });
			await fs.writeFile(existingFile, 'weights', 'utf8');
			await fs.writeFile(path.join(liveSessDir, 'agent.pid'), String(process.pid), 'utf8');
			await fs.writeFile(path.join(deadSessDir, 'agent.pid'), '999999', 'utf8');
			await fs.writeFile(path.join(deadSessDir, 'exit.code'), '137', 'utf8');

			await fs.writeFile(batchSsh, [
				'#!/bin/sh',
				`export AEXUS_REMOTE_SESSION_DIR="${sessionBaseDir}"`,
				'while [ "$#" -gt 0 ]; do',
				'  if [ "$1" = "--" ]; then shift; break; fi',
				'  shift',
				'done',
				'shift', // drop host alias
				'exec sh -c "$1"',
				'',
			].join('\n'), { encoding: 'utf8', mode: 0o755 });
			await fs.chmod(batchSsh, 0o755);

			const homedir = path.join(tmpDir, 'home-batch');
			const svc = disposables.add(new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus-batch'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode-batch'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				autoImportOnFirstLoad: false,
				sshExecutable: batchSsh,
			}));
			await svc.upsertHost({ name: 'Batch Box', alias: 'batch-box', hostName: '10.0.0.16', os: 'linux' });

			const result = await svc.remoteBatchProbe('batch-box', {
				pids: [process.pid, 999999],
				filePaths: [existingFile, missingFile],
				gitPaths: [nonGitDir],
				persistentPrefixes: ['claude-sess1'],
			});

			assert.ok(typeof result.remoteNowMs === 'number' && result.remoteNowMs > 1_000_000_000_000, 'remoteNowMs populated');
			assert.strictEqual(result.pidAlive[process.pid], true, 'current process PID is alive');
			assert.strictEqual(result.pidAlive[999999], false, 'nonexistent PID is dead');
			assert.ok(typeof result.fileMtime[existingFile] === 'number' && result.fileMtime[existingFile]! > 0, 'existing file mtime returned');
			assert.strictEqual(result.fileMtime[missingFile], undefined, 'missing file returns undefined');
			assert.strictEqual(result.gitHead[nonGitDir], undefined, 'non-git dir returns undefined without failing batch exit code');
			assert.deepStrictEqual(result.persistentSessions['claude-sess1'], { aliveCount: 1, exitedCodes: [137] });
		});

		test('Audit #15: per-host async SSH pool bounds concurrent processes strictly below OpenSSH MaxSessions and micro-batches stat/readdir bursts', async () => {
			if (isWindows) {
				return;
			}
			const metricsDir = path.join(tmpDir, 'ssh-metrics');
			const activeDir = path.join(metricsDir, 'active');
			const countFile = path.join(metricsDir, 'invocations.log');
			const peakFile = path.join(metricsDir, 'peak.log');
			await fs.mkdir(activeDir, { recursive: true });

			// Instrument mock SSH to record invocation count AND real overlapping concurrent SSH process count!
			const pooledSsh = path.join(tmpDir, 'mock-pooled-ssh.sh');
			await fs.writeFile(pooledSsh, [
				'#!/bin/sh',
				`ACTIVE_DIR="${activeDir}"`,
				`COUNT_FILE="${countFile}"`,
				`PEAK_FILE="${peakFile}"`,
				'echo 1 >> "$COUNT_FILE"',
				'MARKER="$ACTIVE_DIR/$$.$(date +%s%N 2>/dev/null || echo 0)"',
				'touch "$MARKER"',
				'CUR=$(ls -1 "$ACTIVE_DIR" 2>/dev/null | wc -l | tr -d " ")',
				'echo "$CUR" >> "$PEAK_FILE"',
				'cleanup() { rm -f "$MARKER"; }',
				'trap cleanup EXIT',
				'while [ "$#" -gt 0 ]; do',
				'  if [ "$1" = "--" ]; then shift; break; fi',
				'  shift',
				'done',
				'shift', // drop host alias
				'/bin/sh -c "$1"',
				'RC=$?',
				'exit $RC',
				'',
			].join('\n'), { encoding: 'utf8', mode: 0o755 });
			await fs.chmod(pooledSsh, 0o755);

			const homedir = path.join(tmpDir, 'home-pool');
			const svc = disposables.add(new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus-pool'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode-pool'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				autoImportOnFirstLoad: false,
				sshExecutable: pooledSsh,
				maxConcurrentSshPerHost: 3,
				fsMicroBatchWindowMs: 25,
				fsMicroBatchMaxSize: 32,
			}));
			await svc.upsertHost({ name: 'Pool Box', alias: 'pool-box', hostName: '10.0.0.42', os: 'linux' });

			// 1. Concurrency Pool Test: fire 10 overlapping remoteExecCommand calls -> peak active MUST stay <= 3!
			const execResults = await Promise.all(
				Array.from({ length: 10 }, (_, idx) =>
					svc.remoteExecCommand('pool-box', { command: `sleep 0.06; printf "job-${idx}"` }),
				),
			);
			for (let i = 0; i < execResults.length; i++) {
				assert.strictEqual(execResults[i].exitCode, 0);
				assert.strictEqual(execResults[i].outputTail, `job-${i}`);
			}
			const peakLines = (await fs.readFile(peakFile, 'utf8')).trim().split(/\r?\n/).map(n => Number.parseInt(n, 10)).filter(Number.isFinite);
			const observedPeak = Math.max(...peakLines);
			assert.ok(observedPeak <= 3, `Expected real concurrent SSH processes <= 3 (below MaxSessions 10), observed peak: ${observedPeak}`);
			const statsAfterPool = svc.getHostSshPoolStats('pool-box');
			assert.strictEqual(statsAfterPool.active, 0, 'All SSH pool slots released');
			assert.strictEqual(statsAfterPool.queued, 0, 'No dangling waiters');
			assert.ok(statsAfterPool.peakActive <= 3, `Pool stats peakActive <= 3, got ${statsAfterPool.peakActive}`);
			assert.strictEqual(statsAfterPool.totalExecuted, 10);

			// 2. Micro-Batched remoteStat Coalescing: 14 simultaneous stat calls (11 files/dirs + 2 missing + 1 duplicate) -> 1 single SSH process!
			const treeRoot = path.join(tmpDir, 'remote-tree');
			await fs.mkdir(path.join(treeRoot, 'sub dir'), { recursive: true });
			const statTargets: string[] = [];
			for (let i = 0; i < 10; i++) {
				const fp = path.join(treeRoot, `file-${i}.txt`);
				await fs.writeFile(fp, `payload-${i}`, 'utf8');
				statTargets.push(fp);
			}
			statTargets.push(path.join(treeRoot, 'sub dir'));
			const missingA = path.join(treeRoot, 'nope-a.txt');
			const missingB = path.join(treeRoot, 'nope-b.txt');

			const countBeforeStat = (await fs.readFile(countFile, 'utf8')).trim().split(/\r?\n/).filter(Boolean).length;
			const statSettled = await Promise.allSettled([
				...statTargets.map(p => svc.remoteStat('pool-box', p)),
				svc.remoteStat('pool-box', statTargets[0]), // duplicate exact path coalesced
				svc.remoteStat('pool-box', missingA),
				svc.remoteStat('pool-box', missingB),
			]);
			const countAfterStat = (await fs.readFile(countFile, 'utf8')).trim().split(/\r?\n/).filter(Boolean).length;
			assert.strictEqual(countAfterStat - countBeforeStat, 1, `Expected 14 concurrent remoteStat calls to coalesce into 1 SSH process, got ${countAfterStat - countBeforeStat}`);

			for (let i = 0; i < 10; i++) {
				const r = statSettled[i];
				assert.strictEqual(r.status, 'fulfilled');
				assert.strictEqual(r.value.type, 'file');
				assert.strictEqual(r.value.size, `payload-${i}`.length);
			}
			assert.strictEqual(statSettled[10].status, 'fulfilled');
			assert.strictEqual(statSettled[10].value.type, 'directory');
			assert.strictEqual(statSettled[11].status, 'fulfilled');
			assert.strictEqual(statSettled[11].value.type, 'file');
			assert.strictEqual(statSettled[12].status, 'rejected');
			assert.ok(String(statSettled[12].reason).includes('[ENOENT]'));
			assert.strictEqual(statSettled[13].status, 'rejected');
			assert.ok(String(statSettled[13].reason).includes('[ENOENT]'));

			// 3. Micro-Batched remoteReadDir Coalescing: 6 simultaneous readdir calls (4 dirs incl. spaces/quotes + 1 missing + 1 file-as-dir) -> 1 single SSH process!
			const dir1 = path.join(treeRoot, 'd1');
			const dir2 = path.join(treeRoot, 'd2');
			const dir3 = path.join(treeRoot, 'd3');
			const dir4 = path.join(treeRoot, 'sub dir');
			await fs.mkdir(dir1, { recursive: true });
			await fs.mkdir(dir2, { recursive: true });
			await fs.mkdir(dir3, { recursive: true });
			await fs.writeFile(path.join(dir1, 'alpha.ts'), 'a', 'utf8');
			await fs.writeFile(path.join(dir1, 'with space \'quote\'.txt'), 'q', 'utf8');
			await fs.writeFile(path.join(dir2, '.hidden'), 'h', 'utf8');
			await fs.mkdir(path.join(dir3, 'nested'), { recursive: true });
			await fs.writeFile(path.join(dir4, 'inside.md'), 'm', 'utf8');

			const countBeforeRd = (await fs.readFile(countFile, 'utf8')).trim().split(/\r?\n/).filter(Boolean).length;
			const rdSettled = await Promise.allSettled([
				svc.remoteReadDir('pool-box', dir1),
				svc.remoteReadDir('pool-box', dir2),
				svc.remoteReadDir('pool-box', dir3),
				svc.remoteReadDir('pool-box', dir4),
				svc.remoteReadDir('pool-box', path.join(treeRoot, 'missing-dir')),
				svc.remoteReadDir('pool-box', statTargets[0]), // file, not dir -> ENOTDIR
			]);
			const countAfterRd = (await fs.readFile(countFile, 'utf8')).trim().split(/\r?\n/).filter(Boolean).length;
			assert.strictEqual(countAfterRd - countBeforeRd, 1, `Expected 6 concurrent remoteReadDir calls to coalesce into 1 SSH process, got ${countAfterRd - countBeforeRd}`);

			assert.strictEqual(rdSettled[0].status, 'fulfilled');
			assert.deepStrictEqual(rdSettled[0].value.map(e => e.name).sort(), ['alpha.ts', 'with space \'quote\'.txt']);
			assert.strictEqual(rdSettled[1].status, 'fulfilled');
			assert.deepStrictEqual(rdSettled[1].value, [{ name: '.hidden', type: 'file' }]);
			assert.strictEqual(rdSettled[2].status, 'fulfilled');
			assert.deepStrictEqual(rdSettled[2].value, [{ name: 'nested', type: 'directory' }]);
			assert.strictEqual(rdSettled[3].status, 'fulfilled');
			assert.deepStrictEqual(rdSettled[3].value, [{ name: 'inside.md', type: 'file' }]);
			assert.strictEqual(rdSettled[4].status, 'rejected');
			assert.ok(String(rdSettled[4].reason).includes('[ENOENT]'));
			assert.strictEqual(rdSettled[5].status, 'rejected');
			assert.ok(String(rdSettled[5].reason).includes('[ENOTDIR]'));

			// 4. Disposing service rejects queued SSH pool waiters immediately without hanging
			const disposableSvc = new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus-pool-dispose'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode-pool-dispose'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				autoImportOnFirstLoad: false,
				sshExecutable: pooledSsh,
				maxConcurrentSshPerHost: 1,
			});
			await disposableSvc.upsertHost({ name: 'Dispose Box', alias: 'dispose-box', hostName: '10.0.0.43', os: 'linux' });
			const firstSlow = disposableSvc.remoteExecCommand('dispose-box', { command: 'sleep 0.25 && echo slow', cwd: treeRoot });
			const secondQueued = disposableSvc.remoteExecCommand('dispose-box', { command: 'echo queued', cwd: treeRoot });
			await new Promise(resolve => setTimeout(resolve, 25));
			disposableSvc.dispose();
			const secondRes = await secondQueued;
			assert.strictEqual(secondRes.exitCode, 1);
			assert.match(secondRes.error ?? '', /disposed/i);
			assert.strictEqual(disposableSvc.getHostSshPoolStats('dispose-box').queued, 0);
			await firstSlow.catch(() => undefined);
		});

		test('P0-A: injects ControlMaster auto, safe short ControlPath, and ControlPersist 1800s into effective_ssh_config on POSIX', async () => {
			if (isWindows) {
				return;
			}
			const homedir = path.join(tmpDir, 'home-cm');
			const svc = disposables.add(new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus-cm'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode-cm'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				syncUserSshDir: false,
				autoImportOnFirstLoad: false,
			}));
			await svc.upsertHost({ name: 'Mux Box', alias: 'mux-box', hostName: '10.0.0.50' });
			const effectiveCfg = await fs.readFile(await svc.getEffectiveSshConfigPath(), 'utf8');

			assert.ok(effectiveCfg.includes('ControlMaster auto'), 'effective_ssh_config must inject ControlMaster auto');
			assert.ok(effectiveCfg.includes('ControlPersist 1800s'), 'effective_ssh_config must inject ControlPersist 1800s');
			const cpMatch = /ControlPath\s+(\S+)/.exec(effectiveCfg);
			assert.ok(cpMatch, 'effective_ssh_config must inject ControlPath');
			const controlPath = cpMatch[1];
			assert.ok(controlPath.endsWith('/%C'), `ControlPath should end with /%C, got ${controlPath}`);
			// Ensure expanded path length (base + 40-char SHA1 %C + 17-char OpenSSH temp suffix) stays well under macOS 104-byte sockaddr_un limit
			const worstCaseLen = controlPath.replace('%C', 'a'.repeat(40)).length + 17;
			assert.ok(worstCaseLen < 104, `ControlPath worst-case socket length (${worstCaseLen}) must be < 104 bytes`);
		});

		test('P0-A: remoteGitStatus splits MM and AM porcelain entries into BOTH staged and unstaged items', async () => {
			if (isWindows) {
				return;
			}
			const repoDir = path.join(tmpDir, 'repo-mm');
			await fs.mkdir(repoDir, { recursive: true });
			runGitSync(repoDir, ['init']);
			runGitSync(repoDir, ['config', 'user.name', 'Test']);
			runGitSync(repoDir, ['config', 'user.email', 'test@example.com']);
			await writeText(path.join(repoDir, 'dual.txt'), 'v1\n');
			runGitSync(repoDir, ['add', '.']);
			runGitSync(repoDir, ['commit', '-m', 'init']);

			// Create MM state: modify + stage, then modify again in worktree
			await writeText(path.join(repoDir, 'dual.txt'), 'v2-staged\n');
			runGitSync(repoDir, ['add', 'dual.txt']);
			await writeText(path.join(repoDir, 'dual.txt'), 'v3-worktree\n');

			// Create AM state: new file + stage, then modify in worktree
			await writeText(path.join(repoDir, 'added-then-mod.txt'), 'new-staged\n');
			runGitSync(repoDir, ['add', 'added-then-mod.txt']);
			await writeText(path.join(repoDir, 'added-then-mod.txt'), 'new-worktree\n');

			const mockSsh = await createMockSsh(tmpDir);
			const homedir = path.join(tmpDir, 'home-mm');
			const svc = disposables.add(new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus-mm'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode-mm'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				syncUserSshDir: false,
				autoImportOnFirstLoad: false,
				sshExecutable: mockSsh,
			}));
			await svc.upsertHost({ name: 'MM Host', alias: 'mm-host', hostName: '10.0.0.51', os: 'linux' });

			const statuses = await svc.remoteGitStatus('mm-host', repoDir);
			const sorted = statuses
				.map(s => ({ relativePath: s.relativePath, status: s.status, staged: s.staged }))
				.sort((a, b) => a.relativePath.localeCompare(b.relativePath) || Number(b.staged) - Number(a.staged));

			assert.deepStrictEqual(sorted, [
				{ relativePath: 'added-then-mod.txt', status: 'A', staged: true },
				{ relativePath: 'added-then-mod.txt', status: 'M', staged: false },
				{ relativePath: 'dual.txt', status: 'M', staged: true },
				{ relativePath: 'dual.txt', status: 'M', staged: false },
			]);
		});

		test('P0-A: remoteReadFileChunk streams 64KB chunks and remoteCrossHostCopy pipes directories via dual-SSH tar', async () => {
			if (isWindows) {
				return;
			}
			const mockSsh = await createMockSsh(tmpDir);
			const homedir = path.join(tmpDir, 'home-stream');
			const svc = disposables.add(new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus-stream'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode-stream'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				syncUserSshDir: false,
				autoImportOnFirstLoad: false,
				sshExecutable: mockSsh,
			}));
			await svc.upsertHost({ name: 'Host A', alias: 'host-a', hostName: '10.0.0.61', os: 'linux' });
			await svc.upsertHost({ name: 'Host B', alias: 'host-b', hostName: '10.0.0.62', os: 'linux' });

			// 1. remoteReadFileChunk
			const bigFile = path.join(tmpDir, 'big.log');
			const payload = '0123456789abcdef'.repeat(5000); // 80,000 bytes
			await fs.writeFile(bigFile, payload, 'utf8');

			const chunk1 = await svc.remoteReadFileChunk('host-a', bigFile, 0, 65536);
			assert.strictEqual(chunk1.data.byteLength, 65536);
			assert.strictEqual(chunk1.eof, false);

			const chunk2 = await svc.remoteReadFileChunk('host-a', bigFile, 65536, 65536);
			assert.strictEqual(chunk2.data.byteLength, 80000 - 65536);
			assert.strictEqual(chunk2.eof, true);
			assert.strictEqual(VSBuffer.concat([chunk1.data, chunk2.data]).toString(), payload);

			// 2. remoteCrossHostCopy for directories via dual-SSH tar streaming pipe
			const srcDir = path.join(tmpDir, 'src-dir');
			const dstDir = path.join(tmpDir, 'dst-dir');
			await writeText(path.join(srcDir, 'nested', 'hello.txt'), 'cross-host-tar-ok');
			await svc.remoteCrossHostCopy('host-a', srcDir, 'host-b', dstDir, false);
			assert.strictEqual(await fs.readFile(path.join(dstDir, 'nested', 'hello.txt'), 'utf8'), 'cross-host-tar-ok');

			// Non-overwrite must fail with EEXIST
			await assert.rejects(
				() => svc.remoteCrossHostCopy('host-a', srcDir, 'host-b', dstDir, false),
				/\[EEXIST\]/,
			);

			// Overwrite replaces contents cleanly
			await writeText(path.join(srcDir, 'nested', 'hello.txt'), 'updated-tar-ok');
			await svc.remoteCrossHostCopy('host-a', srcDir, 'host-b', dstDir, true);
			assert.strictEqual(await fs.readFile(path.join(dstDir, 'nested', 'hello.txt'), 'utf8'), 'updated-tar-ok');
		});

		test('P1: remoteGitStage, remoteGitUnstage, remoteGitDiscard, and remoteGitCommit (via stdin -F -) work end-to-end', async () => {
			if (isWindows) {
				return;
			}
			const repoDir = path.join(tmpDir, 'repo-p1-git');
			await fs.mkdir(repoDir, { recursive: true });
			runGitSync(repoDir, ['init']);
			runGitSync(repoDir, ['config', 'user.name', 'Test']);
			runGitSync(repoDir, ['config', 'user.email', 'test@example.com']);
			await writeText(path.join(repoDir, 'file.txt'), 'v1\n');
			runGitSync(repoDir, ['add', '.']);
			runGitSync(repoDir, ['commit', '-m', 'init']);

			const mockSsh = await createMockSsh(tmpDir);
			const homedir = path.join(tmpDir, 'home-p1-git');
			const svc = disposables.add(new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus-p1-git'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode-p1-git'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				syncUserSshDir: false,
				autoImportOnFirstLoad: false,
				sshExecutable: mockSsh,
			}));
			await svc.upsertHost({ name: 'Git Box', alias: 'git-box', hostName: '10.0.0.71', os: 'linux' });

			// Modify & discard restores original content
			await writeText(path.join(repoDir, 'file.txt'), 'discard-me\n');
			await svc.remoteGitDiscard('git-box', repoDir, ['file.txt']);
			assert.strictEqual(await fs.readFile(path.join(repoDir, 'file.txt'), 'utf8'), 'v1\n');

			// Stage -> Unstage -> Stage -> Commit via stdin with quotes & newlines
			await writeText(path.join(repoDir, 'file.txt'), 'v2\n');
			await svc.remoteGitStage('git-box', repoDir, ['file.txt']);
			let st = await svc.remoteGitStatus('git-box', repoDir);
			assert.deepStrictEqual(st, [{ relativePath: 'file.txt', status: 'M', staged: true }]);

			await svc.remoteGitUnstage('git-box', repoDir, ['file.txt']);
			st = await svc.remoteGitStatus('git-box', repoDir);
			assert.deepStrictEqual(st, [{ relativePath: 'file.txt', status: 'M', staged: false }]);

			await svc.remoteGitStage('git-box', repoDir, ['file.txt']);
			const commitMsg = 'feat(p1): multiline "quoted" commit\n\nBody with $VARS & `ticks`';
			const sha = await svc.remoteGitCommit('git-box', repoDir, commitMsg);
			assert.match(sha, /^[0-9a-f]{40}$/i);
			assert.strictEqual(await svc.remoteGitShowHead('git-box', repoDir, 'file.txt'), 'v2\n');
			assert.deepStrictEqual(await svc.remoteGitStatus('git-box', repoDir), []);
		});

		test('P1: remoteBatchProbe checkPorts & ControlMaster ensureRemotePortForward / cancelRemotePortForward', async () => {
			if (isWindows) {
				return;
			}
			const controlArgsLog = path.join(tmpDir, 'control-args.log');
			const spySsh = path.join(tmpDir, 'spy-port-ssh.sh');
			await fs.writeFile(spySsh, [
				'#!/bin/sh',
				`printf '%s\\n' "$@" >> "${controlArgsLog}"`,
				'echo "---" >> "' + controlArgsLog + '"',
				'for a in "$@"; do',
				'  if [ "$a" = "forward" ] || [ "$a" = "cancel" ]; then exit 0; fi',
				'done',
				'printf "NOW\\t1700000000\\nPORT\\t3000\\nPORT\\t8080\\n"',
				'',
			].join('\n'), { encoding: 'utf8', mode: 0o755 });
			await fs.chmod(spySsh, 0o755);

			const homedir = path.join(tmpDir, 'home-port');
			const svc = disposables.add(new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus-port'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode-port'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				syncUserSshDir: false,
				autoImportOnFirstLoad: false,
				sshExecutable: spySsh,
			}));
			await svc.upsertHost({ name: 'Port Box', alias: 'port-box', hostName: '10.0.0.72', os: 'linux' });

			const probe = await svc.remoteBatchProbe('port-box', { checkPorts: true });
			assert.deepStrictEqual(probe.listeningPorts, [3000, 8080]);

			const fwd1 = await svc.ensureRemotePortForward('port-box', 8080);
			assert.strictEqual(fwd1.remotePort, 8080);
			assert.strictEqual(fwd1.reused, false);
			assert.ok(fwd1.localPort >= 1024);

			const fwd2 = await svc.ensureRemotePortForward('port-box', 8080);
			assert.strictEqual(fwd2.reused, true);
			assert.strictEqual(fwd2.localPort, fwd1.localPort);

			assert.strictEqual(await svc.cancelRemotePortForward('port-box', 8080), true);
			assert.strictEqual(await svc.cancelRemotePortForward('port-box', 8080), false);

			const logged = await fs.readFile(controlArgsLog, 'utf8');
			assert.ok(logged.includes('-O\nforward\n-L\n127.0.0.1:'), 'must invoke ControlMaster -O forward');
			assert.ok(logged.includes('-O\ncancel\n-L\n127.0.0.1:'), 'must invoke ControlMaster -O cancel');
		});

		test('P1: remoteGitWorktreeList, remoteGitWorktreeAdd (with symlink deps & .env copy), disk usage, and prune', async () => {
			if (isWindows) {
				return;
			}
			const repoDir = path.join(tmpDir, 'repo-wt');
			const wtDir = path.join(tmpDir, 'repo-wt-feat');
			await fs.mkdir(path.join(repoDir, 'node_modules', 'pkg'), { recursive: true });
			await writeText(path.join(repoDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
			await writeText(path.join(repoDir, '.env.local'), 'PORT=4000\n');
			await writeText(path.join(repoDir, 'README.md'), 'hello\n');
			runGitSync(repoDir, ['init']);
			runGitSync(repoDir, ['config', 'user.name', 'Test']);
			runGitSync(repoDir, ['config', 'user.email', 'test@example.com']);
			runGitSync(repoDir, ['add', 'README.md']);
			runGitSync(repoDir, ['commit', '-m', 'init']);

			const mockSsh = await createMockSsh(tmpDir);
			const homedir = path.join(tmpDir, 'home-wt');
			const svc = disposables.add(new AdeCloudHostNodeService({
				userDataPath: path.join(tmpDir, 'aexus-wt'),
				homedir,
				vsCodeUserDataDir: path.join(tmpDir, 'vscode-wt'),
				sshConfigPath: path.join(homedir, '.ssh', 'config'),
				syncUserSshDir: false,
				autoImportOnFirstLoad: false,
				sshExecutable: mockSsh,
			}));
			await svc.upsertHost({ name: 'WT Box', alias: 'wt-box', hostName: '10.0.0.73', os: 'linux' });

			const created = await svc.remoteGitWorktreeAdd('wt-box', repoDir, {
				worktreePath: wtDir,
				branch: 'feat/arena',
			});
			assert.strictEqual(created.branch, 'feat/arena');

			const list = await svc.remoteGitWorktreeList('wt-box', repoDir);
			assert.strictEqual(list.length, 2);
			assert.ok(list.some(w => w.branch === 'feat/arena'));

			// Verify node_modules symlinked and .env.local copied
			const nmStat = await fs.lstat(path.join(wtDir, 'node_modules'));
			assert.strictEqual(nmStat.isSymbolicLink(), true, 'node_modules should be symlinked into worktree');
			assert.strictEqual(await fs.readFile(path.join(wtDir, '.env.local'), 'utf8'), 'PORT=4000\n');

			const usageBytes = await svc.remoteGitWorktreeDiskUsage('wt-box', wtDir);
			assert.ok(usageBytes > 0, 'disk usage should report > 0 bytes');

			// Remove worktree directory and prune
			await fs.rm(wtDir, { recursive: true, force: true });
			await svc.remoteGitWorktreePrune('wt-box', repoDir);
			const listAfterPrune = await svc.remoteGitWorktreeList('wt-box', repoDir);
			assert.strictEqual(listAfterPrune.length, 1);
		});
	});
});
