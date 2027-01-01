/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { AntigravityRuntime, ClineRuntime, DshRuntime } from './acp';
import {
	DiscoveredOptionGroup,
	DiscoveredSlashCommand,
	EngineId,
	SessionConfigState,
} from './capabilities';
import { ClaudeRuntime, claudeSubagent } from './claude';
import {
	CLOUD_PROJECT_SCHEME,
	CloudHostTarget,
	normalizeCloudAuthority,
	normalizeCloudProjectUriString,
	normalizeRemoteCwdForCompare,
	parseCloudProjectUri,
	resolveRemoteRealpath,
	toRemoteNativePath,
} from './cloudTransport';
import { CodexRuntime } from './codex';
import { KiloRuntime, OpenCodeRuntime } from './kilo';
import { PiRuntime } from './pi';
import {
	ENGINE_INSTALL_GUIDES,
	EngineAttachment,
	EngineRuntime,
	EngineSendOptions,
	EngineTurnTokenUsage,
	HistoryEntry,
	estimateTextTokens,
	isAutonomousModeEnabled,
	NativeSession,
} from './runtime';

export interface RecordEntry extends NativeSession {
	attachedSidebar?: boolean;
	secretary?: boolean;
	secretaryView?: 'nexus';
	secretaryTemplate?: string;
	archivedSecretary?: boolean;
	engine: string;
	initialTitle?: string;
	customLabel?: boolean;
	/** Timestamp (ms) when `label` was last authoritatively updated (local rename or native title). */
	labelUpdatedAt?: number;
	/** Previous titles explicitly replaced by an Aexus rename, preventing live CLIs (e.g. Claude) from clobbering the user's title on subsequent turns. */
	supersededLabels?: string[];
	/** A draft title to write once the engine assigns its durable session ID. */
	pendingTitle?: string;
	resourceId?: string;
	nativeId?: string;
	sessionConfig?: SessionConfigState;
	cloudProjectUri?: string;
	/** Transient in-memory guard while a session is inside `prepareSession()` / `send()` (never persisted to `state.vscdb`). */
	preparingOrSending?: boolean;
}

const MAX_SUPERSEDED_LABELS = 8;

export function recordSupersededLabel(
	existing: readonly string[] | undefined,
	prevLabel: string | undefined,
	nextLabel: string,
): string[] | undefined {
	const nextTrimmed = nextLabel.trim();
	const prevTrimmed = prevLabel?.trim() || '';
	const list = (existing ?? []).filter(entry => entry && entry !== nextTrimmed);
	if (prevTrimmed && prevTrimmed !== nextTrimmed && !list.includes(prevTrimmed)) {
		list.push(prevTrimmed);
	}
	if (list.length === 0) {
		return undefined;
	}
	return list.length > MAX_SUPERSEDED_LABELS ? list.slice(-MAX_SUPERSEDED_LABELS) : list;
}

export function isSupersededStaleTitle(
	record: Pick<RecordEntry, 'customLabel' | 'supersededLabels'>,
	incomingLabel: string | undefined,
): boolean {
	if (!record.customLabel || !record.supersededLabels?.length) {
		return false;
	}
	const trimmed = incomingLabel?.trim() || '';
	return Boolean(trimmed && record.supersededLabels.includes(trimmed));
}

/** Native CLIs can rediscover internal sessions without the extension's secretary flag. */
export function isProjectSession(record: RecordEntry): boolean {
	if (record.secretary) { return false; }
	if (record.attachedProjectUri || record.attachedSidebar || record.cloudProjectUri) { return true; }
	const cwd = record.cwd.replaceAll('\\', '/').replace(/\/+$/, '');
	return !/\/User\/(?:profiles\/[^/]+\/)?globalStorage\/aexus\.aexus-agents\/secretary$/.test(cwd)
		&& !/^\/(?:private\/)?tmp\/AexusEngineCheck-[A-Za-z0-9]{6}\/Sandbox$/.test(cwd);
}

export interface SessionRuntime extends EngineRuntime {
	/** An exact ID lookup bypasses recency limits and project slug filters. */
	list(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<NativeSession[]>;
}

export async function findSessionById(engine: SessionRuntime, id: string, token: vscode.CancellationToken, projectCwd?: string): Promise<NativeSession | undefined> {
	if (!id || id.includes('..') || /[\\\0]/.test(id) || (id.includes('/') && (engine.id !== 'claude' || !claudeSubagent(id)))) { return undefined; }
	const sessions = await engine.list(token, engine.id === 'antigravity' || engine.id === 'codex' ? projectCwd : undefined, id);
	return sessions.find(session => session.id === id);
}

export function isEqualOrParent(cwd: string, root: string, windows: boolean): boolean {
	const paths = windows ? path.win32 : path.posix;
	const relative = paths.relative(root, cwd);
	return relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative);
}

export async function belongsToProject(cwd: string, root: string, token: vscode.CancellationToken, target?: CloudHostTarget): Promise<boolean> {
	const windows = target ? target.os === 'windows' : process.platform === 'win32';
	const paths = windows ? path.win32 : path.posix;
	if (!paths.isAbsolute(cwd) || !paths.isAbsolute(root)) { return false; }
	const canonical = async (dir: string) => {
		if (target) {
			const real = await resolveRemoteRealpath(target, dir, token).catch(() => undefined);
			return normalizeRemoteCwdForCompare(real || dir, target.os);
		}
		const real = await fs.realpath(dir).catch(() => dir);
		return process.platform === 'darwin' ? real.toLowerCase() : real;
	};
	const [child, parent] = await Promise.all([canonical(cwd), canonical(root)]);
	return isEqualOrParent(child, parent, windows);
}

export interface EngineDefinition {
	readonly id: string;
	readonly executable: string;
	readonly name: string;
	readonly type: EngineId;
	readonly themeIcon?: string;
	readonly svgIcon?: string;
	readonly create: (command: string, remoteTarget?: CloudHostTarget) => SessionRuntime;
}

export const ENGINE_ALIASES: Record<string, string> = {
	codex: 'codex',
	'aexus-codex': 'codex',
	claude: 'claude',
	'claude-code': 'claude',
	'aexus-claude': 'claude',
	kilo: 'kilo',
	kilocode: 'kilo',
	'kilo-code': 'kilo',
	'aexus-kilo': 'kilo',
	opencode: 'opencode',
	'aexus-opencode': 'opencode',
	dsh: 'dsh',
	deepseek: 'dsh',
	'deepseek-harness': 'dsh',
	'aexus-dsh': 'dsh',
	agy: 'antigravity',
	antigravity: 'antigravity',
	'google-antigravity': 'antigravity',
	'aexus-antigravity': 'antigravity',
	cline: 'cline',
	'aexus-cline': 'cline',
	pi: 'pi',
	'aexus-pi': 'pi',
};

export const definitions: readonly EngineDefinition[] = [
	{ id: 'claude', executable: 'claude', name: 'Claude Code', type: 'aexus-claude', themeIcon: 'claude', svgIcon: 'claude', create: (command, remoteTarget) => new ClaudeRuntime(command, remoteTarget) },
	{ id: 'codex', executable: 'codex', name: 'Codex', type: 'aexus-codex', themeIcon: 'openai', svgIcon: 'codex', create: (command, remoteTarget) => new CodexRuntime(command, remoteTarget) },
	{ id: 'kilo', executable: 'kilo', name: 'Kilo Code', type: 'aexus-kilo', svgIcon: 'kilo', create: (command, remoteTarget) => new KiloRuntime(command, remoteTarget) },
	{ id: 'opencode', executable: 'opencode', name: 'OpenCode', type: 'aexus-opencode', svgIcon: 'opencode', create: (command, remoteTarget) => new OpenCodeRuntime(command, remoteTarget) },
	{ id: 'dsh', executable: 'dsh', name: 'DeepSeek Harness', type: 'aexus-dsh', svgIcon: 'dsh', create: (command, remoteTarget) => new DshRuntime(command, remoteTarget) },
	{ id: 'antigravity', executable: 'agy', name: 'Google Antigravity', type: 'aexus-antigravity', svgIcon: 'antigravity', create: (command, remoteTarget) => new AntigravityRuntime(command, remoteTarget) },
	{ id: 'cline', executable: 'cline', name: 'Cline', type: 'aexus-cline', svgIcon: 'cline', create: (command, remoteTarget) => new ClineRuntime(command, remoteTarget) },
	{ id: 'pi', executable: 'pi', name: 'Pi', type: 'aexus-pi', svgIcon: 'pi', create: (command, remoteTarget) => new PiRuntime(command, remoteTarget) },
];

const OPTION_GROUP_ICONS: Record<string, string> = {
	engine: 'server-process',
	model: 'sparkle',
	thinking: 'lightbulb',
	mode: 'layers',
	permissions: 'shield',
	sandbox: 'lock',
	webSearch: 'globe',
};

const IMAGE_MIME_BY_EXT: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.gif': 'image/gif',
	'.bmp': 'image/bmp',
	'.tif': 'image/tiff',
	'.tiff': 'image/tiff',
};

const EXT_BY_IMAGE_MIME: Record<string, string> = {
	'image/png': '.png',
	'image/jpeg': '.jpg',
	'image/jpg': '.jpg',
	'image/webp': '.webp',
	'image/gif': '.gif',
	'image/bmp': '.bmp',
	'image/tiff': '.tiff',
};

interface ChatReferenceBinaryDataLike {
	readonly mimeType: string;
	readonly reference?: vscode.Uri;
	data(): Thenable<Uint8Array>;
}

function isChatReferenceBinaryData(value: unknown): value is ChatReferenceBinaryDataLike {
	return typeof value === 'object'
		&& value !== null
		&& typeof (value as { mimeType?: unknown }).mimeType === 'string'
		&& typeof (value as { data?: unknown }).data === 'function';
}

function detectImageMimeFromBytes(bytes: Uint8Array): string | undefined {
	if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
		return 'image/png';
	}
	if (bytes.byteLength >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
		return 'image/jpeg';
	}
	if (bytes.byteLength >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
		return 'image/gif';
	}
	if (
		bytes.byteLength >= 12
		&& bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
		&& bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
	) {
		return 'image/webp';
	}
	return undefined;
}

const API_SAFE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

async function materializeBinaryImageAttachment(binary: ChatReferenceBinaryDataLike, imageDir?: string): Promise<{ filePath: string; mimeType: string } | undefined> {
	const fallbackMime = binary.mimeType.trim().toLowerCase().split(';')[0] || 'image/png';
	if (binary.reference instanceof vscode.Uri && binary.reference.scheme === 'file' && binary.reference.fsPath) {
		const refExt = path.extname(binary.reference.fsPath).toLowerCase();
		if (API_SAFE_IMAGE_EXTS.has(refExt)) {
			try {
				const headBuf = Buffer.alloc(16);
				const fh = await fs.open(binary.reference.fsPath, 'r');
				try {
					const { bytesRead } = await fh.read(headBuf, 0, 16, 0);
					const detected = detectImageMimeFromBytes(headBuf.subarray(0, bytesRead));
					return {
						filePath: binary.reference.fsPath,
						mimeType: detected ?? IMAGE_MIME_BY_EXT[refExt] ?? fallbackMime,
					};
				} finally {
					await fh.close();
				}
			} catch {
				// Fall back to materializing the in-memory payload below.
			}
		}
	}
	try {
		const bytes = await Promise.resolve(binary.data());
		if (!bytes || bytes.byteLength === 0) {
			return undefined;
		}
		const effectiveMime = detectImageMimeFromBytes(bytes) ?? fallbackMime;
		const ext = EXT_BY_IMAGE_MIME[effectiveMime] ?? '.png';
		const hash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
		const dir = imageDir ?? path.join(os.tmpdir(), 'aexus-chat-images');
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		const targetPath = path.join(dir, `img-${hash}${ext}`);
		try {
			await fs.access(targetPath);
		} catch {
			await fs.writeFile(targetPath, bytes, { mode: 0o600 });
		}
		return { filePath: targetPath, mimeType: effectiveMime };
	} catch {
		return undefined;
	}
}

export function resolveDefaultModeForEngine(engineType: EngineId, autonomous: boolean): string | undefined {
	if (engineType === 'aexus-cline') {
		return autonomous ? 'yolo' : 'ask';
	}
	if (engineType === 'aexus-antigravity') {
		return autonomous ? 'auto' : 'ask';
	}
	if (engineType === 'aexus-pi') {
		return 'full';
	}
	return undefined;
}

export function resolveDefaultPermissionsForEngine(engineType: EngineId, autonomous: boolean): string {
	if (engineType === 'aexus-codex') {
		return autonomous ? 'never' : 'on-request';
	}
	if (engineType === 'aexus-claude') {
		return autonomous ? 'bypassPermissions' : 'acceptEdits';
	}
	if (engineType === 'aexus-dsh') {
		return autonomous ? 'danger-full-access' : 'ask';
	}
	return autonomous ? 'bypassPermissions' : 'ask';
}

export function resolveDefaultSandboxForEngine(autonomous: boolean): string {
	return autonomous ? 'danger-full-access' : 'workspace-write';
}

export function withSessionDefaults(engineType: EngineId, cfg: SessionConfigState): SessionConfigState {
	const autonomous = isAutonomousModeEnabled();
	const resolved = { ...cfg };
	if (!cfg.mode || cfg.mode === 'default') {
		const manual = cfg.permissionMode === 'ask' || cfg.permissionMode === 'manual';
		resolved.mode = resolveDefaultModeForEngine(engineType, autonomous && !manual);
	}
	// Cline and Antigravity control approvals through their mode picker.
	const modeOnly = engineType === 'aexus-cline' || engineType === 'aexus-antigravity';
	if (!modeOnly && (!cfg.permissionMode || cfg.permissionMode === 'default')) {
		const restricted = engineType === 'aexus-dsh' && (cfg.mode === 'plan' || cfg.mode === 'ask');
		resolved.permissionMode = resolveDefaultPermissionsForEngine(engineType, autonomous && !restricted);
	}
	if (engineType === 'aexus-codex' && (!cfg.sandboxMode || cfg.sandboxMode === 'default')) {
		resolved.sandboxMode = resolveDefaultSandboxForEngine(autonomous);
	}
	return resolved;
}

export function recordProjectUri(record: RecordEntry): vscode.Uri {
	if (record.attachedProjectUri) { return vscode.Uri.parse(record.attachedProjectUri); }
	return record.cloudProjectUri ? vscode.Uri.parse(record.cloudProjectUri) : vscode.Uri.file(record.cwd);
}

export function recordCloudAuthority(record: Pick<RecordEntry, 'cloudProjectUri'> | undefined): string | undefined {
	const parsed = parseCloudProjectUri(record?.cloudProjectUri);
	return parsed ? normalizeCloudAuthority(parsed.authority) : undefined;
}

export function remoteNativePathToCloudUri(alias: string, remotePath: string, hostOs: CloudHostTarget['os']): string {
	const cleaned = (remotePath || '/').trim();
	let uriPath: string;
	if (hostOs === 'windows') {
		const fwd = cleaned.replace(/\\/g, '/');
		uriPath = fwd.startsWith('/') ? fwd : `/${fwd}`;
	} else {
		uriPath = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
	}
	return normalizeCloudProjectUriString(vscode.Uri.from({ scheme: CLOUD_PROJECT_SCHEME, authority: alias, path: uriPath }));
}

export function parseOptionalUri(raw: vscode.Uri | string | undefined): vscode.Uri | undefined {
	if (!raw) {
		return undefined;
	}
	if (raw instanceof vscode.Uri) {
		return raw;
	}
	if (typeof raw === 'string' && raw.trim()) {
		try {
			return vscode.Uri.parse(raw);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export function formatRecordProjectLabel(record: RecordEntry): string {
	const project = recordProjectUri(record);
	return record.cloudProjectUri ? `${project.authority}:${project.path || '/'}` : project.fsPath;
}

export function toEngineType(shortOrFull: string): EngineId {
	const normalized = shortOrFull.startsWith('aexus-') ? shortOrFull : `aexus-${shortOrFull}`;
	const found = definitions.find(d => d.type === normalized);
	return found ? found.type : 'aexus-claude';
}

export function toVsCodeOptionGroups(discovered: readonly DiscoveredOptionGroup[], sessionType: string): vscode.ChatSessionProviderOptionGroup[] {
	return discovered.map(group => {
		const iconId = OPTION_GROUP_ICONS[group.id];
		const items: vscode.ChatSessionProviderOptionItem[] = group.items.map(opt => ({
			id: opt.id,
			name: opt.name,
			description: opt.description,
			slashCommand: opt.slashCommand,
			tooltip: opt.tooltip ?? opt.description,
			...(iconId ? { icon: new vscode.ThemeIcon(iconId) } : {}),
		}));
		const selected = items.find(i => i.id === group.selectedId) ?? items[0];
		return {
			id: group.id,
			name: group.name,
			description: group.description,
			icon: iconId ? new vscode.ThemeIcon(iconId) : undefined,
			items,
			selected,
			...(group.id === 'model' ? {
				commands: [{
					command: 'aexus.agents.selectCustomModel',
					title: vscode.l10n.t('Enter Custom Model ID…'),
					tooltip: vscode.l10n.t('Enter any custom model identifier supported by the active engine'),
					arguments: [sessionType],
				}],
			} : {}),
		};
	});
}

export function toSessionOptionsRecord(groups: readonly vscode.ChatSessionProviderOptionGroup[]): Record<string, vscode.ChatSessionProviderOptionItem> {
	const out: Record<string, vscode.ChatSessionProviderOptionItem> = {};
	for (const group of groups) {
		const selected = group.selected ?? group.items[0];
		if (selected) {
			out[group.id] = selected;
		}
	}
	return out;
}

export function toSendOptions(engineType: EngineId, config: SessionConfigState, extra: {
	attachments?: readonly EngineAttachment[];
	onSteerReady?: EngineSendOptions['onSteerReady'];
	onRawOutput?: (delta: string) => void;
	onInterimUsage?: (cumulativeTurnUsage: EngineTurnTokenUsage) => void;
	onContextCompacted?: () => void;
	abortSignal?: AbortSignal;
	timeoutMs?: number;
	onStreamActivity?: () => void;
	onSessionProgress?: EngineSendOptions['onSessionProgress'];
	onWorkProgress?: () => void;
	onWorkPaused?: () => void;
	onExternalWaitStart?: () => void;
	onExternalWaitEnd?: () => void;
}): EngineSendOptions {
	const cfg = withSessionDefaults(engineType, config);
	return {
		model: cfg.model && cfg.model !== 'default' ? cfg.model : undefined,
		thinking: cfg.thinking && cfg.thinking !== 'default' ? cfg.thinking : undefined,
		mode: cfg.mode && cfg.mode !== 'default' ? cfg.mode : undefined,
		permissionMode: cfg.permissionMode && cfg.permissionMode !== 'default' ? cfg.permissionMode : undefined,
		sandboxMode: cfg.sandboxMode && cfg.sandboxMode !== 'default' ? cfg.sandboxMode : undefined,
		webSearch: cfg.webSearch,
		attachments: extra.attachments,
		onSteerReady: extra.onSteerReady,
		onRawOutput: extra.onRawOutput,
		onInterimUsage: extra.onInterimUsage,
		onContextCompacted: extra.onContextCompacted,
		abortSignal: extra.abortSignal,
		timeoutMs: extra.timeoutMs,
		onStreamActivity: extra.onStreamActivity,
		onSessionProgress: extra.onSessionProgress,
		onWorkProgress: extra.onWorkProgress,
		onWorkPaused: extra.onWorkPaused,
		onExternalWaitStart: extra.onExternalWaitStart,
		onExternalWaitEnd: extra.onExternalWaitEnd,
	};
}

export function resolveCompletedTurnUsage(engine: EngineRuntime, sessionId: string, promptText: string, replyText: string, startedAt: number): EngineTurnTokenUsage {
	const reported = engine.consumeLastTurnUsage?.(sessionId);
	if (reported && reported.inputTokens + reported.outputTokens + (reported.cacheReadTokens ?? 0) + (reported.cacheWriteTokens ?? 0) > 0) {
		return reported;
	}
	const inputTokens = estimateTextTokens(promptText);
	const outputTokens = estimateTextTokens(replyText);
	return {
		inputTokens,
		outputTokens,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: inputTokens + outputTokens,
		durationMs: Math.max(0, Date.now() - startedAt),
		...(reported?.model ? { model: reported.model } : {}),
		estimated: true,
	};
}

// Registered commands arrive separately. A typed template may instead be in
// the prompt itself, with a tab or a line break before its arguments.
export function parseSlashRequest(request: Pick<vscode.ChatRequest, 'prompt' | 'command'>) {
	const text = request.prompt.trim();
	const command = request.command?.trim().toLowerCase();
	if (command) { return { command, args: text }; }
	const match = /^\/([\p{L}\p{N}_][\p{L}\p{N}\p{M}_.:-]*)(?=\s|$)/u.exec(text);
	return { command: match?.[1].toLowerCase(), args: match ? text.slice(match[0].length).trim() : text };
}

// Older sends wrote a file list into the prompt, sometimes twice. Only
// restore complete, path-only sections generated by the composer.
export function restoreHistoryAttachments(turn: HistoryEntry): HistoryEntry {
	const files = new Set(turn.files);
	const images = [...(turn.images ?? [])];
	const hasImageData = images.length > 0;
	const text = turn.text.replace(/(?:^|\r?\n\r?\n)(?:Attached files:|附加文件：)\r?\n([^\r\n]+(?:\r?\n[^\r\n]+)*)(?=\r?\n\r?\n|$)/g, (section, lines: string) => {
		const paths = lines.split(/\r?\n/).map(line => line.replace(/^- /, '').trim());
		if (!paths.every(file => path.isAbsolute(file) || path.win32.isAbsolute(file))) { return section; }
		for (const file of paths) {
			if (IMAGE_MIME_BY_EXT[path.extname(file).toLowerCase()]) {
				if (!hasImageData && !images.includes(file)) { images.push(file); }
			} else { files.add(file); }
		}
		return '';
	});
	return { ...turn, text, images, files: [...files] };
}

export async function extractAttachmentsAndRefs(
	references: readonly vscode.ChatPromptReference[],
	cloudTarget?: CloudHostTarget,
	imageDir?: string,
): Promise<{ attachments: EngineAttachment[]; fileLines: string[]; sessionLines: string[] }> {
	const attachments: EngineAttachment[] = [];
	const fileLines: string[] = [];
	const sessionLines: string[] = [];
	const seenPaths = new Set<string>();
	for (const ref of references) {
		if (isChatReferenceBinaryData(ref.value)) {
			const normalizedMime = ref.value.mimeType.trim().toLowerCase().split(';')[0] || 'image/png';
			if (!normalizedMime.startsWith('image/')) {
				continue;
			}
			const materialized = await materializeBinaryImageAttachment(ref.value, imageDir);
			if (!materialized) { throw new Error(vscode.l10n.t('Could not read the attached image. Please attach it again.')); }
			if (seenPaths.has(materialized.filePath)) { continue; }
			seenPaths.add(materialized.filePath);
			attachments.push({ kind: 'image', filePath: materialized.filePath, mimeType: materialized.mimeType, remote: false });
		} else if (ref.value instanceof vscode.Uri) {
			if (ref.value.scheme.startsWith('aexus-') && ENGINE_ALIASES[ref.value.scheme]) {
				// A selected session conveys identity only. No history is read or forwarded.
				const uri = ref.value.toString();
				if (!seenPaths.has(uri)) { sessionLines.push(`${ref.name} (${uri})`); }
				seenPaths.add(uri);
			} else if (ref.value.scheme === CLOUD_PROJECT_SCHEME && !cloudTarget) {
				fileLines.push(ref.value.toString());
			} else if (ref.value.scheme === CLOUD_PROJECT_SCHEME && cloudTarget && normalizeCloudAuthority(ref.value.authority) === cloudTarget.authority) {
				const remotePath = toRemoteNativePath(ref.value.path || '/', cloudTarget.os, cloudTarget.remoteHome);
				if (seenPaths.has(remotePath)) {
					continue;
				}
				seenPaths.add(remotePath);
				const ext = path.posix.extname(ref.value.path || '').toLowerCase();
				const imageMime = IMAGE_MIME_BY_EXT[ext];
				if (imageMime) {
					const resource = ref.value;
					const image = await materializeBinaryImageAttachment({ mimeType: imageMime, data: () => vscode.workspace.fs.readFile(resource) }, imageDir);
					if (!image) { throw new Error(vscode.l10n.t('Could not read the attached image. Please attach it again.')); }
					attachments.push({ kind: 'image', ...image, remote: false });
				} else {
					attachments.push({ kind: 'file', filePath: remotePath, remote: true });
					fileLines.push(remotePath);
				}
			} else if (ref.value.scheme === 'file') {
				const fsPath = ref.value.fsPath;
				if (seenPaths.has(fsPath)) {
					continue;
				}
				seenPaths.add(fsPath);
				const ext = path.extname(fsPath).toLowerCase();
				const imageMime = IMAGE_MIME_BY_EXT[ext];
				if (imageMime) {
					attachments.push({ kind: 'image', filePath: fsPath, mimeType: imageMime, remote: false });
				} else if (!cloudTarget) {
					attachments.push({ kind: 'file', filePath: fsPath, remote: false });
					fileLines.push(fsPath);
				}
			}
		} else if (ref.value instanceof vscode.Location) {
			if (ref.value.uri.scheme === CLOUD_PROJECT_SCHEME && cloudTarget && normalizeCloudAuthority(ref.value.uri.authority) === cloudTarget.authority) {
				const remotePath = toRemoteNativePath(ref.value.uri.path || '/', cloudTarget.os, cloudTarget.remoteHome);
				const locText = `${remotePath}:${ref.value.range.start.line + 1}`;
				attachments.push({ kind: 'file', filePath: remotePath, rangeText: locText, remote: true });
				fileLines.push(locText);
			} else if (ref.value.uri.scheme === 'file' && !cloudTarget) {
				const locText = `${ref.value.uri.fsPath}:${ref.value.range.start.line + 1}`;
				attachments.push({ kind: 'file', filePath: ref.value.uri.fsPath, rangeText: locText, remote: false });
				fileLines.push(locText);
			}
		}
	}
	return { attachments, fileLines, sessionLines };
}

export function buildSlashHelpMarkdown(
	engineName: string,
	cfg: SessionConfigState | undefined,
	commandsList: readonly DiscoveredSlashCommand[],
): string {
	const lines: string[] = [
		`### ${engineName} — Capabilities & Slash Commands`,
		'',
		`- **Model**: \`${cfg?.model || 'default'}\` · **Thinking**: \`${cfg?.thinking || 'default'}\`${cfg?.mode ? ` · **Mode**: \`${cfg.mode}\`` : ''}${cfg?.permissionMode ? ` · **Permissions**: \`${cfg.permissionMode}\`` : ''}${cfg?.sandboxMode ? ` · **Sandbox**: \`${cfg.sandboxMode}\`` : ''}`,
		'',
	];

	const builtins = commandsList.filter(c => c.kind === 'command' && !c.filePath);
	if (builtins.length > 0) {
		lines.push(`#### ${engineName} Slash Commands (${builtins.length})`);
		for (const c of builtins) {
			lines.push(`- \`/${c.name}\` — ${c.description}`);
		}
		lines.push('');
	}

	const customs = commandsList.filter(c => Boolean(c.filePath) || c.kind === 'skill' || c.kind === 'workflow' || c.kind === 'prompt');
	if (customs.length > 0) {
		lines.push(`#### Discovered Skills, Workflows & Custom Commands (${customs.length})`);
		for (const c of customs) {
			lines.push(`- \`/${c.name}\` — ${c.description} *(${c.source})*`);
		}
	}
	return lines.join('\n');
}

export function formatMissingEngineMessage(
	shortEngine: string,
	available: ReadonlyArray<Pick<EngineDefinition, 'id' | 'name' | 'executable'>>,
): string {
	const def = available.find(entry => entry.id === shortEngine);
	const guide = ENGINE_INSTALL_GUIDES[shortEngine];
	const displayName = def?.name ?? shortEngine;
	const installCmd = guide?.installCommand ?? `Install ${displayName} CLI`;
	const cliKey = guide?.cliKey ?? def?.executable ?? shortEngine;
	return vscode.l10n.t('{0} CLI is not installed ({1}). Configure "aexus.ade.cliPaths.{2}" in Settings or install the CLI first.', displayName, installCmd, cliKey);
}

export function formatMissingRemoteEngineMessage(
	shortEngine: string,
	hostAlias: string,
	available: ReadonlyArray<Pick<EngineDefinition, 'id' | 'name' | 'executable'>>,
	probeError?: string,
): string {
	if (probeError) {
		return vscode.l10n.t('Cannot connect to Cloud Host "{0}" via SSH: {1}', hostAlias, probeError);
	}
	const def = available.find(entry => entry.id === shortEngine);
	const guide = ENGINE_INSTALL_GUIDES[shortEngine];
	const displayName = def?.name ?? shortEngine;
	const installCmd = guide?.installCommand ?? `Install ${displayName} CLI`;
	return vscode.l10n.t('{0} CLI is not installed on Cloud Host "{1}" ({2}). Install it on the remote host or configure "aexus.ade.remoteCliPaths".', displayName, hostAlias, installCmd);
}

export function buildMissingEngineMarkdown(
	shortEngine: string,
	available: ReadonlyArray<Pick<EngineDefinition, 'id' | 'name' | 'executable'>>,
): string {
	const def = available.find(entry => entry.id === shortEngine);
	const guide = ENGINE_INSTALL_GUIDES[shortEngine];
	const displayName = def?.name ?? shortEngine;
	const cliKey = guide?.cliKey ?? def?.executable ?? shortEngine;
	const settingsCmdUri = `command:workbench.action.openSettings?${encodeURIComponent(JSON.stringify(['aexus.ade.cliPaths']))}`;
	return [
		`### ${displayName} CLI Not Found`,
		'',
		`**Aexus Code** could not locate the \`${def?.executable ?? shortEngine}\` executable on your \`PATH\` or in \`aexus.ade.cliPaths.${cliKey}\`.`,
		'',
		...(guide ? [`1. **Install CLI**: \`${guide.installCommand}\` ([Documentation](${guide.docsUrl}))`] : []),
		`2. **Or Configure Custom Binary Path**: [Open \`aexus.ade.cliPaths\` in Settings](${settingsCmdUri})`,
		'',
		`_Once installed or configured, send your message again — no restart required._`,
	].join('\n');
}

export function buildMissingRemoteEngineMarkdown(
	shortEngine: string,
	hostAlias: string,
	available: ReadonlyArray<Pick<EngineDefinition, 'id' | 'name' | 'executable'>>,
	probeError?: string,
): string {
	const def = available.find(entry => entry.id === shortEngine);
	const guide = ENGINE_INSTALL_GUIDES[shortEngine];
	const displayName = def?.name ?? shortEngine;
	const manageHostsUri = `command:workbench.action.aexusCloudHosts.manage?${encodeURIComponent(JSON.stringify([hostAlias]))}`;
	const remoteCliSettingsUri = `command:workbench.action.openSettings?${encodeURIComponent(JSON.stringify(['aexus.ade.remoteCliPaths']))}`;
	if (probeError) {
		return [
			`### Cannot Connect to Cloud Host \`${hostAlias}\``,
			'',
			`**Aexus Code** failed to reach \`${hostAlias}\` over SSH to launch **${displayName}** natively on the cloud host:`,
			'',
			'```text',
			probeError,
			'```',
			'',
			`- [Check SSH Settings in Cloud Hosts Manager](${manageHostsUri})`,
			`- Verify passwordless SSH key authentication works non-interactively (\`ssh -o BatchMode=yes ${hostAlias} echo ok\`).`,
			'',
			`_Once SSH connectivity is restored, send your message again._`,
		].join('\n');
	}
	return [
		`### ${displayName} CLI Not Installed on Cloud Host \`${hostAlias}\``,
		'',
		`**Aexus Code** runs Cloud Agents natively on the Cloud Host, but could not find \`${def?.executable ?? shortEngine}\` on \`${hostAlias}\`.`,
		'',
		...(guide ? [`1. **Install on \`${hostAlias}\`**: \`${guide.installCommand}\` ([Documentation](${guide.docsUrl}))`] : []),
		`2. **Or Specify Remote Binary Path**: [Open \`aexus.ade.remoteCliPaths\` in Settings](${remoteCliSettingsUri}) and set \`"${hostAlias}": { "${shortEngine}": "/path/to/${def?.executable ?? shortEngine}" }\``,
		`3. **Manage Cloud Host**: [Open Cloud Hosts Manager](${manageHostsUri})`,
		'',
		`_Once installed or configured on \`${hostAlias}\`, send your message again — no restart required._`,
	].join('\n');
}
