/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { decodeBase64 } from '../../../../../base/common/buffer.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { isWindows } from '../../../../../base/common/platform.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAdeCloudHost, IAdeCloudHostBackendService, resolveAdeOsIconKind } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { IWorkspaceContextService, WorkspaceFolder } from '../../../../../platform/workspace/common/workspace.js';
import { Workspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { IPathService } from '../../../../services/path/common/pathService.js';
import { IWorkbenchModeService, WorkbenchMode } from '../../../../services/workbenchMode/common/workbenchMode.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { AdeProjectsService } from '../../../ade/browser/adeProjectsService.js';
import { IAdeEditorService, IAdeProjectsService } from '../../../ade/common/ade.js';
import { IProjectNavigationService, ProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import { ProjectTerminalService } from '../../browser/projectTerminalService.js';

function createCloudHostFixture(overrides: Partial<IAdeCloudHost> & Pick<IAdeCloudHost, 'id' | 'name' | 'alias' | 'hostName'>): IAdeCloudHost {
	return {
		port: 22,
		os: 'linux',
		recentDirectories: [],
		source: 'user',
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

suite('Project terminal targets', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function setup(customHosts: readonly IAdeCloudHost[] = []) {
		const services = workbenchInstantiationService(undefined, store);
		// The production mode is fixed to IDE. Exercise both terminal resolvers here.
		let mode: WorkbenchMode = 'ide';
		services.stub(IWorkbenchModeService, { get mode() { return mode; }, setMode: value => { mode = value; }, onDidChangeMode: Event.None });
		const workspace = new Workspace('terminals', ['Alpha', 'Beta'].map((name, index) => new WorkspaceFolder({ uri: URI.file(`/projects/${name}`), name, index })));
		services.stub(IWorkspaceContextService, { getWorkspace: () => workspace, onDidChangeWorkspaceFolders: Event.None });
		const hostsChanged = store.add(new Emitter<void>());
		if (customHosts.length > 0) {
			services.stub(IAdeCloudHostBackendService, {
				onDidChangeHosts: hostsChanged.event,
				listHosts: async () => customHosts,
				getEffectiveSshConfigPath: async () => '/tmp/aexus-effective-ssh.conf',
			} as Partial<IAdeCloudHostBackendService> as IAdeCloudHostBackendService);
		}
		const ide = store.add(services.createInstance(ProjectNavigationService));
		services.stub(IProjectNavigationService, ide);
		const ade = store.add(services.createInstance(AdeProjectsService));
		services.stub(IAdeProjectsService, ade);
		return {
			services,
			ide,
			ade,
			hostsChanged,
			modes: services.get(IWorkbenchModeService),
			terminals: store.add(services.createInstance(ProjectTerminalService)),
		};
	}

	test('keeps IDE and ADE project selection independent without retargeting existing launches', () => {
		const { terminals, ide, ade, modes } = setup();
		ide.selectProject(URI.file('/projects/Alpha'));
		const initial = terminals.getLaunchConfig(terminals.currentProject!);
		ide.selectProject(URI.file('/projects/Beta/src/file.ts'));
		assert.strictEqual(terminals.currentProject?.uri.path, '/projects/Beta');
		ide.selectProject(URI.file('/projects/Alpha'));
		ade.selectProject(URI.file('/projects/Beta/src/file.ts'));
		modes.setMode('ade');
		const selectedAde = terminals.currentProject!;
		modes.setMode('ide');
		assert.deepStrictEqual({
			initial: URI.isUri(initial.cwd) ? initial.cwd.path : initial.cwd,
			ade: selectedAde.name,
			ide: terminals.currentProject?.name,
			adeProjects: terminals.projects.map(project => project.name),
			initialTitle: initial.name,
		}, {
			initial: '/projects/Alpha',
			ade: 'Beta',
			ide: 'Alpha',
			adeProjects: ['Alpha', 'Beta'],
			initialTitle: 'Alpha · Local',
		});
	});

	test('each mode returns home without leaving the other focused project', () => {
		const { terminals, ide, ade, modes } = setup();
		ide.enterProject(URI.file('/projects/Alpha'));
		ade.focusProject(URI.file('/projects/Beta'));
		modes.setMode('ade');
		assert.strictEqual(terminals.currentProject?.name, 'Beta');
		modes.setMode('ide');
		assert.strictEqual(terminals.currentProject?.name, 'Alpha');
		ide.goHome();
		assert.strictEqual(ade.focusedProject?.name, 'Beta');
		ide.goForward();
		ade.focusProject();
		assert.strictEqual(ide.focusedProject?.name, 'Alpha');
		assert.strictEqual(ade.focusedProject, undefined);
	});

	test('persists distinct SSH host and project pairs without storing authentication', () => {
		const { terminals, services } = setup();
		terminals.addSSHProject('cloud-a', '/srv/app', 'API');
		terminals.addSSHProject('cloud-b', '/srv/app', 'Worker');
		terminals.addSSHProject('cloud-a', '/srv/app', 'Backend');
		const restored = store.add(services.createInstance(ProjectTerminalService));
		const launch = restored.getLaunchConfig(restored.sshProjects[1]);
		assert.deepStrictEqual({ targets: restored.sshProjects.map(target => ({ name: target.name, host: target.host, path: target.uri.path })), executable: launch.executable, host: launch.hostLabel, title: launch.name, localTransport: URI.isUri(launch.cwd) && launch.cwd.scheme === 'file', remotePty: launch.isRemotePty }, {
			targets: [{ name: 'Worker', host: 'cloud-b', path: '/srv/app' }, { name: 'Backend', host: 'cloud-a', path: '/srv/app' }], executable: 'ssh', host: 'cloud-a', title: 'Backend · cloud-a', localTransport: true, remotePty: true,
		});
	});

	test('honors the existing custom SSH config path', () => {
		const { terminals, services } = setup();
		const configuration = services.get(IConfigurationService) as TestConfigurationService;
		configuration.setUserConfiguration('remote.SSH.configFile', '~/.ssh/clouds');
		const target = terminals.addSSHProject('cloud', '/srv/project');
		const config = terminals.getLaunchConfig(target);
		const home = services.get(IPathService).userHome({ preferLocal: true });
		assert.deepStrictEqual({ prefix: Array.isArray(config.args) ? config.args.slice(0, 2) : config.args, host: config.hostLabel, waitOnFailure: config.waitOnExit }, {
			prefix: ['-F', URI.joinPath(home, '.ssh/clouds').fsPath], host: 'cloud', waitOnFailure: true,
		});
	});

	test('encodes Windows SSH project paths via UTF-16LE -EncodedCommand without shell expansion hazards', () => {
		const { terminals } = setup();
		const target = terminals.addSSHProject('win-host', '/C:/Users/dev/$FOO %TEMP%/app\'s');
		const config = terminals.getLaunchConfig(target);
		const args = Array.isArray(config.args) ? config.args : [];
		const remoteCmd = args.at(-1) ?? '';
		assert.ok(remoteCmd.startsWith('powershell -NoLogo -NoExit -EncodedCommand '), `Unexpected remote command: ${remoteCmd}`);
		const b64 = remoteCmd.slice('powershell -NoLogo -NoExit -EncodedCommand '.length);
		const decodedBytes = decodeBase64(b64).buffer;
		let decodedScript = '';
		for (let i = 0; i < decodedBytes.byteLength; i += 2) {
			decodedScript += String.fromCharCode(decodedBytes[i] | (decodedBytes[i + 1] << 8));
		}
		assert.strictEqual(decodedScript, `Set-Location -LiteralPath 'C:\\Users\\dev\\$FOO %TEMP%\\app''s'`);
	});

	test('normalizes raw IP and host IDs to canonical Kali alias with effective ssh_config and kali distribution tag', async () => {
		const kaliHost = createCloudHostFixture({
			id: 'host_kali_01',
			name: 'Kali RedTeam Box',
			alias: 'kali-Linux1',
			hostName: '10.20.30.40',
			port: 2222,
			user: 'kali',
			os: 'linux',
			defaultDirectory: '/home/kali/redteam',
		});
		const genericSameIp = createCloudHostFixture({
			id: 'host_generic_02',
			name: 'Fallback Jump',
			alias: '10.20.30.40',
			hostName: '10.20.30.40',
			port: 22,
			user: 'ubuntu',
			os: 'linux',
			source: 'ssh-config',
		});
		const { terminals } = setup([kaliHost, genericSameIp]);

		const fromRawIp = await terminals.resolveLaunchConfigForUri(URI.parse('aexus-ssh://10.20.30.40/home/kali/redteam'));
		const fromHostId = await terminals.resolveLaunchConfigForUri(URI.parse('aexus-ssh://host_kali_01/~'));

		assert.strictEqual(fromRawIp.hostLabel, 'kali-Linux1');
		assert.strictEqual(resolveAdeOsIconKind({ os: fromRawIp.hostOs, distribution: fromRawIp.hostDistribution }), 'kali');
		const expectedMuxArgs = isWindows ? [] : [
			'-o', 'ControlPath=/tmp/aexus-tty-%r@%h:%p',
			'-o', 'ControlMaster=auto',
			'-o', 'ControlPersist=300s',
			'-o', 'ServerAliveInterval=15',
			'-o', 'ServerAliveCountMax=3',
			'-o', 'ClearAllForwardings=yes',
		];
		assert.strictEqual(fromRawIp.ignoreShellIntegration, true);
		assert.deepStrictEqual(fromRawIp.args, [
			'-F',
			'/tmp/aexus-effective-ssh.conf',
			...expectedMuxArgs,
			'-t',
			'--',
			'kali-Linux1',
			`cd -- '/home/kali/redteam' && exec "\${SHELL:-/bin/sh}" -l`,
		]);

		assert.strictEqual(fromHostId.hostLabel, 'kali-Linux1');
		assert.strictEqual(fromHostId.ignoreShellIntegration, true);
		assert.deepStrictEqual(fromHostId.args, [
			'-F',
			'/tmp/aexus-effective-ssh.conf',
			...expectedMuxArgs,
			'-t',
			'--',
			'kali-Linux1',
			`cd && exec "\${SHELL:-/bin/sh}" -l`,
		]);
	});

	test('opens terminals in the active ADE folder and preserves the configured SSH alias', async () => {
		const host = createCloudHostFixture({ id: 'host-build', name: 'Build host', alias: 'Build-Linux', hostName: '192.0.2.10', user: 'build', os: 'linux' });
		const { services, ade, modes } = setup([host]);
		modes.setMode('ade');
		let activeFolder: URI | undefined;
		services.stub(IAdeEditorService, { getActiveFolderUri: () => activeFolder });
		const terminals = store.add(services.createInstance(ProjectTerminalService));
		await terminals.listCloudHostTargets();

		ade.selectProject(URI.file('/projects/Beta'));
		assert.strictEqual(terminals.currentProject?.uri.path, '/projects/Beta');

		activeFolder = URI.parse('aexus-ssh://build-linux/home/build/cloud-repo');
		assert.strictEqual(terminals.currentProject?.uri.toString(), activeFolder.toString());
		assert.strictEqual(terminals.currentProject?.host, 'Build-Linux');
		const launch = terminals.getLaunchConfig(terminals.currentProject!);
		assert.strictEqual(launch.executable, 'ssh');
		assert.strictEqual(launch.hostLabel, 'Build-Linux');

		activeFolder = undefined;
		assert.strictEqual(terminals.currentProject?.uri.path, '/projects/Beta');
	});
});
