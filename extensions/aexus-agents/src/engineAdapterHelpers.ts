/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as cp from 'node:child_process';
import * as path from 'node:path';
import {
	clampThinkingLevelForModel,
	foldAntigravityModelVariant,
	resolveSupportedThinkingLevelsForModel,
	sortThinkingLevels,
} from './capabilities.ts';

/**
 * Pure, framework-free engine adapter & process-group containment helpers shared by
 * `runtime.ts` and the engine adapters for process termination, effort mapping, and fallback handling.
 */

const innerEngineProcessPids = new WeakMap<cp.ChildProcess, number>();

export function registerSpawnedEngineChildForTracking(child: cp.ChildProcess): void {
	child.on('message', (msg: unknown) => {
		if (msg && typeof msg === 'object' && (msg as { type?: unknown }).type === 'spawned') {
			const pid = (msg as { pid?: unknown }).pid;
			if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
				innerEngineProcessPids.set(child, pid);
			}
		}
	});
}

function killPosixGroupBestEffort(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
		return;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
			return;
		}
	}
	try {
		process.kill(pid, signal);
	} catch { /* already exited */ }
}

/**
 * Terminates an `engineProcess.js` supervisor.
 * When `options.killTree === false` (used on `interruptTurn` / `steer` / UI Stop), signals ONLY the
 * immediate engine CLI PID without obliterating detached background training/compilation subtrees.
 * When `options.killTree !== false` (used on `disposeAgentRuntime` / session delete), terminates the entire PGID.
 */
export function stopSpawnedEngineProcess(
	child: cp.ChildProcess,
	signal: NodeJS.Signals = 'SIGTERM',
	options?: { readonly killTree?: boolean },
): void {
	const killTree = options?.killTree !== false;
	try {
		if (process.platform !== 'win32') {
			const innerPid = innerEngineProcessPids.get(child);
			if (!killTree) {
				if (child.connected) {
					try {
						child.send({ type: 'terminate', signal, killTree: false });
						if (innerPid) {
							try { process.kill(innerPid, signal); } catch { /* already exited */ }
						}
						return;
					} catch { /* fall through to direct PID signal */ }
				}
				if (innerPid) {
					try { process.kill(innerPid, signal); } catch { /* already exited */ }
					return;
				}
				if (child.pid) {
					try { process.kill(child.pid, signal); } catch { /* already exited */ }
				}
				return;
			}
			if (innerPid) {
				killPosixGroupBestEffort(innerPid, signal);
			}
			if (signal === 'SIGKILL') {
				if (child.connected) {
					try { child.send({ type: 'terminate', signal: 'SIGKILL', killTree: true }); } catch { /* ignore */ }
				}
				if (innerPid || !child.connected) {
					if (child.pid) {
						killPosixGroupBestEffort(child.pid, 'SIGKILL');
					}
				} else if (child.pid) {
					const wrapperPid = child.pid;
					const reapTimer = setTimeout(() => {
						const lateInnerPid = innerEngineProcessPids.get(child);
						if (lateInnerPid) {
							killPosixGroupBestEffort(lateInnerPid, 'SIGKILL');
						}
						killPosixGroupBestEffort(wrapperPid, 'SIGKILL');
					}, 80);
					reapTimer.unref?.();
				}
				return;
			}
			if (child.connected) {
				try {
					child.send({ type: 'terminate', signal, killTree: true });
					return;
				} catch { /* fall through to PGID signal */ }
			}
			if (child.pid) {
				killPosixGroupBestEffort(child.pid, signal);
				return;
			}
		}
		if (process.platform === 'win32') {
			if (!killTree && child.pid) {
				if (child.connected) {
					try {
						child.send({ type: 'terminate', signal, killTree: false });
						return;
					} catch { /* fall through */ }
				}
				try { child.kill(signal); } catch { /* ignore */ }
				return;
			}
			if (child.connected && signal !== 'SIGKILL') {
				try {
					child.send({ type: 'terminate', signal, killTree: true });
					return;
				} catch { /* fall through to taskkill */ }
			}
			if (child.pid) {
				const taskkill = cp.spawn(
					path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
					['/PID', String(child.pid), '/T', '/F'],
					{ windowsHide: true, stdio: 'ignore' },
				);
				taskkill.unref?.();
				taskkill.on('error', () => {
					try { child.kill(signal); } catch { /* ignore */ }
				});
				return;
			}
		}
		if (child.connected) {
			child.disconnect();
		} else {
			child.kill(signal);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
			throw error;
		}
	}
}

export function truncateToolPreview(raw: string, maxChars = 240): string {
	const compact = raw.replace(/\s+/g, ' ').trim();
	return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars)}… [truncated]`;
}

/**
 * Redacts API keys, Bearer tokens, ADE session tokens, and inline credentials from engine error strings
 * before surfacing diagnostics to chat streams or session logs.
 */
export function sanitizeSensitiveErrorText(raw: string): string {
	if (!raw) {
		return '';
	}
	return raw
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
		.replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]')
		.replace(/\bades1\.[A-Za-z0-9._-]{6,}\b/g, '[REDACTED]')
		.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]')
		.replace(/("(?:api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|secret|password)"\s*:\s*")([^"]+)(")/gi, '$1[REDACTED]$3')
		.replace(/\b((?:api[_-]?key|access[_-]?token|authorization|secret|token)\s*[=:]\s*)(['"]?)([^\s"',;}{]{8,})\2/gi, '$1$2[REDACTED]$2');
}

export function isBlockingClaudeTool(block: { name?: string; input?: unknown }): boolean {
	const input = block.input as { block?: boolean; run_in_background?: boolean } | undefined;
	return block.name === 'AskUserQuestion' || block.name === 'ExitPlanMode'
		|| (block.name === 'TaskOutput' && input?.block !== false)
		|| ((block.name === 'Agent' || block.name === 'Task') && !input?.run_in_background);
}

export function isOversizedClaudeUserEchoLine(line: string, minChars = 65_536): boolean {
	if (line.length < minChars) {
		return false;
	}
	return /^\s*\{\s*"type"\s*:\s*"user"/.test(line.slice(0, 128));
}

export function mapClaudeThinkingTokens(
	thinking?: string,
	model?: string,
	thinkingLevelsByModel?: Readonly<Record<string, readonly string[]>>,
): string | undefined {
	const raw = thinking?.trim().toLowerCase();
	if (!raw || raw === 'default') {
		return undefined;
	}
	let effective: string | undefined = raw;
	if (model?.trim() && model.trim().toLowerCase() !== 'default') {
		const supported = resolveSupportedThinkingLevelsForModel('aexus-claude', model, thinkingLevelsByModel);
		if (supported.length === 0) {
			return undefined;
		}
		if (raw !== 'off' && raw !== 'none') {
			effective = clampThinkingLevelForModel(raw, supported);
		}
	}
	switch (effective) {
		case 'off':
		case 'none':
			return '0';
		case 'low':
		case 'minimal':
			return '4096';
		case 'medium':
			return '10000';
		case 'high':
			return '31999';
		case 'xhigh':
		case 'extra-high':
			return '48000';
		case 'max':
			return '64000';
		default:
			return undefined;
	}
}

export function mapClaudeEffortArg(
	thinking?: string,
	model?: string,
	thinkingLevelsByModel?: Readonly<Record<string, readonly string[]>>,
): string | undefined {
	const raw = thinking?.trim().toLowerCase();
	if (!raw || raw === 'default') {
		return undefined;
	}
	let effective: string | undefined = raw;
	if (model?.trim() && model.trim().toLowerCase() !== 'default') {
		const supported = resolveSupportedThinkingLevelsForModel('aexus-claude', model, thinkingLevelsByModel);
		if (supported.length === 0) {
			return undefined;
		}
		if (raw === 'off' || raw === 'none') {
			return undefined;
		}
		effective = clampThinkingLevelForModel(raw, supported);
	}
	switch (effective) {
		case 'minimal':
		case 'low':
			return 'low';
		case 'medium':
			return 'medium';
		case 'high':
		case 'xhigh':
		case 'extra-high':
			return 'high';
		case 'max':
			return 'max';
		default:
			return undefined;
	}
}

export function isClaudeEffortRejectedError(message: string): boolean {
	return /(?:unknown|invalid|unsupported|unrecognized)[ _-]*(?:option|argument|flag|value)?[^\n]*(?:--effort|\beffort\b)|--effort[^\n]*(?:not supported|invalid|unknown)/i.test(message);
}

export function mapCodexReasoningEffort(
	thinking?: string,
	model?: string,
	thinkingLevelsByModel?: Readonly<Record<string, readonly string[]>>,
): string | undefined {
	const raw = thinking?.trim().toLowerCase();
	if (!raw || raw === 'default') {
		return undefined;
	}
	let candidate: string | undefined;
	switch (raw) {
		case 'minimal':
			candidate = 'minimal';
			break;
		case 'low':
			candidate = 'low';
			break;
		case 'medium':
			candidate = 'medium';
			break;
		case 'high':
			candidate = 'high';
			break;
		case 'xhigh':
		case 'extra-high':
			candidate = 'xhigh';
			break;
		case 'max':
			candidate = 'max';
			break;
		case 'ultra':
			candidate = 'ultra';
			break;
		case 'off':
		case 'none':
			candidate = 'minimal';
			break;
		default:
			return undefined;
	}
	if (model?.trim() && model.trim().toLowerCase() !== 'default') {
		const supported = resolveSupportedThinkingLevelsForModel('aexus-codex', model, thinkingLevelsByModel);
		return clampThinkingLevelForModel(candidate, supported);
	}
	return candidate;
}

const PI_RUNTIME_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);

export function resolvePiThinkingLevelForModel(
	thinking: string | undefined,
	model?: string,
	thinkingLevelsByModel?: Readonly<Record<string, readonly string[]>>,
): string | undefined {
	const raw = thinking?.trim().toLowerCase();
	if (!raw || raw === 'default') {
		return undefined;
	}
	const normalized = raw === 'max' || raw === 'extra-high'
		? 'xhigh'
		: raw === 'none'
			? 'off'
			: raw;
	if (model?.trim() && model.trim().toLowerCase() !== 'default') {
		const supported = resolveSupportedThinkingLevelsForModel('aexus-pi', model, thinkingLevelsByModel);
		const clamped = clampThinkingLevelForModel(normalized, supported);
		return clamped && PI_RUNTIME_THINKING_LEVELS.has(clamped) ? clamped : undefined;
	}
	return PI_RUNTIME_THINKING_LEVELS.has(normalized) ? normalized : undefined;
}

export interface AntigravityResolvedModelId {
	readonly baseModelId: string;
	readonly wireModelId: string;
	readonly effectiveThinking?: string;
	readonly clampedFrom?: string;
}

/**
 * Safely resolves an Antigravity `(model, thinking)` request to a valid wire model ID and clamped thinking tier.
 * Never constructs nonexistent suffixed variants such as `gemini-4-carbon-xhigh`; instead steps down cleanly
 * (e.g. `gemini-4-carbon + xhigh` -> `gemini-4-carbon-high`, `gpt-oss-120b + xhigh` -> `gpt-oss-120b-medium`,
 * `gemini-pro-orchestrator + high` -> `gemini-pro-orchestrator` with `effectiveThinking: undefined`).
 */
export function resolveAntigravityModelId(
	requestedModel: string | undefined,
	requestedThinking?: string,
	options?: {
		readonly availableConfigValues?: ReadonlySet<string> | readonly string[];
		readonly thinkingLevelsByModel?: Readonly<Record<string, readonly string[]>>;
	},
): AntigravityResolvedModelId {
	const rawModel = (requestedModel ?? '').trim();
	if (!rawModel || rawModel.toLowerCase() === 'default') {
		return {
			baseModelId: rawModel || 'default',
			wireModelId: rawModel || 'default',
		};
	}
	const folded = foldAntigravityModelVariant(rawModel);
	const baseModelId = folded.id;
	const rawThinking = (requestedThinking && requestedThinking.trim().toLowerCase() !== 'default'
		? requestedThinking.trim().toLowerCase()
		: folded.thinkingLevel);

	const configList = options?.availableConfigValues
		? (Array.isArray(options.availableConfigValues) ? options.availableConfigValues : [...options.availableConfigValues])
		: [];
	const lowerToRawConfig = new Map<string, string>();
	for (const val of configList) {
		lowerToRawConfig.set(val.toLowerCase(), val);
	}

	const probedVariantsForBase = new Set<string>();
	let hasExactUnsuffixedInConfig = false;
	const lowerBase = baseModelId.toLowerCase();
	for (const val of configList) {
		const f = foldAntigravityModelVariant(val);
		if (f.id.toLowerCase() === lowerBase) {
			if (f.thinkingLevel) {
				probedVariantsForBase.add(f.thinkingLevel);
			} else {
				hasExactUnsuffixedInConfig = true;
			}
		}
	}

	let supported: readonly string[];
	if (probedVariantsForBase.size > 0 || hasExactUnsuffixedInConfig) {
		supported = sortThinkingLevels(probedVariantsForBase);
	} else {
		supported = resolveSupportedThinkingLevelsForModel('aexus-antigravity', baseModelId, options?.thinkingLevelsByModel);
	}

	const effectiveThinking = rawThinking ? clampThinkingLevelForModel(rawThinking, supported) : undefined;
	const clampedFrom = rawThinking && effectiveThinking !== rawThinking ? rawThinking : undefined;

	let wireModelId = baseModelId;
	if (effectiveThinking) {
		const suffixedCandidate = `${baseModelId}-${effectiveThinking}`;
		const exactSuffixed = lowerToRawConfig.get(suffixedCandidate.toLowerCase());
		if (exactSuffixed) {
			wireModelId = exactSuffixed;
		} else if (hasExactUnsuffixedInConfig) {
			wireModelId = lowerToRawConfig.get(lowerBase) ?? baseModelId;
		} else {
			wireModelId = suffixedCandidate;
		}
	} else if (hasExactUnsuffixedInConfig) {
		wireModelId = lowerToRawConfig.get(lowerBase) ?? baseModelId;
	} else if (probedVariantsForBase.size > 0) {
		const fallbackTier = ['medium', 'high', 'low', 'xhigh'].find(t => probedVariantsForBase.has(t));
		if (fallbackTier) {
			wireModelId = lowerToRawConfig.get(`${lowerBase}-${fallbackTier}`) ?? `${baseModelId}-${fallbackTier}`;
		}
	}

	return {
		baseModelId,
		wireModelId,
		...(effectiveThinking ? { effectiveThinking } : {}),
		...(clampedFrom ? { clampedFrom } : {}),
	};
}

/**
 * Resolves and safely clamps a thinking level for ACP engines (`antigravity`, `dsh`, `cline`) before calling
 * `session/set_config_option` for `thought_level` or `reasoning_effort`.
 */
export function resolveAcpThinkingForModel(
	acpEngineId: string,
	modelId: string | undefined,
	requestedThinking: string | undefined,
	options?: {
		readonly thinkingLevelsByModel?: Readonly<Record<string, readonly string[]>>;
		readonly availableConfigLevels?: ReadonlySet<string> | readonly string[];
	},
): string | undefined {
	const raw = requestedThinking?.trim().toLowerCase();
	if (!raw || raw === 'default') {
		return undefined;
	}
	const engineKey = acpEngineId.startsWith('aexus-') ? acpEngineId : `aexus-${acpEngineId}`;
	let supported = [...resolveSupportedThinkingLevelsForModel(engineKey, modelId, options?.thinkingLevelsByModel)];
	if (supported.length === 0) {
		return undefined;
	}
	if (options?.availableConfigLevels) {
		const avail = sortThinkingLevels(options.availableConfigLevels);
		if (avail.length > 0) {
			const availSet = new Set(avail);
			const intersected = supported.filter(lvl => availSet.has(lvl));
			if (intersected.length > 0) {
				supported = intersected;
			} else {
				supported = avail;
			}
		}
	}
	return clampThinkingLevelForModel(raw, supported);
}

export interface CodexTurnAttemptSpec {
	readonly model?: string;
	readonly effort?: string;
	readonly pinDefaultModel?: boolean;
}

function lowerCodexEffortLadder(mappedEffort: string | undefined): string[] {
	switch (mappedEffort) {
		case 'ultra':
			return ['max', 'xhigh', 'high'];
		case 'max':
			return ['xhigh', 'high'];
		case 'xhigh':
			return ['high'];
		default:
			return [];
	}
}

export function planCodexTurnFallbacks(
	requestedModel: string | undefined,
	mappedEffort: string | undefined,
	defaultModel: string | undefined,
	errorMessage: string,
): CodexTurnAttemptSpec[] {
	const modelExplicitlyMissing = /model_not_found|unknown[ _-]*model|model.*does not exist/i.test(errorMessage);
	const nonFallbackAuthOrRuntimeError = /\b(?:api[_ -]?key|auth(?:entication|orization)?|credential|token|rate[_ -]?limit|quota|billing|network|socket|timeout|timed out|permission|sandbox|cwd|directory|thread[ _-]*not[ _-]*found)\b/i.test(errorMessage);
	const effortRelated = /\beffort\b|reasoning[ _-]*effort/i.test(errorMessage)
		|| (!nonFallbackAuthOrRuntimeError && /not supported|invalid|unsupported|unknown[ _-]*(?:parameter|field|option|value)/i.test(errorMessage));
	if (!modelExplicitlyMissing && !effortRelated) {
		return [];
	}

	const attempts: CodexTurnAttemptSpec[] = [];
	const pushUnique = (spec: CodexTurnAttemptSpec) => {
		if (spec.model === requestedModel && spec.effort === mappedEffort) {
			return;
		}
		if (!attempts.some(a => a.model === spec.model && a.effort === spec.effort)) {
			attempts.push(spec);
		}
	};

	const ladder = lowerCodexEffortLadder(mappedEffort);
	const fallbackSafeEffort = ladder.length > 0 ? 'high' : mappedEffort;

	if (!modelExplicitlyMissing && requestedModel && mappedEffort) {
		for (const nextEffort of ladder) {
			pushUnique({ model: requestedModel, effort: nextEffort });
		}
		pushUnique({ model: requestedModel, effort: undefined });
	}
	if (mappedEffort && !requestedModel) {
		for (const nextEffort of ladder) {
			pushUnique({ model: undefined, effort: nextEffort });
		}
		pushUnique({ model: undefined, effort: undefined });
	}
	if (defaultModel && defaultModel !== requestedModel) {
		if (mappedEffort && !modelExplicitlyMissing) {
			pushUnique({ model: defaultModel, effort: fallbackSafeEffort, pinDefaultModel: true });
		}
		pushUnique({ model: defaultModel, effort: undefined, pinDefaultModel: true });
	} else if (requestedModel && modelExplicitlyMissing) {
		pushUnique({ model: undefined, effort: fallbackSafeEffort });
		pushUnique({ model: undefined, effort: undefined });
	}

	return attempts;
}
