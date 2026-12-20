/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CloudHostTarget } from './cloudTransport';

type PlanQuotaEngine = 'codex' | 'antigravity';

export interface PlanQuotaWindow {
	readonly group?: string;
	readonly windowMinutes: number;
	readonly remainingPercent: number;
	/** Unix milliseconds, when the provider reports a reset. */
	readonly resetsAt?: number;
}

export interface PlanQuota {
	readonly plan?: string;
	readonly windows: readonly PlanQuotaWindow[];
}

interface CodexWindow {
	usedPercent: number;
	windowDurationMins: number;
	resetsAt?: number | null;
}

interface CodexLimits {
	limitId?: string | null;
	limitName?: string | null;
	planType?: string | null;
	primary?: CodexWindow | null;
	secondary?: CodexWindow | null;
}

interface CodexResponse {
	rateLimits?: CodexLimits;
	rateLimitsByLimitId?: Record<string, CodexLimits> | null;
}

export function parseCodexPlanQuota(data: CodexResponse): PlanQuota | undefined {
	// The legacy single bucket duplicates the default entry in the multi-bucket response.
	const entries = Object.entries(data.rateLimitsByLimitId ?? {});
	if (!entries.length && data.rateLimits) {
		entries.push([data.rateLimits.limitId || 'codex', data.rateLimits]);
	}
	const windows: PlanQuotaWindow[] = [];
	for (const [id, limits] of entries) {
		const group = limits.limitName || (id === 'codex' ? undefined : id);
		for (const window of [limits.primary, limits.secondary]) {
			if (!window) { continue; }
			const { usedPercent, windowDurationMins, resetsAt } = window;
			if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 || !Number.isFinite(windowDurationMins) || windowDurationMins <= 0) { continue; }
			windows.push({
				group, windowMinutes: windowDurationMins, remainingPercent: 100 - usedPercent,
				resetsAt: resetsAt && Number.isFinite(resetsAt) ? resetsAt * 1000 : undefined,
			});
		}
	}
	const plan = data.rateLimits?.planType ?? entries[0]?.[1].planType ?? undefined;
	return windows.length ? { plan, windows } : undefined;
}

interface AgyGroup {
	name: string;
	buckets: { window: string; remaining_fraction: number; reset_time?: string }[];
}

interface AgyResponse {
	status?: string;
	command?: { name: string; data?: { groups?: AgyGroup[] } };
}

export function parseAntigravityPlanQuota(data: AgyResponse): PlanQuota | undefined {
	if (data.status !== 'SUCCESS' || data.command?.name !== 'usage') { return undefined; }
	const windows: PlanQuotaWindow[] = [];
	for (const group of data.command.data?.groups ?? []) {
		for (const bucket of group.buckets) {
			const windowMinutes = bucket.window === 'weekly' ? 7 * 24 * 60 : bucket.window === '5h' ? 300 : undefined;
			const remaining = bucket.remaining_fraction;
			if (!windowMinutes || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) { continue; }
			const resetsAt = Date.parse(bucket.reset_time ?? '');
			windows.push({
				group: group.name, windowMinutes, remainingPercent: remaining * 100,
				resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined,
			});
		}
	}
	return windows.length ? { windows } : undefined;
}

async function queryPlanQuota(engine: PlanQuotaEngine, executable: string, remoteTarget?: CloudHostTarget): Promise<PlanQuota | undefined> {
	const { CancellationTokenSource } = await import('vscode');
	const { capture, JsonLineClient, readJsonOutput } = await import('./runtime');
	const cts = new CancellationTokenSource();
	const timer = setTimeout(() => cts.cancel(), 15_000);
	try {
		// Older CLIs can interpret unrecognized positional arguments as prompts.
		await capture(executable, ['help', engine === 'codex' ? 'app-server' : 'usage'], cts.token, undefined, undefined, remoteTarget);
		if (engine === 'antigravity') {
			const output = await capture(executable, ['usage', '--json'], cts.token, undefined, undefined, remoteTarget);
			return parseAntigravityPlanQuota(readJsonOutput<AgyResponse>(output));
		}
		const client = new JsonLineClient(executable, ['app-server'], undefined, undefined, remoteTarget);
		try {
			await client.request('initialize', {
				clientInfo: { name: 'aexus-code', title: 'Aexus Code', version: '0.1.0' },
			}, { token: cts.token });
			client.write({ jsonrpc: '2.0', method: 'initialized' });
			return parseCodexPlanQuota(await client.request<CodexResponse>('account/rateLimits/read', {}, { token: cts.token }));
		} finally {
			client.dispose();
		}
	} finally {
		clearTimeout(timer);
		cts.dispose();
	}
}

const cache = new Map<string, { result: Promise<PlanQuota | undefined>; expiresAt?: number }>();

export function readPlanQuota(engine: PlanQuotaEngine, executable: string, remoteTarget?: CloudHostTarget, refresh = false): Promise<PlanQuota | undefined> {
	if (engine !== 'codex' && engine !== 'antigravity') { return Promise.resolve(undefined); }
	const key = JSON.stringify([engine, executable, remoteTarget?.authority, remoteTarget?.alias, remoteTarget?.remoteHome]);
	const cached = cache.get(key);
	if (cached && (cached.expiresAt === undefined || (!refresh && cached.expiresAt > Date.now()))) {
		return cached.result;
	}
	const result = queryPlanQuota(engine, executable, remoteTarget).catch(() => undefined);
	cache.set(key, { result });
	void result.then(quota => {
		const resets = quota?.windows.map(w => w.resetsAt ?? Infinity) ?? [];
		cache.set(key, { result, expiresAt: Math.min(Date.now() + 60_000, ...resets) });
	});
	return result;
}
