/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { OperatingSystem } from '../../../../base/common/platform.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import {
	ADE_OS_ICON_LABELS,
	AdeCloudHostOs,
	AdeOsIconKind,
	AEXUS_SSH_SCHEME,
	resolveAdeOsIconKind,
} from '../../../../platform/ade/common/adeCloudHosts.js';
import { TerminalCapability } from '../../../../platform/terminal/common/capabilities/capabilities.js';
import { renderAdeOsIcon, resolveLocalOsIconKind } from '../../../browser/adeOsIcon.js';
import { ITerminalInstance } from './terminal.js';

const STANDARD_TERMINAL_ICON_IDS = new Set([
	'terminal',
	'remote',
	'terminal-bash',
	'terminal-cmd',
	'terminal-powershell',
	'terminal-linux',
	'terminal-ubuntu',
	'terminal-debian',
	'terminal-tmux',
]);

const SSH_OPTIONS_WITH_VALUE = new Set([
	'-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J',
	'-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w',
]);

export interface ITerminalCloudHostOsMeta {
	readonly alias?: string;
	readonly name?: string;
	readonly os?: AdeCloudHostOs;
	readonly distribution?: string;
	readonly hint?: string;
}

export type TerminalCloudHostOsLookup = (hostOrAuthority: string) => ITerminalCloudHostOsMeta | undefined;

let activeCloudHostLookup: TerminalCloudHostOsLookup | undefined;
const metadataChangeListeners = new Set<() => void>();

export function registerTerminalCloudHostOsLookup(lookup: TerminalCloudHostOsLookup): IDisposable {
	activeCloudHostLookup = lookup;
	return toDisposable(() => {
		if (activeCloudHostLookup === lookup) {
			activeCloudHostLookup = undefined;
		}
	});
}

export function notifyTerminalCloudHostOsMetadataChanged(): void {
	for (const listener of [...metadataChangeListeners]) {
		listener();
	}
}

export function onDidChangeTerminalOsMetadata(listener: () => void): IDisposable {
	metadataChangeListeners.add(listener);
	return toDisposable(() => {
		metadataChangeListeners.delete(listener);
	});
}

function isSshExecutable(executable: string | undefined): boolean {
	if (!executable) {
		return false;
	}
	return /^(?:.*[\\/])?ssh(?:\.exe)?$/i.test(executable.trim());
}

function stripSshUserAndPort(raw: string): string {
	let cleaned = raw.trim().replace(/^['"]+|['"]+$/g, '');
	if (cleaned.toLowerCase().startsWith('ssh://')) {
		cleaned = cleaned.slice('ssh://'.length);
		const slashIdx = cleaned.indexOf('/');
		if (slashIdx >= 0) {
			cleaned = cleaned.slice(0, slashIdx);
		}
	}
	const atIdx = cleaned.lastIndexOf('@');
	if (atIdx >= 0) {
		cleaned = cleaned.slice(atIdx + 1);
	}
	if (cleaned.startsWith('[')) {
		const bracketEnd = cleaned.indexOf(']');
		if (bracketEnd > 0) {
			return cleaned.slice(0, bracketEnd + 1);
		}
	}
	const colonIdx = cleaned.indexOf(':');
	if (colonIdx > 0 && /^\d+$/.test(cleaned.slice(colonIdx + 1))) {
		cleaned = cleaned.slice(0, colonIdx);
	}
	return cleaned.trim();
}

function splitCommandWords(raw: string): string[] {
	const tokens: string[] = [];
	const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(raw)) !== null) {
		tokens.push(m[1] ?? m[2] ?? m[3]);
	}
	return tokens;
}

export function extractSshTargetFromCommand(executable: string | undefined, args: string[] | string | undefined): string | undefined {
	if (!isSshExecutable(executable) || !args) {
		return undefined;
	}
	const tokens = Array.isArray(args) ? args : splitCommandWords(args);
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]?.trim();
		if (!token) {
			continue;
		}
		if (token === '--') {
			const next = tokens[i + 1]?.trim();
			return next ? (stripSshUserAndPort(next) || undefined) : undefined;
		}
		if (token.startsWith('-')) {
			if (SSH_OPTIONS_WITH_VALUE.has(token) || /^-[46AaCfGgKkMNnqsTtVvXxYy]+[BbcDEeFIiJLlmOopQRSWw]$/.test(token)) {
				i++;
			}
			continue;
		}
		return stripSshUserAndPort(token) || undefined;
	}
	return undefined;
}

function extractSshAuthorityFromCwd(cwd: string | URI | undefined): string | undefined {
	if (!cwd) {
		return undefined;
	}
	if (URI.isUri(cwd)) {
		return cwd.scheme === AEXUS_SSH_SCHEME && cwd.authority ? cwd.authority : undefined;
	}
	if (typeof cwd === 'string' && cwd.startsWith(`${AEXUS_SSH_SCHEME}://`)) {
		try {
			const parsed = URI.parse(cwd);
			return parsed.authority || undefined;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function extractRemoteAuthorityHost(remoteAuthority: string | undefined): string | undefined {
	if (!remoteAuthority) {
		return undefined;
	}
	const plusIdx = remoteAuthority.indexOf('+');
	const rawHost = plusIdx >= 0 ? remoteAuthority.slice(plusIdx + 1) : remoteAuthority;
	if (!rawHost) {
		return undefined;
	}
	try {
		return stripSshUserAndPort(decodeURIComponent(rawHost)) || undefined;
	} catch {
		return stripSshUserAndPort(rawHost) || undefined;
	}
}

function extractDotSeparatedHost(text: string | undefined): string | undefined {
	if (!text) {
		return undefined;
	}
	const sep = ' · ';
	const idx = text.lastIndexOf(sep);
	if (idx < 0) {
		return undefined;
	}
	const tail = text.slice(idx + sep.length).trim();
	if (!tail || tail.toLowerCase() === 'local' || tail === '本地') {
		return undefined;
	}
	return tail;
}

const AUTHORITATIVE_NON_KALI_DISTRO_RE = /(?:ubuntu|debian|arch|fedora|centos|rhel|rocky|alma|alpine|opensuse|suse|gentoo|nixos)/i;

export function isAuthoritativeNonKaliDistribution(distribution: string | undefined): boolean {
	if (!distribution) {
		return false;
	}
	return AUTHORITATIVE_NON_KALI_DISTRO_RE.test(distribution) && !/kali/i.test(distribution);
}

function stripProjectPrefixFromTitle(text: string | undefined): string | undefined {
	if (!text || !text.includes(' · ')) {
		return undefined;
	}
	return extractDotSeparatedHost(text);
}

function extractHostFromSshForegroundTitle(text: string | undefined): string | undefined {
	if (!text) {
		return undefined;
	}
	const trimmed = text.trim();
	if (/^ssh\s+/i.test(trimmed)) {
		const fromCmd = extractSshTargetFromCommand('ssh', trimmed.replace(/^ssh\s+/i, ''));
		if (fromCmd) {
			return fromCmd;
		}
	}
	const userAtHost = /(?:^|\s)[^@\s]+@([A-Za-z0-9._-]+)(?:[:\s~\/]|$)/.exec(trimmed);
	if (userAtHost?.[1]) {
		return stripSshUserAndPort(userAtHost[1]) || undefined;
	}
	return undefined;
}

function lookupCloudHost(candidates: readonly (string | undefined)[]): ITerminalCloudHostOsMeta | undefined {
	if (!activeCloudHostLookup) {
		return undefined;
	}
	for (const raw of candidates) {
		const key = raw?.trim();
		if (!key) {
			continue;
		}
		const found = activeCloudHostLookup(key);
		if (found) {
			return found;
		}
	}
	return undefined;
}

function mapOperatingSystemToAdeOs(os: OperatingSystem | undefined): AdeCloudHostOs | undefined {
	switch (os) {
		case OperatingSystem.Windows:
			return 'windows';
		case OperatingSystem.Macintosh:
			return 'macos';
		case OperatingSystem.Linux:
			return 'linux';
		default:
			return undefined;
	}
}

interface IResolvedTerminalHostContext {
	readonly isRemote: boolean;
	readonly displayHost?: string;
	readonly effectiveOs?: AdeCloudHostOs;
	readonly distribution?: string;
	readonly hint: string;
}

function inspectTerminalHostContext(instance: ITerminalInstance): IResolvedTerminalHostContext {
	const cfg = instance.shellLaunchConfig ?? {};
	const attach = cfg.attachPersistentProcess;
	const sshTargetFromArgs = extractSshTargetFromCommand(cfg.executable, cfg.args)
		?? extractSshTargetFromCommand(attach?.executable, attach?.args);
	const isSshExec = Boolean(sshTargetFromArgs || isSshExecutable(cfg.executable) || isSshExecutable(attach?.executable));
	const sshAuthorityFromCwd = extractSshAuthorityFromCwd(cfg.cwd) ?? extractSshAuthorityFromCwd(attach?.cwd);
	const remoteAuthorityHost = extractRemoteAuthorityHost(instance.remoteAuthority);
	const executingCmd = instance.capabilities?.get?.(TerminalCapability.CommandDetection)?.executingCommand;
	const executingTokens = executingCmd ? splitCommandWords(executingCmd.trim()) : [];
	let execIdx = 0;
	while (execIdx < executingTokens.length && (executingTokens[execIdx] === 'env' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(executingTokens[execIdx]))) {
		execIdx++;
	}
	const executingBin = executingTokens[execIdx];
	const isExecutingSsh = isSshExecutable(executingBin);
	const sshTargetFromExecCmd = isExecutingSsh
		? extractSshTargetFromCommand(executingBin, executingTokens.slice(execIdx + 1))
		: undefined;
	const isSshProcess = isSshExecutable(instance.processName) || isExecutingSsh;
	const sshTargetFromTitle = isSshProcess
		? (sshTargetFromExecCmd ?? extractHostFromSshForegroundTitle(instance.sequence) ?? extractHostFromSshForegroundTitle(instance.title))
		: undefined;
	const effectiveIcon = instance.icon ?? cfg.icon ?? attach?.icon;
	const isRemoteIcon = Boolean(effectiveIcon && ThemeIcon.isThemeIcon(effectiveIcon) && effectiveIcon.id === 'remote');
	const dotHost = extractDotSeparatedHost(cfg.name)
		?? extractDotSeparatedHost(attach?.title)
		?? extractDotSeparatedHost(instance.staticTitle)
		?? extractDotSeparatedHost(instance.title);
	const cloudMetaFromDotHost = (isRemoteIcon || Boolean(sshAuthorityFromCwd || cfg.isRemotePty || attach?.isRemotePty || isSshExec)) && dotHost
		? lookupCloudHost([dotHost])
		: undefined;

	const isDedicatedRemoteLaunch = Boolean(
		cfg.hostOs
		|| attach?.hostOs
		|| cfg.hostDistribution
		|| attach?.hostDistribution
		|| cfg.isRemotePty
		|| attach?.isRemotePty
		|| cfg.hostLabel
		|| attach?.hostLabel
		|| isSshExec
		|| sshAuthorityFromCwd
		|| isRemoteIcon
		|| instance.hasRemoteAuthority
		|| remoteAuthorityHost
		|| cloudMetaFromDotHost,
	);

	const isRemote = Boolean(isDedicatedRemoteLaunch || isSshProcess);

	if (!isRemote) {
		return {
			isRemote: false,
			hint: '',
		};
	}

	const cloudMeta = isDedicatedRemoteLaunch
		? (lookupCloudHost([
			cfg.hostLabel,
			attach?.hostLabel,
			sshTargetFromArgs,
			sshAuthorityFromCwd,
			remoteAuthorityHost,
			sshTargetFromTitle,
			dotHost,
		]) ?? cloudMetaFromDotHost)
		: lookupCloudHost([sshTargetFromTitle]);

	const explicitOs = cfg.hostOs ?? attach?.hostOs;
	const remoteBackendOs = (instance.hasRemoteAuthority || Boolean(instance.remoteAuthority))
		? mapOperatingSystemToAdeOs(instance.os)
		: undefined;
	const effectiveOs: AdeCloudHostOs | undefined = (explicitOs === 'windows' || explicitOs === 'macos')
		? explicitOs
		: (cloudMeta?.os ?? explicitOs ?? remoteBackendOs);

	const distribution = [cfg.hostDistribution, attach?.hostDistribution, cloudMeta?.distribution]
		.filter((part): part is string => Boolean(part && part.trim()))
		.join(' ');
	const hint = (isDedicatedRemoteLaunch
		? [
			cfg.hostLabel,
			attach?.hostLabel,
			cloudMeta?.alias,
			cloudMeta?.name,
			cloudMeta?.hint,
			sshTargetFromArgs,
			sshAuthorityFromCwd,
			remoteAuthorityHost,
			sshTargetFromTitle,
			dotHost,
			stripProjectPrefixFromTitle(cfg.name),
			stripProjectPrefixFromTitle(attach?.title),
			stripProjectPrefixFromTitle(instance.title),
		]
		: [
			cloudMeta?.alias,
			cloudMeta?.name,
			cloudMeta?.hint,
			sshTargetFromTitle,
		]
	).filter((part): part is string => Boolean(part && part.trim())).join(' ');

	const displayHost = isDedicatedRemoteLaunch
		? (cfg.hostLabel
			|| attach?.hostLabel
			|| cloudMeta?.alias
			|| sshTargetFromArgs
			|| sshAuthorityFromCwd
			|| remoteAuthorityHost
			|| sshTargetFromTitle
			|| dotHost)
		: (cloudMeta?.alias || sshTargetFromTitle);

	return {
		isRemote: true,
		displayHost,
		effectiveOs,
		distribution: distribution || undefined,
		hint,
	};
}

export function shouldShowTerminalOsIcon(instance: ITerminalInstance): boolean {
	const effectiveIcon = instance.icon ?? instance.shellLaunchConfig?.attachPersistentProcess?.icon;
	if (!effectiveIcon) {
		return true;
	}
	if (ThemeIcon.isThemeIcon(effectiveIcon)) {
		return STANDARD_TERMINAL_ICON_IDS.has(effectiveIcon.id);
	}
	return false;
}

export function resolveTerminalOsIconKind(instance: ITerminalInstance): AdeOsIconKind {
	const ctx = inspectTerminalHostContext(instance);
	if (ctx.isRemote) {
		return resolveAdeOsIconKind({
			os: ctx.effectiveOs,
			distribution: ctx.distribution,
			hint: isAuthoritativeNonKaliDistribution(ctx.distribution) ? undefined : ctx.hint,
		});
	}
	const instanceBackendOs = mapOperatingSystemToAdeOs(instance.os);
	if (instanceBackendOs === 'windows') {
		return 'windows';
	}
	if (instanceBackendOs === 'macos') {
		return 'macos';
	}
	if (instanceBackendOs === 'linux') {
		return resolveAdeOsIconKind({ os: 'linux' });
	}
	return resolveLocalOsIconKind();
}

export function getTerminalOsTooltip(instance: ITerminalInstance, kind: AdeOsIconKind): string {
	const osLabel = ADE_OS_ICON_LABELS[kind];
	const ctx = inspectTerminalHostContext(instance);
	const host = instance.shellLaunchConfig?.hostLabel ?? ctx.displayHost;
	return host ? `${osLabel} · ${host}` : osLabel;
}

export function renderTerminalOsIcon(container: HTMLElement, kind: AdeOsIconKind, tooltip?: string, baseClass: string = 'terminal-os-icon'): void {
	renderAdeOsIcon(container, kind, {
		baseClass,
		prefix: 'terminal-os',
		tooltip,
	});
}
