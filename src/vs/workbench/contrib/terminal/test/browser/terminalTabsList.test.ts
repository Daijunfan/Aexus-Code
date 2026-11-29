/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../base/browser/window.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { OperatingSystem } from '../../../../../base/common/platform.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import type { IAdeCloudHost } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { TerminalCapability } from '../../../../../platform/terminal/common/capabilities/capabilities.js';
import { IShellLaunchConfig, TerminalIcon, TitleEventSource } from '../../../../../platform/terminal/common/terminal.js';
import { IProjectTerminalService, IProjectTerminalTarget } from '../../browser/projectTerminalService.js';
import { ISerializedTerminalEditorInput, ITerminalEditorService, ITerminalGroup, ITerminalGroupService, ITerminalInstance } from '../../browser/terminal.js';
import { TerminalEditorInput } from '../../browser/terminalEditorInput.js';
import { TerminalInputSerializer } from '../../browser/terminalEditorSerializer.js';
import { resolveTargetOsKind } from '../../browser/terminalGridLayoutService.js';
import {
	extractSshTargetFromCommand,
	getTerminalOsTooltip,
	notifyTerminalCloudHostOsMetadataChanged,
	onDidChangeTerminalOsMetadata,
	registerTerminalCloudHostOsLookup,
	renderTerminalOsIcon,
	resolveTerminalOsIconKind,
	shouldShowTerminalOsIcon,
} from '../../browser/terminalOsIcon.js';
import { TerminalTabsAccessibilityProvider } from '../../browser/terminalTabsList.js';

interface IInstanceMockExtras {
	readonly launch?: Partial<IShellLaunchConfig>;
	readonly icon?: TerminalIcon;
	readonly processName?: string;
	readonly sequence?: string;
	readonly staticTitle?: string;
	readonly titleSource?: TitleEventSource;
	readonly os?: OperatingSystem;
	readonly remoteAuthority?: string;
	readonly hasRemoteAuthority?: boolean;
	readonly executingCommand?: string;
	readonly persistentProcessId?: number;
	readonly shouldPersist?: boolean;
	readonly cwd?: string;
}

function createInstance(instanceId: number, title: string, hostLabel?: string, extra?: Partial<IShellLaunchConfig>, more?: IInstanceMockExtras): ITerminalInstance {
	const mockCaps = {
		get: (id: TerminalCapability) => (id === TerminalCapability.CommandDetection && more?.executingCommand !== undefined)
			? { type: TerminalCapability.CommandDetection, executingCommand: more.executingCommand }
			: undefined,
	};
	return new class extends mock<ITerminalInstance>() {
		override readonly instanceId = instanceId;
		override readonly title = title;
		override readonly staticTitle = more?.staticTitle;
		override readonly titleSource = more?.titleSource ?? TitleEventSource.Process;
		override readonly icon = more?.icon ?? extra?.icon;
		override readonly color = extra?.color;
		override readonly processName = more?.processName ?? 'zsh';
		override readonly sequence = more?.sequence;
		override readonly os = more?.os;
		override readonly cwd = more?.cwd;
		override readonly persistentProcessId = more?.persistentProcessId;
		override readonly processId = 1000 + instanceId;
		override readonly shouldPersist = more?.shouldPersist ?? true;
		override readonly hasChildProcesses = false;
		override readonly shellIntegrationNonce = `nonce-${instanceId}`;
		override readonly remoteAuthority = more?.remoteAuthority;
		override readonly hasRemoteAuthority = more?.hasRemoteAuthority ?? Boolean(more?.remoteAuthority);
		override readonly capabilities = mockCaps as never;
		override readonly shellLaunchConfig: IShellLaunchConfig = { ...(hostLabel ? { hostLabel } : {}), ...extra, ...more?.launch };
	};
}

suite('TerminalTabsAccessibilityProvider', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('labels name the remote host a terminal runs on', () => {
		const local = createInstance(1, 'zsh');
		const remote = createInstance(2, 'bash', 'devbox');
		const split = [createInstance(3, 'node', 'devbox'), createInstance(4, 'zsh')];
		const provider = new TerminalTabsAccessibilityProvider(new class extends mock<ITerminalGroupService>() {
			override getGroupForInstance(instance: ITerminalInstance): ITerminalGroup {
				const terminalInstances = split.includes(instance) ? split : [instance];
				return new class extends mock<ITerminalGroup>() {
					override readonly terminalInstances = terminalInstances;
				};
			}
		});

		assert.deepStrictEqual([local, remote, ...split].map(instance => provider.getAriaLabel(instance)), [
			'Terminal 1 zsh',
			'Terminal 2 bash on devbox',
			'Terminal 3 node on devbox, split 1 of 2',
			'Terminal 4 zsh, split 2 of 2',
		]);
	});

	test('resolves and renders Aexus-Bot OS SVG icons for cloud and local terminals', () => {
		const ubuntu = createInstance(10, 'lab · ubuntu-target1', 'ubuntu-target1', { hostOs: 'linux', hostDistribution: 'Linux (ubuntu) ubuntu-target1', isRemotePty: true });
		const kali = createInstance(11, 'kali · kali-Linux1', 'kali-Linux1', { hostOs: 'linux', hostDistribution: 'kali-Linux1', isRemotePty: true });
		const win = createInstance(12, 'djf · BUPT-Windows', 'BUPT-Windows', { hostOs: 'windows', isRemotePty: true });
		const mac = createInstance(13, 'mac-mini', 'mac-mini', { hostOs: 'macos', isRemotePty: true });
		const debian = createInstance(14, 'deb · deb-node', 'deb-node', { hostOs: 'linux', hostDistribution: 'Linux (debian)', isRemotePty: true });
		const rhel = createInstance(15, 'ops · rocky-box', 'rocky-box', { hostOs: 'linux', hostDistribution: 'Linux (rocky)', isRemotePty: true });
		const generic = createInstance(16, 'dev · bupt208', 'bupt208', { hostOs: 'linux', isRemotePty: true });

		const kinds = [ubuntu, kali, win, mac, debian, rhel, generic].map(resolveTerminalOsIconKind);
		const container = mainWindow.document.createElement('span');
		const rendered = kinds.map(kind => {
			renderTerminalOsIcon(container, kind);
			const svg = container.querySelector('svg');
			return {
				os: container.dataset.os,
				hasClass: container.classList.contains(`terminal-os-${kind}`),
				hasSvg: Boolean(svg && svg.children.length > 0),
			};
		});

		assert.deepStrictEqual({ kinds, rendered }, {
			kinds: ['ubuntu', 'kali', 'windows', 'macos', 'ubuntu', 'ubuntu', 'ubuntu'],
			rendered: [
				{ os: 'ubuntu', hasClass: true, hasSvg: true },
				{ os: 'kali', hasClass: true, hasSvg: true },
				{ os: 'windows', hasClass: true, hasSvg: true },
				{ os: 'macos', hasClass: true, hasSvg: true },
				{ os: 'ubuntu', hasClass: true, hasSvg: true },
				{ os: 'ubuntu', hasClass: true, hasSvg: true },
				{ os: 'ubuntu', hasClass: true, hasSvg: true },
			],
		});
	});

	test('preserves Ubuntu, Kali, and Windows OS icons across revived attachPersistentProcess terminals, SSH CLI args, and Cloud Host hydration instead of collapsing to macOS', () => {
		let refreshCalls = 0;
		store.add(onDidChangeTerminalOsMetadata(() => {
			refreshCalls++;
		}));

		// 1. Legacy revived persistent terminals where only icon=Codicon.remote + title survived on attachPersistentProcess
		const revivedUbuntu = createInstance(20, 'Turing-Runs · bupt208', undefined, {
			attachPersistentProcess: {
				id: 1,
				pid: 4100,
				title: 'Turing-Runs · bupt208',
				titleSource: TitleEventSource.Api,
				cwd: '/Users/djf',
				icon: Codicon.remote,
				shellIntegrationNonce: 'n1',
			},
		}, { icon: Codicon.remote, os: OperatingSystem.Macintosh });

		const revivedKali = createInstance(21, 'sec · kali-Linux1', undefined, {
			attachPersistentProcess: {
				id: 2,
				pid: 4101,
				title: 'sec · kali-Linux1',
				titleSource: TitleEventSource.Api,
				cwd: '/Users/djf',
				icon: Codicon.remote,
				shellIntegrationNonce: 'n2',
			},
		}, { icon: Codicon.remote, os: OperatingSystem.Macintosh });

		// Bare alias 'bupt-rig' whose Windows OS is stored in Cloud Hosts rather than the alias string
		const revivedBareWinAlias = createInstance(22, 'work · bupt-rig', undefined, {
			attachPersistentProcess: {
				id: 3,
				pid: 4102,
				title: 'work · bupt-rig',
				titleSource: TitleEventSource.Api,
				cwd: '/Users/djf',
				icon: Codicon.remote,
				executable: '/usr/bin/ssh',
				args: ['-F', '/Users/djf/.ssh/config', '-t', '--', 'bupt-rig', 'powershell -NoLogo'],
				shellIntegrationNonce: 'n3',
			},
		}, { icon: Codicon.remote, os: OperatingSystem.Macintosh });

		// Bare alias 'sec-box-01' whose Kali uname is stored in Cloud Hosts
		const sshArgsKali = createInstance(23, 'pentest', undefined, {
			executable: 'ssh',
			args: ['-p', '2222', 'root@sec-box-01'],
		}, { os: OperatingSystem.Macintosh });

		// Interactive ssh command run inside a local terminal
		const foregroundSsh = createInstance(24, 'djf@bupt208: ~/Turing-Runs', undefined, {}, {
			processName: 'ssh',
			sequence: 'djf@bupt208: ~/Turing-Runs',
			os: OperatingSystem.Macintosh,
		});

		// VS Code Remote-SSH window connected from macOS client to Linux backend
		const remoteWindowLinux = createInstance(25, 'bash', undefined, {}, {
			os: OperatingSystem.Linux,
			remoteAuthority: 'ssh-remote+bupt208',
			hasRemoteAuthority: true,
		});

		// Pure local macOS project terminal must still show macos
		const pureLocalMac = createInstance(26, 'Aexus-Code · Local', undefined, {
			executable: '/bin/zsh',
		}, { processName: 'zsh', os: OperatingSystem.Macintosh });

		assert.strictEqual(extractSshTargetFromCommand('/usr/bin/ssh', ['-F', '/tmp/cfg', '-t', '--', 'djf@kali-Linux1', 'zsh']), 'kali-Linux1');
		assert.strictEqual(extractSshTargetFromCommand('ssh', ['-vp', '2222', 'djf@kali-Linux1']), 'kali-Linux1');
		assert.strictEqual(extractSshTargetFromCommand('ssh', ['-vp2222', 'djf@bupt208']), 'bupt208');
		assert.strictEqual(shouldShowTerminalOsIcon(revivedUbuntu), true);

		const gridIconEl = mainWindow.document.createElement('span');
		renderTerminalOsIcon(gridIconEl, 'kali', 'Kali · kali-Linux1', 'terminal-os-icon terminal-grid-pane-os-icon');
		assert.strictEqual(gridIconEl.classList.contains('terminal-os-icon'), true);
		assert.strictEqual(gridIconEl.classList.contains('terminal-grid-pane-os-icon'), true);
		assert.strictEqual(gridIconEl.classList.contains('terminal-os-kali'), true);

		// Register Cloud Host metadata (simulating ProjectTerminalService._populateHostMetaCache completion)
		store.add(registerTerminalCloudHostOsLookup(host => {
			const lower = host.toLowerCase();
			if (lower === 'bupt-rig') {
				return { alias: 'BUPT-Rig', name: 'Workstation', os: 'windows' };
			}
			if (lower === 'sec-box-01') {
				return { alias: 'sec-box-01', name: 'RedTeam', os: 'linux', distribution: 'Linux kali 6.8.11-amd64' };
			}
			if (lower === 'bupt208') {
				return { alias: 'bupt208', name: '4xA100', os: 'linux', distribution: 'Linux ubuntu 6.5.0' };
			}
			return undefined;
		}));
		notifyTerminalCloudHostOsMetadataChanged();

		assert.strictEqual(refreshCalls, 1);
		assert.strictEqual(resolveTerminalOsIconKind(revivedUbuntu), 'ubuntu');
		assert.strictEqual(resolveTerminalOsIconKind(revivedKali), 'kali');
		assert.strictEqual(resolveTerminalOsIconKind(revivedBareWinAlias), 'windows');
		assert.strictEqual(resolveTerminalOsIconKind(sshArgsKali), 'kali');
		assert.strictEqual(resolveTerminalOsIconKind(foregroundSsh), 'ubuntu');
		assert.strictEqual(resolveTerminalOsIconKind(remoteWindowLinux), 'ubuntu');
		assert.strictEqual(resolveTerminalOsIconKind(pureLocalMac), 'macos');

		// Local TitleEventSource.Api project terminal running foreground `ssh bupt-rig` (Windows OpenSSH without OSC sequence title)
		const localApiForegroundWinSsh = createInstance(27, 'Aexus-Code · Local', undefined, {
			name: 'Aexus-Code · Local',
			cwd: '/Users/djf/develop/CS/Aexus-Code',
			executable: '/bin/zsh',
		}, {
			processName: 'zsh',
			executingCommand: 'ssh -vp 22 bupt-rig',
			os: OperatingSystem.Macintosh,
		});
		assert.strictEqual(resolveTerminalOsIconKind(localApiForegroundWinSsh), 'windows');
		assert.strictEqual(getTerminalOsTooltip(localApiForegroundWinSsh, 'windows'), 'Windows · BUPT-Rig');

		// Revived local terminal whose user-renamed title happens to end with ` · bupt208` must stay macos (not remote!)
		const revivedLocalRenamed = createInstance(28, 'Notes · bupt208', undefined, {
			attachPersistentProcess: {
				id: 9,
				pid: 4999,
				title: 'Notes · bupt208',
				titleSource: TitleEventSource.Api,
				cwd: '/Users/djf/develop/CS/Aexus-Code',
				icon: Codicon.terminal,
				shellIntegrationNonce: 'n9',
			},
		}, { icon: Codicon.terminal, processName: 'zsh', os: OperatingSystem.Macintosh });
		assert.strictEqual(resolveTerminalOsIconKind(revivedLocalRenamed), 'macos');

		assert.strictEqual(getTerminalOsTooltip(revivedBareWinAlias, 'windows'), 'Windows · BUPT-Rig');
		assert.strictEqual(getTerminalOsTooltip(revivedKali, 'kali'), 'Kali · kali-Linux1');

		// Local terminal without cwd (or empty cwd) renamed `Notes · bupt208` must stay macos
		const localNoCwdRenamed = createInstance(29, 'Notes · bupt208', undefined, {
			executable: '/bin/zsh',
		}, { icon: Codicon.terminal, processName: 'zsh', os: OperatingSystem.Macintosh });
		assert.strictEqual(resolveTerminalOsIconKind(localNoCwdRenamed), 'macos');

		// Project folder named `kali-notes` connected to Ubuntu host `bupt208` must show ubuntu (not kali!)
		const kaliNamedProjectOnUbuntu = createInstance(30, 'kali-notes · bupt208', 'bupt208', {
			name: 'kali-notes · bupt208',
			hostLabel: 'bupt208',
			hostOs: 'linux',
			isRemotePty: true,
		}, { icon: Codicon.remote, os: OperatingSystem.Macintosh });
		assert.strictEqual(resolveTerminalOsIconKind(kaliNamedProjectOnUbuntu), 'ubuntu');

		// Local project terminal named `kali-notes · Local` running foreground `ssh bupt208` must show ubuntu (not kali!)
		const kaliNamedLocalRunningUbuntuSsh = createInstance(31, 'kali-notes · Local', undefined, {
			name: 'kali-notes · Local',
			cwd: '/Users/djf/kali-notes',
			executable: '/bin/zsh',
		}, {
			processName: 'ssh',
			executingCommand: 'ssh djf@bupt208',
			os: OperatingSystem.Macintosh,
		});
		assert.strictEqual(resolveTerminalOsIconKind(kaliNamedLocalRunningUbuntuSsh), 'ubuntu');
	});

	test('prevents kali-notes local/remote OSC sequences, separator-less titles, and Linux local folders from misclassifying as kali', () => {
		store.add(registerTerminalCloudHostOsLookup(host => {
			const lower = host.toLowerCase();
			if (lower === 'bupt208') {
				return {
					alias: 'bupt208',
					name: '4xA100',
					os: 'linux',
					distribution: 'Linux ubuntu 6.5.0',
					hint: 'kali-notes mirror workspace',
				};
			}
			return undefined;
		}));

		// 1a. Local `/Users/djf/kali-notes` with real local zsh prompt `sequence: 'djf@MacBook:~/kali-notes'` running foreground `ssh djf@bupt208`
		const localSequenceForegroundUbuntuSsh = createInstance(40, 'kali-notes · Local', undefined, {
			name: 'kali-notes · Local',
			cwd: '/Users/djf/kali-notes',
			executable: '/bin/zsh',
		}, {
			processName: 'ssh',
			executingCommand: 'ssh djf@bupt208',
			sequence: 'djf@MacBook:~/kali-notes',
			os: OperatingSystem.Macintosh,
		});
		assert.strictEqual(resolveTerminalOsIconKind(localSequenceForegroundUbuntuSsh), 'ubuntu');

		// 1b. Remote Ubuntu shell prompt `sequence: 'djf@bupt208: ~/kali-notes'` during foreground `ssh djf@bupt208` (with & without executingCommand)
		const remoteSequenceWithExecCmd = createInstance(41, 'djf@bupt208: ~/kali-notes', undefined, {
			cwd: '/Users/djf/kali-notes',
			executable: '/bin/zsh',
		}, {
			processName: 'ssh',
			executingCommand: 'ssh djf@bupt208',
			sequence: 'djf@bupt208: ~/kali-notes',
			os: OperatingSystem.Macintosh,
		});
		const remoteSequenceOnly = createInstance(42, 'djf@bupt208: ~/kali-notes', undefined, {
			cwd: '/Users/djf/kali-notes',
			executable: '/bin/zsh',
		}, {
			processName: 'ssh',
			sequence: 'djf@bupt208: ~/kali-notes',
			os: OperatingSystem.Macintosh,
		});
		assert.strictEqual(resolveTerminalOsIconKind(remoteSequenceWithExecCmd), 'ubuntu');
		assert.strictEqual(resolveTerminalOsIconKind(remoteSequenceOnly), 'ubuntu');

		// 2. Separator-less title `"kali-notes"` connected to Ubuntu host `bupt208`
		const separatorLessTitleOnUbuntu = createInstance(43, 'kali-notes', 'bupt208', {
			name: 'kali-notes',
			hostLabel: 'bupt208',
			hostOs: 'linux',
			isRemotePty: true,
		}, {
			staticTitle: 'kali-notes',
			titleSource: TitleEventSource.Api,
			icon: Codicon.remote,
			os: OperatingSystem.Macintosh,
		});
		const separatorLessSshArgsOnUbuntu = createInstance(44, 'kali-notes', undefined, {
			name: 'kali-notes',
			executable: '/usr/bin/ssh',
			args: ['djf@bupt208'],
		}, {
			staticTitle: 'kali-notes',
			titleSource: TitleEventSource.Api,
			os: OperatingSystem.Macintosh,
		});
		assert.strictEqual(resolveTerminalOsIconKind(separatorLessTitleOnUbuntu), 'ubuntu');
		assert.strictEqual(resolveTerminalOsIconKind(separatorLessSshArgsOnUbuntu), 'ubuntu');

		// 3. Linux local host opening `"kali-notes · Local"` or `"kali-notes"` must not be misclassified as `kali`
		const linuxLocalKaliDir = createInstance(45, 'kali-notes · Local', undefined, {
			name: 'kali-notes · Local',
			cwd: '/home/djf/kali-notes',
			executable: '/bin/bash',
		}, {
			processName: 'bash',
			sequence: 'djf@workstation:~/kali-notes',
			os: OperatingSystem.Linux,
		});
		const linuxLocalBareTitle = createInstance(46, 'kali-notes', undefined, {
			cwd: '/home/djf/kali-notes',
			executable: '/bin/bash',
		}, {
			processName: 'bash',
			os: OperatingSystem.Linux,
		});
		assert.strictEqual(resolveTerminalOsIconKind(linuxLocalKaliDir), 'ubuntu');
		assert.strictEqual(resolveTerminalOsIconKind(linuxLocalBareTitle), 'ubuntu');

		// 4. Grid layout target OS resolution ignores folder name `kali-notes` for both remote Ubuntu and local targets
		const mockProjectTerminals = new class extends mock<IProjectTerminalService>() {
			override getCachedCloudHost(host: string): IAdeCloudHost | undefined {
				if (host === 'bupt208') {
					return new class extends mock<IAdeCloudHost>() {
						override readonly id = 'h-bupt208';
						override readonly name = '4xA100';
						override readonly alias = 'bupt208';
						override readonly hostName = '10.112.208.1';
						override readonly os = 'linux' as const;
						override readonly notes = 'kali-notes experiment mirror';
						override readonly lastTestStatus = {
							ok: true,
							checkedAt: 1,
							latencyMs: 12,
							remoteUname: 'Linux ubuntu 6.5.0',
						};
					};
				}
				return undefined;
			}
		};
		const remoteKaliFolderTarget: IProjectTerminalTarget = {
			uri: URI.parse('aexus-ssh://bupt208/home/djf/kali-notes'),
			name: 'kali-notes',
			host: 'bupt208',
			isCloudHost: true,
			os: 'linux',
		};
		const localKaliFolderTarget: IProjectTerminalTarget = {
			uri: URI.file('/Users/djf/kali-notes'),
			name: 'kali-notes',
			host: 'Local',
			isCloudHost: false,
		};
		assert.strictEqual(resolveTargetOsKind(remoteKaliFolderTarget, mockProjectTerminals), 'ubuntu');
		assert.notStrictEqual(resolveTargetOsKind(localKaliFolderTarget, mockProjectTerminals), 'kali');
	});

	test('TerminalInputSerializer preserves staticTitle as TitleEventSource.Api even when titleSource is Config', () => {
		const serializer = new TerminalInputSerializer(new class extends mock<ITerminalEditorService>() { });

		const staticWithConfigSource = createInstance(50, 'Pinned Ubuntu Tunnel', 'bupt208', {
			hostLabel: 'bupt208',
			hostOs: 'linux',
			isRemotePty: true,
		}, {
			persistentProcessId: 501,
			shouldPersist: true,
			staticTitle: 'Pinned Ubuntu Tunnel',
			titleSource: TitleEventSource.Config,
			cwd: '/Users/djf/kali-notes',
			icon: Codicon.flame,
		});
		const editorInput1 = new class extends mock<TerminalEditorInput>() {
			override get terminalInstance() { return staticWithConfigSource; }
		};
		const raw1 = serializer.serialize(editorInput1);
		assert.ok(raw1);
		const parsed1 = JSON.parse(raw1) as ISerializedTerminalEditorInput;
		assert.strictEqual(parsed1.title, 'Pinned Ubuntu Tunnel');
		assert.strictEqual(parsed1.titleSource, TitleEventSource.Api);

		const sequenceInstance = createInstance(51, 'djf@bupt208: ~', undefined, {}, {
			persistentProcessId: 502,
			shouldPersist: true,
			titleSource: TitleEventSource.Sequence,
			cwd: '/Users/djf',
		});
		const editorInput2 = new class extends mock<TerminalEditorInput>() {
			override get terminalInstance() { return sequenceInstance; }
		};
		const raw2 = serializer.serialize(editorInput2);
		assert.ok(raw2);
		const parsed2 = JSON.parse(raw2) as ISerializedTerminalEditorInput;
		assert.strictEqual(parsed2.title, 'djf@bupt208: ~');
		assert.strictEqual(parsed2.titleSource, TitleEventSource.Sequence);
	});
});
