/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { AdeOsIconKind, buildCloudProjectUri, resolveAdeOsIconKind } from '../../../../platform/ade/common/adeCloudHosts.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IShellLaunchConfig, TerminalLocation, TerminalSettingId } from '../../../../platform/terminal/common/terminal.js';
import { resolveLocalOsIconKind } from '../../../browser/adeOsIcon.js';
import { IProjectTerminalService, IProjectTerminalTarget, SSH_PROJECT_SCHEME } from './projectTerminalService.js';
import { ITerminalGroup, ITerminalGroupService, ITerminalInstance, ITerminalService } from './terminal.js';
import { isAuthoritativeNonKaliDistribution, resolveTerminalOsIconKind } from './terminalOsIcon.js';

export const MAX_GRID_ROWS = 20;
export const MAX_GRID_COLS = 20;
/** Defensive anti-OOM upper sanity guard only; allows arbitrary grids (2×2, 3×3, 4×4, 5×5, 6×6, 8×4, etc.). */
export const MAX_GRID_CELLS = 100;

export const TERMINAL_GRID_LAYOUTS_STORAGE_KEY = 'aexus.terminal.gridLayouts';
export const EXISTING_TERMINAL_TARGET_PREFIX = 'existing:';

export function buildExistingTerminalTargetUri(instanceId: number): string {
	return `${EXISTING_TERMINAL_TARGET_PREFIX}${instanceId}`;
}

export function parseExistingTerminalInstanceId(targetUri: string | undefined): number | undefined {
	if (!targetUri || !targetUri.startsWith(EXISTING_TERMINAL_TARGET_PREFIX)) {
		return undefined;
	}
	const parsed = Number.parseInt(targetUri.slice(EXISTING_TERMINAL_TARGET_PREFIX.length), 10);
	return Number.isFinite(parsed) ? parsed : undefined;
}

export interface ITerminalGridCellConfig {
	/** Target URI (`existing:<instanceId>`, `file://...`, `aexus-ssh://<alias>/<path>`), `'active'`, or undefined for active project. */
	readonly targetUri?: string;
	/** Optional live terminal instance ID shortcut (equivalent to `targetUri: 'existing:<instanceId>'`). */
	readonly instanceId?: number;
	/** Optional display label override for this cell. */
	readonly label?: string;
	/** Optional working directory override. */
	readonly cwd?: string;
}

export interface ITerminalGridLayoutPreset {
	readonly id: string;
	readonly name: string;
	readonly rows: number;
	readonly cols: number;
	readonly cells: readonly ITerminalGridCellConfig[];
	readonly broadcastInput?: boolean;
	readonly source?: 'storage' | 'settings';
}

export interface ITerminalGridTargetOption {
	readonly id: string;
	readonly uri?: URI;
	readonly instanceId?: number;
	readonly label: string;
	readonly host: string;
	readonly detail?: string;
	readonly badge?: string;
	readonly latencyMs?: number;
	readonly osKind: AdeOsIconKind;
	readonly category: 'existing' | 'active' | 'cloud' | 'project' | 'ssh';
}

export interface IApplyTerminalGridOptions {
	readonly rows: number;
	readonly cols: number;
	readonly cells?: readonly ITerminalGridCellConfig[];
	readonly exactPaneCount?: number;
	readonly broadcastInput?: boolean;
	readonly openInNewGroup?: boolean;
}

export const ITerminalGridLayoutService = createDecorator<ITerminalGridLayoutService>('terminalGridLayoutService');

export interface ITerminalGridLayoutService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeLayouts: Event<void>;

	getSavedLayouts(): readonly ITerminalGridLayoutPreset[];
	saveLayout(preset: Omit<ITerminalGridLayoutPreset, 'id'> & { id?: string }): Promise<ITerminalGridLayoutPreset>;
	deleteLayout(id: string): Promise<void>;
	getAvailableTargets(): Promise<readonly ITerminalGridTargetOption[]>;
	applyGridLayout(options: IApplyTerminalGridOptions): Promise<ITerminalGroup | undefined>;
	applyAllCloudHostsGrid(options?: { includeLocal?: boolean; openInNewGroup?: boolean; broadcastInput?: boolean }): Promise<ITerminalGroup | undefined>;
	captureGroupAsLayout(group: ITerminalGroup, name: string): Omit<ITerminalGridLayoutPreset, 'id'>;
	switchCellTarget(group: ITerminalGroup, instance: ITerminalInstance, target: ITerminalGridTargetOption): Promise<ITerminalInstance>;
}

/**
 * Clamps requested rows and columns to safe lower/upper sanity bounds (`>= 1`, anti-OOM upper guard).
 * Allows arbitrary multi-row/multi-column layouts (2×2, 3×3, 4×4, 5×5, 6×6, 8×4, etc.) without an artificial 16-cell cap.
 */
export function clampGridDimensions(rows: number, cols: number): { rows: number; cols: number } {
	let r = Number.isFinite(rows) ? Math.floor(rows) : 1;
	let c = Number.isFinite(cols) ? Math.floor(cols) : 1;
	r = Math.max(1, Math.min(MAX_GRID_ROWS, r));
	c = Math.max(1, Math.min(MAX_GRID_COLS, c));
	while (r * c > MAX_GRID_CELLS) {
		if (c >= r && c > 1) {
			c--;
		} else if (r > 1) {
			r--;
		} else {
			break;
		}
	}
	return { rows: r, cols: c };
}

/**
 * Computes a clean, balanced `(rows, cols)` matrix for any number of host/terminal targets.
 */
export function computeOptimalGridForCount(count: number): { rows: number; cols: number } {
	const raw = Number.isFinite(count) ? Math.floor(count) : 1;
	const n = Math.max(1, Math.min(MAX_GRID_CELLS, raw));
	if (n <= 1) {
		return { rows: 1, cols: 1 };
	}
	if (n === 2) {
		return { rows: 1, cols: 2 };
	}
	if (n === 3) {
		return { rows: 1, cols: 3 };
	}
	const cols = Math.ceil(Math.sqrt(n));
	const rows = Math.ceil(n / cols);
	return clampGridDimensions(rows, cols);
}

/**
 * Resizes a row-major cell binding array to `rows * cols`, preserving existing assignments.
 */
export function resizeGridCells(cells: readonly ITerminalGridCellConfig[], rows: number, cols: number): ITerminalGridCellConfig[] {
	const clamped = clampGridDimensions(rows, cols);
	const total = clamped.rows * clamped.cols;
	const result: ITerminalGridCellConfig[] = [];
	for (let i = 0; i < total; i++) {
		const existing = cells[i];
		result.push(existing ? { ...existing } : { targetUri: 'active' });
	}
	return result;
}

/**
 * Validates and normalizes an untrusted persisted or user-configured grid layout preset.
 */
export function normalizeGridPreset(raw: unknown, fallbackIdPrefix = 'layout', source: 'storage' | 'settings' = 'storage'): ITerminalGridLayoutPreset | undefined {
	if (!raw || typeof raw !== 'object') {
		return undefined;
	}
	const obj = raw as Record<string, unknown>;
	const name = typeof obj.name === 'string' ? obj.name.trim() : '';
	if (!name) {
		return undefined;
	}
	const rawRows = typeof obj.rows === 'number' ? obj.rows : Number(obj.rows);
	const rawCols = typeof obj.cols === 'number' ? obj.cols : Number(obj.cols);
	if (!Number.isFinite(rawRows) || !Number.isFinite(rawCols)) {
		return undefined;
	}
	const { rows, cols } = clampGridDimensions(rawRows, rawCols);
	const rawCells = Array.isArray(obj.cells) ? obj.cells : [];
	const cells: ITerminalGridCellConfig[] = [];
	const total = rows * cols;
	for (let i = 0; i < total; i++) {
		const entry = rawCells[i];
		if (entry && typeof entry === 'object') {
			const c = entry as Record<string, unknown>;
			const targetUri = typeof c.targetUri === 'string' && c.targetUri.trim() ? c.targetUri.trim() : undefined;
			const instanceId = typeof c.instanceId === 'number' && Number.isFinite(c.instanceId) ? Math.floor(c.instanceId) : undefined;
			const label = typeof c.label === 'string' && c.label.trim() ? c.label.trim() : undefined;
			const cwd = typeof c.cwd === 'string' && c.cwd.trim() ? c.cwd.trim() : undefined;
			cells.push({
				...(targetUri ? { targetUri } : {}),
				...(instanceId !== undefined ? { instanceId } : {}),
				...(label ? { label } : {}),
				...(cwd ? { cwd } : {}),
			});
		} else {
			cells.push({});
		}
	}
	const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'custom';
	const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `${fallbackIdPrefix}-${slug}`;
	return {
		id,
		name,
		rows,
		cols,
		cells,
		broadcastInput: Boolean(obj.broadcastInput),
		source,
	};
}

export function resolveTargetOsKind(target: IProjectTerminalTarget, projectTerminals?: IProjectTerminalService): AdeOsIconKind {
	if (target.uri.scheme === SSH_PROJECT_SCHEME || target.isCloudHost) {
		const cloudMeta = projectTerminals?.getCachedCloudHost(target.uri.authority || target.host);
		const distribution = cloudMeta?.lastTestStatus?.remoteUname;
		return resolveAdeOsIconKind({
			os: cloudMeta?.os ?? target.os,
			distribution,
			hint: isAuthoritativeNonKaliDistribution(distribution)
				? undefined
				: `${target.host} ${target.hostName ?? ''} ${cloudMeta?.name ?? ''} ${cloudMeta?.alias ?? ''} ${cloudMeta?.notes ?? ''}`,
		});
	}
	return resolveLocalOsIconKind();
}

function extractTargetUriFromInstance(instance: ITerminalInstance, projectTerminals: IProjectTerminalService): string | undefined {
	const cfg = instance.shellLaunchConfig;
	if (cfg.isRemotePty && cfg.hostLabel) {
		const hostMeta = projectTerminals.getCachedCloudHost(cfg.hostLabel);
		const alias = hostMeta?.alias || cfg.hostLabel;
		const hostOs = hostMeta?.os ?? cfg.hostOs;
		const defaultDir = hostMeta?.defaultDirectory?.trim() || (hostOs === 'windows' ? '/C:/' : '/');
		return buildCloudProjectUri(alias, defaultDir, hostOs).toString();
	}
	if (URI.isUri(cfg.cwd)) {
		return cfg.cwd.toString();
	}
	if (typeof cfg.cwd === 'string' && cfg.cwd.trim()) {
		return URI.file(cfg.cwd.trim()).toString();
	}
	return undefined;
}

function canonicalizeTargetUri(raw: string | undefined): string | undefined {
	if (!raw || raw === 'active') {
		return raw;
	}
	try {
		const parsed = raw.includes('://') ? URI.parse(raw) : URI.file(raw);
		if (parsed.scheme === SSH_PROJECT_SCHEME) {
			return buildCloudProjectUri(parsed.authority, parsed.path || '/').toString().toLowerCase();
		}
		return parsed.toString().toLowerCase();
	} catch {
		return raw.toLowerCase();
	}
}

export class TerminalGridLayoutService extends Disposable implements ITerminalGridLayoutService {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidChangeLayouts = this._register(new Emitter<void>());
	readonly onDidChangeLayouts = this._onDidChangeLayouts.event;

	private _storedLayouts: ITerminalGridLayoutPreset[] = [];

	constructor(
		@IStorageService private readonly _storageService: IStorageService,
		@IConfigurationService private readonly _configurationService: IConfigurationService,
		@IProjectTerminalService private readonly _projectTerminals: IProjectTerminalService,
		@ITerminalService private readonly _terminalService: ITerminalService,
		@ITerminalGroupService private readonly _terminalGroupService: ITerminalGroupService,
	) {
		super();
		this._storedLayouts = this._loadStoredLayouts();
		this._register(this._configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(TerminalSettingId.GridLayouts)) {
				this._onDidChangeLayouts.fire();
			}
		}));
	}

	private _loadStoredLayouts(): ITerminalGridLayoutPreset[] {
		const raw = this._storageService.getObject<unknown[]>(TERMINAL_GRID_LAYOUTS_STORAGE_KEY, StorageScope.PROFILE, []);
		if (!Array.isArray(raw)) {
			return [];
		}
		const result: ITerminalGridLayoutPreset[] = [];
		const seen = new Set<string>();
		raw.forEach((item, idx) => {
			const normalized = normalizeGridPreset(item, `saved-${idx + 1}`, 'storage');
			if (normalized && !seen.has(normalized.id)) {
				seen.add(normalized.id);
				result.push(normalized);
			}
		});
		return result;
	}

	private _persistStoredLayouts(): void {
		const serializable = this._storedLayouts.map(({ id, name, rows, cols, cells, broadcastInput }) => ({
			id,
			name,
			rows,
			cols,
			cells,
			...(broadcastInput ? { broadcastInput: true } : {}),
		}));
		this._storageService.store(
			TERMINAL_GRID_LAYOUTS_STORAGE_KEY,
			JSON.stringify(serializable),
			StorageScope.PROFILE,
			StorageTarget.USER,
		);
	}

	getSavedLayouts(): readonly ITerminalGridLayoutPreset[] {
		const merged: ITerminalGridLayoutPreset[] = [];
		const seen = new Set<string>();
		for (const item of this._storedLayouts) {
			seen.add(item.id);
			merged.push(item);
		}
		const configured = this._configurationService.getValue<unknown>(TerminalSettingId.GridLayouts);
		if (Array.isArray(configured)) {
			configured.forEach((raw, idx) => {
				const normalized = normalizeGridPreset(raw, `cfg-${idx + 1}`, 'settings');
				if (normalized && !seen.has(normalized.id)) {
					seen.add(normalized.id);
					merged.push(normalized);
				}
			});
		}
		return merged;
	}

	async saveLayout(preset: Omit<ITerminalGridLayoutPreset, 'id'> & { id?: string }): Promise<ITerminalGridLayoutPreset> {
		const { rows, cols } = clampGridDimensions(preset.rows, preset.cols);
		const cells = resizeGridCells(preset.cells, rows, cols);
		const name = preset.name.trim() || localize('terminalGridDefaultPresetName', "Grid {0}×{1}", rows, cols);
		const id = preset.id?.trim() || `grid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
		const next: ITerminalGridLayoutPreset = {
			id,
			name,
			rows,
			cols,
			cells,
			broadcastInput: Boolean(preset.broadcastInput),
			source: 'storage',
		};
		const existingIndex = this._storedLayouts.findIndex(item => item.id === id);
		if (existingIndex >= 0) {
			this._storedLayouts[existingIndex] = next;
		} else {
			this._storedLayouts.push(next);
		}
		this._persistStoredLayouts();
		this._onDidChangeLayouts.fire();
		return next;
	}

	async deleteLayout(id: string): Promise<void> {
		const before = this._storedLayouts.length;
		this._storedLayouts = this._storedLayouts.filter(item => item.id !== id);
		if (this._storedLayouts.length !== before) {
			this._persistStoredLayouts();
			this._onDidChangeLayouts.fire();
		}
	}

	private _collectOpenTerminalInstances(): ITerminalInstance[] {
		const seen = new Set<number>();
		const result: ITerminalInstance[] = [];
		const pushIfLive = (inst: ITerminalInstance | undefined) => {
			if (!inst || inst.isDisposed || seen.has(inst.instanceId)) {
				return;
			}
			seen.add(inst.instanceId);
			result.push(inst);
		};
		for (const inst of this._terminalService.instances ?? []) {
			pushIfLive(inst);
		}
		for (const group of this._terminalGroupService.groups ?? []) {
			for (const inst of group.terminalInstances) {
				pushIfLive(inst);
			}
		}
		return result;
	}

	private _findLiveInstance(instanceId: number): ITerminalInstance | undefined {
		return this._collectOpenTerminalInstances().find(inst => inst.instanceId === instanceId);
	}

	private _buildCloneCellFromInstance(instance: ITerminalInstance, cell?: ITerminalGridCellConfig): ITerminalGridCellConfig {
		const extractedUri = extractTargetUriFromInstance(instance, this._projectTerminals);
		return {
			...(extractedUri ? { targetUri: extractedUri } : { targetUri: 'active' }),
			...(cell?.label ? { label: cell.label } : (instance.shellLaunchConfig.name ? { label: instance.shellLaunchConfig.name } : {})),
			...(cell?.cwd ? { cwd: cell.cwd } : {}),
		};
	}

	async getAvailableTargets(): Promise<readonly ITerminalGridTargetOption[]> {
		const options: ITerminalGridTargetOption[] = [];
		const seenUris = new Set<string>();

		// 1. Open live terminals (adopt without restarting running shell/SSH process)
		const groups = this._terminalGroupService.groups ?? [];
		const openInstances = this._collectOpenTerminalInstances();
		for (const inst of openInstances) {
			const groupIndex = groups.findIndex(g => g.terminalInstances.includes(inst));
			const paneIndex = groupIndex >= 0 ? groups[groupIndex].terminalInstances.indexOf(inst) : -1;
			const groupBadge = groupIndex >= 0
				? (groups[groupIndex].terminalInstances.length > 1 ? `G${groupIndex + 1}·${paneIndex + 1}` : `G${groupIndex + 1}`)
				: localize('terminalGridLiveBadge', "Live");
			const hostLabel = inst.shellLaunchConfig.hostLabel ?? inst.shellLaunchConfig.attachPersistentProcess?.hostLabel;
			const rawTitle = inst.title || inst.shellLaunchConfig.name || localize('terminalGridUntitledPane', "Terminal");
			const label = hostLabel && !rawTitle.toLowerCase().includes(hostLabel.toLowerCase())
				? `${hostLabel} · ${rawTitle}`
				: rawTitle;
			const rawCwd = inst.cwd
				|| (typeof inst.shellLaunchConfig.cwd === 'string' ? inst.shellLaunchConfig.cwd : inst.shellLaunchConfig.cwd?.path);
			options.push({
				id: buildExistingTerminalTargetUri(inst.instanceId),
				instanceId: inst.instanceId,
				label,
				host: hostLabel ?? localize('localHost', "Local"),
				...(rawCwd ? { detail: rawCwd } : {}),
				badge: groupBadge,
				osKind: resolveTerminalOsIconKind(inst),
				category: 'existing',
			});
		}

		// 2. Default active project / local shell
		const current = this._projectTerminals.currentProject;
		options.push({
			id: 'active',
			uri: current?.uri,
			label: current
				? localize('terminalGridTargetActiveNamed', "Active Project ({0} · {1})", current.name, current.host)
				: localize('terminalGridTargetActiveLocal', "Local Shell"),
			host: current?.host ?? localize('localHost', "Local"),
			detail: current?.uri.path,
			osKind: current ? resolveTargetOsKind(current, this._projectTerminals) : resolveLocalOsIconKind(),
			category: 'active',
		});

		const cloudHosts = await this._projectTerminals.listCloudHostTargets().catch(() => [] as readonly IProjectTerminalTarget[]);
		for (const target of cloudHosts) {
			const key = target.uri.toString();
			if (seenUris.has(key)) {
				continue;
			}
			seenUris.add(key);
			const cloudMeta = this._projectTerminals.getCachedCloudHost(target.uri.authority || target.host);
			const latencyMs = cloudMeta?.lastTestStatus?.latencyMs;
			const badge = typeof latencyMs === 'number' && Number.isFinite(latencyMs)
				? `${Math.round(latencyMs)}ms`
				: undefined;
			options.push({
				id: key,
				uri: target.uri,
				label: target.host,
				host: target.host,
				detail: target.hostName ? `${target.hostName} · ${target.uri.path}` : target.uri.path,
				...(badge ? { badge } : {}),
				...(typeof latencyMs === 'number' ? { latencyMs } : {}),
				osKind: resolveTargetOsKind(target, this._projectTerminals),
				category: 'cloud',
			});
		}

		for (const target of this._projectTerminals.projects) {
			const key = target.uri.toString();
			if (seenUris.has(key)) {
				continue;
			}
			seenUris.add(key);
			options.push({
				id: key,
				uri: target.uri,
				label: `${target.name} · ${target.host}`,
				host: target.host,
				detail: target.uri.path,
				osKind: resolveTargetOsKind(target, this._projectTerminals),
				category: target.uri.scheme === SSH_PROJECT_SCHEME ? 'cloud' : 'project',
			});
		}

		for (const target of this._projectTerminals.sshProjects) {
			const key = target.uri.toString();
			if (seenUris.has(key)) {
				continue;
			}
			seenUris.add(key);
			options.push({
				id: key,
				uri: target.uri,
				label: `${target.name} · ${target.host}`,
				host: target.host,
				detail: target.uri.path,
				osKind: resolveTargetOsKind(target, this._projectTerminals),
				category: 'ssh',
			});
		}

		return options;
	}

	private async _resolveCellLaunchConfig(cell: ITerminalGridCellConfig | undefined): Promise<{ config: IShellLaunchConfig; cwd?: URI | string }> {
		const rawTarget = cell?.targetUri?.trim();
		if (rawTarget && rawTarget !== 'active' && !rawTarget.startsWith(EXISTING_TERMINAL_TARGET_PREFIX)) {
			try {
				const parsed = rawTarget.includes('://') ? URI.parse(rawTarget) : URI.file(rawTarget);
				const effectiveUri = cell?.cwd?.trim()
					? parsed.with({ path: cell.cwd.trim().startsWith('/') ? cell.cwd.trim() : `/${cell.cwd.trim()}` })
					: parsed;
				const config = await this._projectTerminals.resolveLaunchConfigForUri(effectiveUri, cell?.label);
				return { config, cwd: config.cwd };
			} catch {
				// Fall through to default local project launch config.
			}
		}
		const current = this._projectTerminals.currentProject;
		if (current) {
			const effectiveUri = cell?.cwd?.trim() && current.uri.scheme === Schemas.file
				? URI.file(cell.cwd.trim())
				: current.uri;
			const config = await this._projectTerminals.resolveLaunchConfigForUri(effectiveUri, cell?.label);
			return { config, cwd: config.cwd };
		}
		const localCwd = cell?.cwd?.trim() ? URI.file(cell.cwd.trim()) : undefined;
		// Always return an explicit non-remote launch config so splitting off an SSH anchor pane
		// never accidentally inherits the remote SSH host config for a Local Shell cell.
		return {
			config: {
				name: cell?.label?.trim() || localize('localHost', "Local"),
				...(localCwd ? { cwd: localCwd } : {}),
			},
			cwd: localCwd,
		};
	}

	async applyGridLayout(options: IApplyTerminalGridOptions): Promise<ITerminalGroup | undefined> {
		const { rows, cols } = clampGridDimensions(options.rows, options.cols);
		const desiredCount = options.exactPaneCount !== undefined
			? Math.max(1, Math.min(rows * cols, Math.floor(options.exactPaneCount)))
			: rows * cols;
		const cells = resizeGridCells(options.cells ?? [], rows, cols);

		// Resolve per-cell plan: adopt live existing terminals (with deduplication) or spawn new ones.
		type SlotPlan =
			| { readonly kind: 'adopt'; readonly instance: ITerminalInstance }
			| { readonly kind: 'spawn'; readonly cell: ITerminalGridCellConfig };

		const claimedInstanceIds = new Set<number>();
		const slotPlan: SlotPlan[] = [];
		let hasAnyExplicitAdopt = false;
		for (let i = 0; i < desiredCount; i++) {
			const cell = cells[i] ?? { targetUri: 'active' };
			const requestedId = cell.instanceId ?? parseExistingTerminalInstanceId(cell.targetUri);
			if (requestedId !== undefined) {
				const liveInst = this._findLiveInstance(requestedId);
				if (liveInst && !claimedInstanceIds.has(liveInst.instanceId)) {
					claimedInstanceIds.add(liveInst.instanceId);
					hasAnyExplicitAdopt = true;
					slotPlan.push({ kind: 'adopt', instance: liveInst });
					continue;
				}
				if (liveInst) {
					// Same live terminal picked twice: first cell adopts it, duplicate cells spawn a matching clone.
					slotPlan.push({ kind: 'spawn', cell: this._buildCloneCellFromInstance(liveInst, cell) });
					continue;
				}
				// Stale/disposed instanceId: gracefully fall back to spawning a fresh shell.
				slotPlan.push({ kind: 'spawn', cell: { label: cell.label, cwd: cell.cwd } });
				continue;
			}
			slotPlan.push({ kind: 'spawn', cell });
		}

		if (hasAnyExplicitAdopt) {
			return this._applyGridWithLiveAdoptions(rows, cols, slotPlan, options);
		}

		let group: ITerminalGroup | undefined = options.openInNewGroup ? undefined : this._terminalGroupService.activeGroup;
		if (!group || group.terminalInstances.length === 0) {
			const firstLaunch = await this._resolveCellLaunchConfig(cells[0]);
			const firstInstance = await this._terminalService.createTerminal({
				config: firstLaunch.config,
				cwd: firstLaunch.cwd,
				location: TerminalLocation.Panel,
				skipContributedProfileCheck: true,
			});
			group = this._terminalGroupService.getGroupForInstance(firstInstance);
			if (!group) {
				return undefined;
			}
		} else {
			// If shrinking the grid, safely unsplit excess running terminals into their own tabs (no process killed).
			while (group.terminalInstances.length > desiredCount) {
				const excess = group.terminalInstances[group.terminalInstances.length - 1];
				this._terminalGroupService.unsplitInstance(excess);
			}

			// If explicit host bindings were provided for existing cells, switch mismatched cells in place (parallelized).
			const existingCount = Math.min(group.terminalInstances.length, desiredCount);
			const pendingReplacements: Array<{ readonly existingInstance: ITerminalInstance; readonly cell: ITerminalGridCellConfig }> = [];
			for (let i = 0; i < existingCount; i++) {
				const cell = cells[i];
				const rawTarget = cell?.targetUri?.trim();
				if (!rawTarget || rawTarget === 'active' || rawTarget.startsWith(EXISTING_TERMINAL_TARGET_PREFIX)) {
					continue;
				}
				const existingInstance = group.terminalInstances[i];
				const existingCanonical = canonicalizeTargetUri(extractTargetUriFromInstance(existingInstance, this._projectTerminals));
				const desiredCanonical = canonicalizeTargetUri(rawTarget);
				if (existingCanonical && desiredCanonical && existingCanonical === desiredCanonical) {
					continue;
				}
				pendingReplacements.push({ existingInstance, cell });
			}
			if (pendingReplacements.length > 0 && group.replaceInstance) {
				const replacements = await Promise.all(pendingReplacements.map(async ({ existingInstance, cell }) => {
					const launch = await this._resolveCellLaunchConfig(cell);
					const replacement = await this._createDetachedReplacement(launch.config);
					return { existingInstance, replacement };
				}));
				for (const { existingInstance, replacement } of replacements) {
					if (replacement && !existingInstance.isDisposed && group.terminalInstances.includes(existingInstance)) {
						group.replaceInstance(existingInstance, replacement);
						existingInstance.dispose();
					}
				}
			}
		}

		// Spawn additional terminals in parallel until the group holds all `desiredCount` panes.
		const startCount = group.terminalInstances.length;
		if (startCount < desiredCount) {
			const missingCells = cells.slice(startCount, desiredCount);
			const launches = await Promise.all(missingCells.map(cell => this._resolveCellLaunchConfig(cell)));
			const anchor = group.terminalInstances[startCount - 1];
			const createdInstances = await Promise.all(launches.map(launch => this._terminalService.createTerminal({
				config: launch.config,
				cwd: launch.cwd,
				location: { parentTerminal: anchor, splitDirection: 'right' },
				skipContributedProfileCheck: true,
			})));
			// Normalize cell order in case parallel splits inserted out of row-major order.
			for (let offset = 0; offset < createdInstances.length; offset++) {
				const inst = createdInstances[offset];
				const targetIdx = startCount + offset;
				const currentIdx = group.terminalInstances.indexOf(inst);
				if (currentIdx !== -1 && currentIdx !== targetIdx && targetIdx < group.terminalInstances.length) {
					group.moveInstance(inst, targetIdx, currentIdx < targetIdx ? 'after' : 'before');
				}
			}
		}

		group.arrangeAsGrid?.(rows, cols);
		if (options.broadcastInput !== undefined) {
			group.broadcastInput = options.broadcastInput;
		}
		this._terminalGroupService.activeGroup = group;
		if (group.terminalInstances[0]) {
			this._terminalService.setActiveInstance(group.terminalInstances[0]);
		}
		await this._terminalGroupService.showPanel(true);
		return group;
	}

	private async _applyGridWithLiveAdoptions(
		rows: number,
		cols: number,
		slotPlan: ReadonlyArray<{ readonly kind: 'adopt'; readonly instance: ITerminalInstance } | { readonly kind: 'spawn'; readonly cell: ITerminalGridCellConfig }>,
		options: IApplyTerminalGridOptions,
	): Promise<ITerminalGroup | undefined> {
		// 1. Spawn all non-adopted cells in parallel as detached live instances.
		const spawnSlots = slotPlan
			.map((slot, index) => ({ slot, index }))
			.filter((entry): entry is { slot: { readonly kind: 'spawn'; readonly cell: ITerminalGridCellConfig }; index: number } => entry.slot.kind === 'spawn');
		const spawnedByIndex = new Map<number, ITerminalInstance>();
		if (spawnSlots.length > 0) {
			const spawned = await Promise.all(spawnSlots.map(async ({ slot, index }) => {
				const launch = await this._resolveCellLaunchConfig(slot.cell);
				const inst = await this._createDetachedReplacement(launch.config);
				return { index, inst };
			}));
			for (const { index, inst } of spawned) {
				if (inst) {
					spawnedByIndex.set(index, inst);
				}
			}
		}

		const finalInstances: ITerminalInstance[] = [];
		for (let i = 0; i < slotPlan.length; i++) {
			const slot = slotPlan[i];
			const inst = slot.kind === 'adopt' ? slot.instance : spawnedByIndex.get(i);
			if (inst && !inst.isDisposed) {
				finalInstances.push(inst);
			}
		}
		if (finalInstances.length === 0) {
			return undefined;
		}

		const finalSet = new Set<ITerminalInstance>(finalInstances);
		let targetGroup: ITerminalGroup | undefined = options.openInNewGroup ? undefined : this._terminalGroupService.activeGroup;
		if (targetGroup && targetGroup.terminalInstances.length === 0) {
			targetGroup = undefined;
		}

		if (!targetGroup) {
			const first = finalInstances[0];
			const firstPrevGroup = this._terminalGroupService.getGroupForInstance(first);
			if (firstPrevGroup) {
				firstPrevGroup.removeInstance(first);
			}
			if (typeof this._terminalGroupService.createGroup === 'function') {
				targetGroup = this._terminalGroupService.createGroup(first);
			} else if (firstPrevGroup && firstPrevGroup.terminalInstances.length > 0) {
				targetGroup = firstPrevGroup;
				targetGroup.addInstance(first);
			} else {
				const fallbackLaunch = await this._resolveCellLaunchConfig({ targetUri: 'active' });
				const tempInst = await this._terminalService.createTerminal({
					config: fallbackLaunch.config,
					cwd: fallbackLaunch.cwd,
					location: TerminalLocation.Panel,
					skipContributedProfileCheck: true,
				});
				targetGroup = this._terminalGroupService.getGroupForInstance(tempInst);
				if (targetGroup?.replaceInstance) {
					targetGroup.replaceInstance(tempInst, first);
					tempInst.dispose();
				}
			}
		}

		if (!targetGroup) {
			return undefined;
		}

		// 2. Move every target instance into targetGroup (detaching cleanly from any other group without killing it).
		for (const inst of finalInstances) {
			if (!targetGroup.terminalInstances.includes(inst)) {
				const prevGroup = this._terminalGroupService.getGroupForInstance(inst);
				if (prevGroup && prevGroup !== targetGroup) {
					prevGroup.removeInstance(inst);
				}
				targetGroup.addInstance(inst);
			}
		}

		// 3. Safely unsplit any leftover instances in targetGroup that are not part of the new grid (zero process killed).
		const leftovers = targetGroup.terminalInstances.filter(inst => !finalSet.has(inst));
		for (const leftover of leftovers) {
			if (typeof this._terminalGroupService.unsplitInstance === 'function') {
				this._terminalGroupService.unsplitInstance(leftover);
			} else {
				targetGroup.removeInstance(leftover);
			}
		}

		// 4. Normalize exact row-major order inside targetGroup.
		for (let targetIdx = 0; targetIdx < finalInstances.length; targetIdx++) {
			const inst = finalInstances[targetIdx];
			const currentIdx = targetGroup.terminalInstances.indexOf(inst);
			if (currentIdx !== -1 && currentIdx !== targetIdx) {
				targetGroup.moveInstance(inst, targetIdx, currentIdx < targetIdx ? 'after' : 'before');
			}
		}

		targetGroup.arrangeAsGrid?.(rows, cols);
		if (options.broadcastInput !== undefined) {
			targetGroup.broadcastInput = options.broadcastInput;
		}
		this._terminalGroupService.activeGroup = targetGroup;
		if (targetGroup.terminalInstances[0]) {
			this._terminalService.setActiveInstance(targetGroup.terminalInstances[0]);
		}
		await this._terminalGroupService.showPanel(true);
		return targetGroup;
	}

	private async _createDetachedReplacement(launchConfig: IShellLaunchConfig): Promise<ITerminalInstance | undefined> {
		// Create via terminalService in a temporary group, detach from that temporary group, and return for in-place cell swap.
		const created = await this._terminalService.createTerminal({
			config: launchConfig,
			cwd: launchConfig.cwd,
			location: TerminalLocation.Panel,
			skipContributedProfileCheck: true,
		});
		const tempGroup = this._terminalGroupService.getGroupForInstance(created);
		tempGroup?.removeInstance(created);
		return created;
	}

	async applyAllCloudHostsGrid(options?: { includeLocal?: boolean; openInNewGroup?: boolean; broadcastInput?: boolean }): Promise<ITerminalGroup | undefined> {
		const cloudTargets = await this._projectTerminals.listCloudHostTargets();
		const cells: ITerminalGridCellConfig[] = [];
		if (options?.includeLocal) {
			const current = this._projectTerminals.currentProject;
			cells.push({
				targetUri: current?.uri.scheme === Schemas.file ? current.uri.toString() : 'active',
				label: current?.uri.scheme === Schemas.file ? current.name : undefined,
			});
		}
		for (const target of cloudTargets) {
			if (cells.length >= MAX_GRID_CELLS) {
				break;
			}
			cells.push({
				targetUri: target.uri.toString(),
				label: target.name,
			});
		}
		if (cells.length === 0) {
			// Fallback to 2x2 local grid when no cloud hosts are configured yet.
			return this.applyGridLayout({
				rows: 2,
				cols: 2,
				openInNewGroup: options?.openInNewGroup,
				broadcastInput: options?.broadcastInput,
			});
		}
		const { rows, cols } = computeOptimalGridForCount(cells.length);
		return this.applyGridLayout({
			rows,
			cols,
			cells,
			exactPaneCount: cells.length,
			openInNewGroup: options?.openInNewGroup ?? true,
			broadcastInput: options?.broadcastInput,
		});
	}

	captureGroupAsLayout(group: ITerminalGroup, name: string): Omit<ITerminalGridLayoutPreset, 'id'> {
		const dims = group.gridDimensions;
		const cells: ITerminalGridCellConfig[] = group.terminalInstances.map(instance => {
			const targetUri = extractTargetUriFromInstance(instance, this._projectTerminals);
			return {
				...(targetUri ? { targetUri } : { targetUri: 'active' }),
				...(instance.shellLaunchConfig.name ? { label: instance.shellLaunchConfig.name } : {}),
			};
		});
		const normalizedDims = dims.rows * dims.cols >= group.terminalInstances.length
			? dims
			: computeOptimalGridForCount(group.terminalInstances.length);
		return {
			name: name.trim() || localize('terminalGridSavedFallback', "Grid {0}×{1}", normalizedDims.rows, normalizedDims.cols),
			rows: normalizedDims.rows,
			cols: normalizedDims.cols,
			cells: resizeGridCells(cells, normalizedDims.rows, normalizedDims.cols),
			broadcastInput: group.broadcastInput,
		};
	}

	async switchCellTarget(group: ITerminalGroup, instance: ITerminalInstance, target: ITerminalGridTargetOption): Promise<ITerminalInstance> {
		if (target.category === 'existing' && target.instanceId !== undefined) {
			const liveTarget = this._findLiveInstance(target.instanceId);
			if (!liveTarget || liveTarget === instance) {
				return instance;
			}
			if (group.terminalInstances.includes(liveTarget)) {
				const swapPanes = (group as { swapPanes?: (sourceInstanceId: number, targetInstance: ITerminalInstance) => boolean }).swapPanes;
				if (typeof swapPanes === 'function') {
					swapPanes.call(group, liveTarget.instanceId, instance);
				} else {
					const targetIdx = group.terminalInstances.indexOf(instance);
					if (targetIdx >= 0) {
						group.moveInstance(liveTarget, targetIdx, 'before');
					}
				}
				this._terminalService.setActiveInstance(liveTarget);
				await liveTarget.focusWhenReady(true);
				return liveTarget;
			}
			const sourceGroup = this._terminalGroupService.getGroupForInstance(liveTarget);
			sourceGroup?.removeInstance(liveTarget);
			if (group.replaceInstance) {
				group.replaceInstance(instance, liveTarget);
				if (typeof this._terminalGroupService.createGroup === 'function') {
					this._terminalGroupService.createGroup(instance);
				}
				this._terminalService.setActiveInstance(liveTarget);
				await liveTarget.focusWhenReady(true);
				return liveTarget;
			}
			return instance;
		}
		const launch = await this._resolveCellLaunchConfig({
			targetUri: target.uri ? target.uri.toString() : 'active',
			label: target.category === 'cloud' ? target.host : undefined,
		});
		const replacement = launch.config
			? await this._createDetachedReplacement(launch.config)
			: undefined;
		if (!replacement) {
			return instance;
		}
		if (group.replaceInstance) {
			group.replaceInstance(instance, replacement);
			instance.dispose();
			this._terminalService.setActiveInstance(replacement);
			await replacement.focusWhenReady(true);
			return replacement;
		}
		return instance;
	}
}
