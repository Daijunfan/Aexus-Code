/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import { Event } from '../../../base/common/event.js';
import { IChannel, IServerChannel } from '../../../base/parts/ipc/common/ipc.js';
import {
	IAdeCloudHost,
	IAdeCloudHostBackendService,
	IAdeCloudHostConnectionCheck,
	IAdeCloudHostImportResult,
	IAdeCloudHostUpsertInput,
	IAdeRemoteBatchProbeResult,
	IAdeRemoteBatchProbeSpec,
	IAdeRemoteDirEntry,
	IAdeRemoteFileChunk,
	IAdeRemoteFileStat,
	IAdeRemoteGitWorktree,
	IAdeRemoteGitWorktreeAddOptions,
	IAdeRemotePortForwardResult,
	IAdeRemoteScmStatusEntry,
} from './adeCloudHosts.js';

export class AdeCloudHostBackendChannel implements IServerChannel<string> {
	constructor(private readonly service: IAdeCloudHostBackendService) { }

	listen<T>(_ctx: string, event: string): Event<T> {
		if (event === 'onDidChangeHosts') {
			return this.service.onDidChangeHosts as unknown as Event<T>;
		}
		return Event.None;
	}

	async call<T>(_ctx: string, command: string, arg?: unknown): Promise<T> {
		const args = Array.isArray(arg) ? arg : [];
		switch (command) {
			case 'listHosts':
				return await this.service.listHosts() as unknown as T;
			case 'getHost':
				return await this.service.getHost(args[0] as string) as unknown as T;
			case 'upsertHost':
				return await this.service.upsertHost(args[0] as IAdeCloudHostUpsertInput) as unknown as T;
			case 'deleteHost':
				return await this.service.deleteHost(args[0] as string) as unknown as T;
			case 'reorderHosts':
				if (!this.service.reorderHosts) {
					return await this.service.listHosts() as unknown as T;
				}
				return await this.service.reorderHosts(Array.isArray(args[0]) ? args[0] as readonly string[] : []) as unknown as T;
			case 'recordRecentDirectory':
				return await this.service.recordRecentDirectory(args[0] as string, args[1] as string) as unknown as T;
			case 'importFromVsCodeAndSshConfig':
				return await this.service.importFromVsCodeAndSshConfig() as unknown as T;
			case 'testConnection':
				return await this.service.testConnection(args[0] as string) as unknown as T;
			case 'getEffectiveSshConfigPath':
				return await this.service.getEffectiveSshConfigPath() as unknown as T;
			case 'remoteStat':
				return await this.service.remoteStat(args[0] as string, args[1] as string) as unknown as T;
			case 'remoteReadDir':
				return await this.service.remoteReadDir(args[0] as string, args[1] as string) as unknown as T;
			case 'remoteReadFile':
				return await this.service.remoteReadFile(args[0] as string, args[1] as string) as unknown as T;
			case 'remoteWriteFile': {
				const rawBuf = args[2];
				const buf = rawBuf instanceof VSBuffer
					? rawBuf
					: (rawBuf instanceof Uint8Array
						? VSBuffer.wrap(rawBuf)
						: VSBuffer.fromString(typeof rawBuf === 'string' ? rawBuf : ''));
				await this.service.remoteWriteFile(
					args[0] as string,
					args[1] as string,
					buf,
					(args[3] as { create: boolean; overwrite: boolean }) ?? { create: true, overwrite: true },
				);
				return undefined as unknown as T;
			}
			case 'remoteMkdir':
				await this.service.remoteMkdir(args[0] as string, args[1] as string);
				return undefined as unknown as T;
			case 'remoteDelete':
				await this.service.remoteDelete(args[0] as string, args[1] as string, Boolean(args[2]));
				return undefined as unknown as T;
			case 'remoteRename':
				await this.service.remoteRename(args[0] as string, args[1] as string, args[2] as string, Boolean(args[3]));
				return undefined as unknown as T;
			case 'remoteCopy':
				await this.service.remoteCopy(args[0] as string, args[1] as string, args[2] as string, Boolean(args[3]));
				return undefined as unknown as T;
			case 'remoteCrossHostCopy':
				if (!this.service.remoteCrossHostCopy) {
					throw new Error('remoteCrossHostCopy is not supported by this backend');
				}
				await this.service.remoteCrossHostCopy(args[0] as string, args[1] as string, args[2] as string, args[3] as string, Boolean(args[4]));
				return undefined as unknown as T;
			case 'remoteReadFileChunk': {
				if (!this.service.remoteReadFileChunk) {
					throw new Error('remoteReadFileChunk is not supported by this backend');
				}
				const chunk = await this.service.remoteReadFileChunk(args[0] as string, args[1] as string, Number(args[2]) || 0, Number(args[3]) || 65536);
				// VS Code IPC only preserves binary VSBuffer at top level (nested VSBuffer inside plain objects gets JSON.stringify'd).
				// Pack [eofByte, ...dataBytes] into a single top-level VSBuffer.
				const header = VSBuffer.alloc(1);
				header.writeUInt8(chunk.eof ? 1 : 0, 0);
				const payload = chunk.data instanceof VSBuffer
					? chunk.data
					: VSBuffer.wrap(chunk.data);
				return VSBuffer.concat([header, payload]) as unknown as T;
			}
			case 'remoteBatchProbe':
				if (!this.service.remoteBatchProbe) {
					throw new Error('remoteBatchProbe is not supported by this backend');
				}
				return await this.service.remoteBatchProbe(args[0] as string, (args[1] as IAdeRemoteBatchProbeSpec) ?? {}) as unknown as T;
			case 'remoteGitStatus':
				return await this.service.remoteGitStatus(args[0] as string, args[1] as string) as unknown as T;
			case 'remoteGitShowHead':
				return await this.service.remoteGitShowHead(args[0] as string, args[1] as string, args[2] as string) as unknown as T;
			case 'remoteGitStage':
				if (!this.service.remoteGitStage) { throw new Error('remoteGitStage is not supported by this backend'); }
				await this.service.remoteGitStage(args[0] as string, args[1] as string, (args[2] as readonly string[]) ?? []);
				return undefined as unknown as T;
			case 'remoteGitUnstage':
				if (!this.service.remoteGitUnstage) { throw new Error('remoteGitUnstage is not supported by this backend'); }
				await this.service.remoteGitUnstage(args[0] as string, args[1] as string, (args[2] as readonly string[]) ?? []);
				return undefined as unknown as T;
			case 'remoteGitDiscard':
				if (!this.service.remoteGitDiscard) { throw new Error('remoteGitDiscard is not supported by this backend'); }
				await this.service.remoteGitDiscard(args[0] as string, args[1] as string, (args[2] as readonly string[]) ?? []);
				return undefined as unknown as T;
			case 'remoteGitCommit':
				if (!this.service.remoteGitCommit) { throw new Error('remoteGitCommit is not supported by this backend'); }
				return await this.service.remoteGitCommit(args[0] as string, args[1] as string, args[2] as string) as unknown as T;
			case 'remoteGitClone':
				if (!this.service.remoteGitClone) { throw new Error('remoteGitClone is not supported by this backend'); }
				return await this.service.remoteGitClone(args[0] as string, args[1] as string, args[2] as string) as unknown as T;
			case 'ensureRemotePortForward':
				if (!this.service.ensureRemotePortForward) { throw new Error('ensureRemotePortForward is not supported by this backend'); }
				return await this.service.ensureRemotePortForward(args[0] as string, Number(args[1]), args[2] !== undefined ? Number(args[2]) : undefined) as unknown as T;
			case 'cancelRemotePortForward':
				if (!this.service.cancelRemotePortForward) { throw new Error('cancelRemotePortForward is not supported by this backend'); }
				return await this.service.cancelRemotePortForward(args[0] as string, Number(args[1])) as unknown as T;
			case 'listRemotePortForwards':
				if (!this.service.listRemotePortForwards) { return [] as unknown as T; }
				return await this.service.listRemotePortForwards(args[0] as string | undefined) as unknown as T;
			case 'remoteGitWorktreeList':
				if (!this.service.remoteGitWorktreeList) { throw new Error('remoteGitWorktreeList is not supported by this backend'); }
				return await this.service.remoteGitWorktreeList(args[0] as string, args[1] as string) as unknown as T;
			case 'remoteGitWorktreeAdd':
				if (!this.service.remoteGitWorktreeAdd) { throw new Error('remoteGitWorktreeAdd is not supported by this backend'); }
				return await this.service.remoteGitWorktreeAdd(args[0] as string, args[1] as string, args[2] as IAdeRemoteGitWorktreeAddOptions) as unknown as T;
			case 'remoteGitWorktreeRemove':
				if (!this.service.remoteGitWorktreeRemove) { throw new Error('remoteGitWorktreeRemove is not supported by this backend'); }
				await this.service.remoteGitWorktreeRemove(args[0] as string, args[1] as string, args[2] as string, Boolean(args[3]));
				return undefined as unknown as T;
			case 'remoteGitWorktreePrune':
				if (!this.service.remoteGitWorktreePrune) { throw new Error('remoteGitWorktreePrune is not supported by this backend'); }
				await this.service.remoteGitWorktreePrune(args[0] as string, args[1] as string);
				return undefined as unknown as T;
			case 'remoteGitWorktreeDiskUsage':
				if (!this.service.remoteGitWorktreeDiskUsage) { throw new Error('remoteGitWorktreeDiskUsage is not supported by this backend'); }
				return await this.service.remoteGitWorktreeDiskUsage(args[0] as string, args[1] as string) as unknown as T;
			default:
				throw new Error(`Unsupported AdeCloudHostBackendChannel command: ${command}`);
		}
	}
}

export class AdeCloudHostBackendChannelClient implements IAdeCloudHostBackendService {
	declare readonly _serviceBrand: undefined;
	readonly onDidChangeHosts: Event<void>;

	constructor(private readonly channel: IChannel) {
		this.onDidChangeHosts = this.channel.listen<void>('onDidChangeHosts');
	}

	listHosts(): Promise<readonly IAdeCloudHost[]> {
		return this.channel.call('listHosts', []);
	}

	getHost(idOrAlias: string): Promise<IAdeCloudHost | undefined> {
		return this.channel.call('getHost', [idOrAlias]);
	}

	upsertHost(input: IAdeCloudHostUpsertInput): Promise<IAdeCloudHost> {
		return this.channel.call('upsertHost', [input]);
	}

	deleteHost(idOrAlias: string): Promise<boolean> {
		return this.channel.call('deleteHost', [idOrAlias]);
	}

	reorderHosts(orderedIdsOrAliases: readonly string[]): Promise<readonly IAdeCloudHost[]> {
		return this.channel.call('reorderHosts', [orderedIdsOrAliases]);
	}

	recordRecentDirectory(idOrAlias: string, remotePath: string): Promise<IAdeCloudHost | undefined> {
		return this.channel.call('recordRecentDirectory', [idOrAlias, remotePath]);
	}

	importFromVsCodeAndSshConfig(): Promise<IAdeCloudHostImportResult> {
		return this.channel.call('importFromVsCodeAndSshConfig', []);
	}

	testConnection(idOrAlias: string): Promise<IAdeCloudHostConnectionCheck> {
		return this.channel.call('testConnection', [idOrAlias]);
	}

	getEffectiveSshConfigPath(): Promise<string> {
		return this.channel.call('getEffectiveSshConfigPath', []);
	}

	remoteStat(authority: string, remotePath: string): Promise<IAdeRemoteFileStat> {
		return this.channel.call('remoteStat', [authority, remotePath]);
	}

	remoteReadDir(authority: string, remotePath: string): Promise<readonly IAdeRemoteDirEntry[]> {
		return this.channel.call('remoteReadDir', [authority, remotePath]);
	}

	async remoteReadFile(authority: string, remotePath: string): Promise<VSBuffer> {
		const res = await this.channel.call<VSBuffer | Uint8Array>('remoteReadFile', [authority, remotePath]);
		if (res instanceof VSBuffer) {
			return res;
		}
		return VSBuffer.wrap(res);
	}

	remoteWriteFile(authority: string, remotePath: string, content: VSBuffer, options: { readonly create: boolean; readonly overwrite: boolean }): Promise<void> {
		return this.channel.call('remoteWriteFile', [authority, remotePath, content, options]);
	}

	remoteMkdir(authority: string, remotePath: string): Promise<void> {
		return this.channel.call('remoteMkdir', [authority, remotePath]);
	}

	remoteDelete(authority: string, remotePath: string, recursive: boolean): Promise<void> {
		return this.channel.call('remoteDelete', [authority, remotePath, recursive]);
	}

	remoteRename(authority: string, fromPath: string, toPath: string, overwrite: boolean): Promise<void> {
		return this.channel.call('remoteRename', [authority, fromPath, toPath, overwrite]);
	}

	remoteCopy(authority: string, fromPath: string, toPath: string, overwrite: boolean): Promise<void> {
		return this.channel.call('remoteCopy', [authority, fromPath, toPath, overwrite]);
	}

	remoteCrossHostCopy(fromAuthority: string, fromPath: string, toAuthority: string, toPath: string, overwrite: boolean): Promise<void> {
		return this.channel.call('remoteCrossHostCopy', [fromAuthority, fromPath, toAuthority, toPath, overwrite]);
	}

	async remoteReadFileChunk(authority: string, remotePath: string, offset: number, length: number): Promise<IAdeRemoteFileChunk> {
		const res = await this.channel.call<VSBuffer | Uint8Array>('remoteReadFileChunk', [authority, remotePath, offset, length]);
		const packed = res instanceof VSBuffer
			? res
			: (res instanceof Uint8Array ? VSBuffer.wrap(res) : VSBuffer.alloc(0));
		if (packed.byteLength === 0) {
			return { data: VSBuffer.alloc(0), eof: true };
		}
		const eof = packed.readUInt8(0) === 1;
		const data = packed.slice(1);
		return { data, eof };
	}

	remoteBatchProbe(authority: string, spec: IAdeRemoteBatchProbeSpec): Promise<IAdeRemoteBatchProbeResult> {
		return this.channel.call('remoteBatchProbe', [authority, spec]);
	}

	remoteGitStatus(authority: string, projectPath: string): Promise<readonly IAdeRemoteScmStatusEntry[]> {
		return this.channel.call('remoteGitStatus', [authority, projectPath]);
	}

	remoteGitShowHead(authority: string, projectPath: string, relativePath: string): Promise<string> {
		return this.channel.call('remoteGitShowHead', [authority, projectPath, relativePath]);
	}

	remoteGitStage(authority: string, projectPath: string, relativePaths: readonly string[]): Promise<void> {
		return this.channel.call('remoteGitStage', [authority, projectPath, relativePaths]);
	}

	remoteGitUnstage(authority: string, projectPath: string, relativePaths: readonly string[]): Promise<void> {
		return this.channel.call('remoteGitUnstage', [authority, projectPath, relativePaths]);
	}

	remoteGitDiscard(authority: string, projectPath: string, relativePaths: readonly string[]): Promise<void> {
		return this.channel.call('remoteGitDiscard', [authority, projectPath, relativePaths]);
	}

	remoteGitCommit(authority: string, projectPath: string, message: string): Promise<string> {
		return this.channel.call('remoteGitCommit', [authority, projectPath, message]);
	}

	remoteGitClone(authority: string, repoUrl: string, targetDir: string): Promise<string> {
		return this.channel.call('remoteGitClone', [authority, repoUrl, targetDir]);
	}

	ensureRemotePortForward(authority: string, remotePort: number, preferredLocalPort?: number): Promise<IAdeRemotePortForwardResult> {
		return this.channel.call('ensureRemotePortForward', [authority, remotePort, preferredLocalPort]);
	}

	cancelRemotePortForward(authority: string, remotePort: number): Promise<boolean> {
		return this.channel.call('cancelRemotePortForward', [authority, remotePort]);
	}

	listRemotePortForwards(authority?: string): Promise<readonly IAdeRemotePortForwardResult[]> {
		return this.channel.call('listRemotePortForwards', [authority]);
	}

	remoteGitWorktreeList(authority: string, projectPath: string): Promise<readonly IAdeRemoteGitWorktree[]> {
		return this.channel.call('remoteGitWorktreeList', [authority, projectPath]);
	}

	remoteGitWorktreeAdd(authority: string, projectPath: string, options: IAdeRemoteGitWorktreeAddOptions): Promise<IAdeRemoteGitWorktree> {
		return this.channel.call('remoteGitWorktreeAdd', [authority, projectPath, options]);
	}

	remoteGitWorktreeRemove(authority: string, projectPath: string, worktreePath: string, force?: boolean): Promise<void> {
		return this.channel.call('remoteGitWorktreeRemove', [authority, projectPath, worktreePath, Boolean(force)]);
	}

	remoteGitWorktreePrune(authority: string, projectPath: string): Promise<void> {
		return this.channel.call('remoteGitWorktreePrune', [authority, projectPath]);
	}

	remoteGitWorktreeDiskUsage(authority: string, worktreePath: string): Promise<number> {
		return this.channel.call('remoteGitWorktreeDiskUsage', [authority, worktreePath]);
	}
}
