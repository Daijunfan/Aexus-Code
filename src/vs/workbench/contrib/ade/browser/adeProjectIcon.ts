/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $ } from '../../../../base/browser/dom.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IAdeCloudHost, IAdeCloudHostBackendService, isCloudProjectUri, resolveAdeOsIconKind } from '../../../../platform/ade/common/adeCloudHosts.js';
import { IAction, toAction } from '../../../../base/common/actions.js';
import { getMediaMime } from '../../../../base/common/mime.js';
import { Schemas } from '../../../../base/common/network.js';
import { removeTrailingPathSeparator } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { AdeOsIconKind, renderAdeOsIcon, resolveLocalOsIconKind } from '../../../browser/adeOsIcon.js';
import { adeBi } from '../common/adeLocalization.js';

export const PROJECT_ICON_PREFIX = 'aexus.projectIcon.v1.';

export function projectIconKey(project: URI): string {
	return PROJECT_ICON_PREFIX + removeTrailingPathSeparator(project.with({ authority: project.authority.toLowerCase() })).toString();
}

export function getProjectIcon(storage: IStorageService, project: URI): string | undefined {
	return storage.get(projectIconKey(project), StorageScope.PROFILE);
}

// Keep just a small, static thumbnail in the local profile. The source can be moved or deleted.
async function thumbnail(files: IFileService, source: URI): Promise<string> {
	const type = getMediaMime(source.path);
	const invalid = adeBi('Choose a readable image file.', '请选择可读取的图片文件。');
	if (source.scheme !== Schemas.file || !type?.startsWith('image/')) { throw new Error(invalid); }
	const { value } = await files.readFile(source, { limits: { size: 32 * 1024 * 1024 } });
	const image = $<HTMLImageElement>('img');
	const url = URL.createObjectURL(new Blob([value.buffer as Uint8Array<ArrayBuffer>], { type }));
	try {
		image.src = url;
		await image.decode();
		const canvas = $<HTMLCanvasElement>('canvas');
		canvas.width = canvas.height = 64;
		const ctx = canvas.getContext('2d');
		if (!ctx) { throw new Error(invalid); }
		const scale = 64 / Math.max(image.naturalWidth, image.naturalHeight);
		const width = image.naturalWidth * scale;
		const height = image.naturalHeight * scale;
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(image, (64 - width) / 2, (64 - height) / 2, width, height);
		return canvas.toDataURL('image/png');
	} catch {
		throw new Error(invalid);
	} finally {
		URL.revokeObjectURL(url);
	}
}

export async function setProjectIcon(accessor: ServicesAccessor, project: URI, source?: URI): Promise<void> {
	const storage = accessor.get(IStorageService);
	const key = projectIconKey(project);
	if (!source) {
		storage.remove(key, StorageScope.PROFILE);
		return;
	}
	const data = await thumbnail(accessor.get(IFileService), source);
	storage.store(key, data, StorageScope.PROFILE, StorageTarget.MACHINE);
}

export function projectIconActions(instantiation: IInstantiationService, project: URI): IAction[] {
	const custom = instantiation.invokeFunction(a => getProjectIcon(a.get(IStorageService), project));
	const label = custom ? adeBi('Change Project Icon…', '更换项目图标…') : adeBi('Choose Project Icon…', '选择项目图标…');
	const actions = [toAction({
		id: 'ade.folder.chooseIcon', label,
		run: async () => {
			const dialogs = instantiation.invokeFunction(a => a.get(IFileDialogService));
			const selected = await dialogs.showOpenDialog({
				title: label, availableFileSystems: [Schemas.file],
				canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
				filters: [{ name: adeBi('Images', '图片'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'ico', 'bmp', 'avif'] }],
			});
			if (selected?.[0]) {
				try {
					await instantiation.invokeFunction(setProjectIcon, project, selected[0]);
				} catch (error) {
					instantiation.invokeFunction(a => a.get(INotificationService)).error(error);
				}
			}
		},
	})];
	if (custom) {
		actions.push(toAction({
			id: 'ade.folder.resetIcon', label: adeBi('Restore Default Icon', '恢复默认图标'),
			run: () => instantiation.invokeFunction(setProjectIcon, project),
		}));
	}
	return actions;
}

export function renderProjectIcon(container: HTMLElement, os: AdeOsIconKind, icon?: string): void {
	const fallback = () => renderAdeOsIcon(container, os, { baseClass: container.className, prefix: 'ade-os' });
	if (!icon) { fallback(); return; }
	const image = $<HTMLImageElement>('img.ade-custom-project-icon', { alt: '', draggable: false, width: 15, height: 15 });
	image.onerror = fallback;
	image.src = icon;
	container.replaceChildren(image);
}

export const PROJECT_ROW_HEIGHT = 36;

export class ProjectIcons extends Disposable {
	private cloudHostsByAlias = new Map<string, IAdeCloudHost>();
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;

	constructor(instantiation: IInstantiationService, private readonly storage: IStorageService) {
		super();
		this._register(Event.filter(storage.onDidChangeValue(StorageScope.PROFILE, undefined, this._store), e => e.key.startsWith(PROJECT_ICON_PREFIX))(() => this.changed.fire()));
		const backend = instantiation.invokeFunction(accessor => {
			try { return accessor.get(IAdeCloudHostBackendService); } catch { return undefined; } // Desktop only
		});
		if (backend) {
			const reloadHosts = () => {
				void backend.listHosts().then(hosts => {
					const map = new Map<string, IAdeCloudHost>();
					const exactKeys = new Set<string>();
					for (const h of hosts) {
						const aliasKey = h.alias?.trim().toLowerCase();
						if (aliasKey) {
							exactKeys.add(aliasKey);
							map.set(aliasKey, h);
						}
						const idKey = h.id?.trim().toLowerCase();
						if (idKey) {
							exactKeys.add(idKey);
							map.set(idKey, h);
						}
						const hostLower = h.hostName?.trim().toLowerCase();
						if (hostLower) {
							const hp = `${hostLower}:${h.port || 22}`;
							exactKeys.add(hp);
							map.set(hp, h);
						}
					}
					for (const h of hosts) {
						const hostLower = h.hostName?.trim().toLowerCase();
						if (!hostLower || exactKeys.has(hostLower)) {
							continue;
						}
						const prev = map.get(hostLower);
						const isKali = resolveAdeOsIconKind({
							os: h.os,
							distribution: h.lastTestStatus?.remoteUname,
							hint: `${h.name ?? ''} ${h.alias ?? ''} ${h.user ?? ''} ${h.notes ?? ''}`,
						}) === 'kali';
						if (!prev || isKali) {
							map.set(hostLower, h);
						}
					}
					this.cloudHostsByAlias = map;
					this.changed.fire();
				}).catch(() => undefined);
			};
			reloadHosts();
			this._register(backend.onDidChangeHosts(reloadHosts));
		}
	}

	create(project: URI): HTMLElement {
		const cloud = isCloudProjectUri(project);
		const host = cloud ? this.cloudHostsByAlias.get(project.authority.toLowerCase()) : undefined;
		const osKind = cloud ? resolveAdeOsIconKind({
			os: host?.os,
			distribution: host?.lastTestStatus?.remoteUname,
			hint: `${host?.name ?? ''} ${host?.alias ?? ''} ${project.authority} ${project.path}`,
		}) : resolveLocalOsIconKind();
		const icon = $('span.ade-folder-os-icon', { 'aria-hidden': 'true' });
		renderProjectIcon(icon, osKind, getProjectIcon(this.storage, project));
		return icon;
	}
}
