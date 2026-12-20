/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type CancellationTokenLike, type CloudHostTarget, joinRemotePath, readRemoteTextFile } from './cloudTransport.ts';
import { createMultiStepTurnUsageAccumulator, type EngineTurnTokenUsage, normalizeProviderTokenUsage } from './usageTracker.ts';

interface ClineMessage {
	id: string;
	role: string;
	ts: number;
	modelInfo?: { id?: string };
	metrics?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokenCount?: number };
}

/** Cline's session metadata is cumulative. Each assistant message has its own API-call metrics. */
export function parseClineTurnUsage(raw: string, sessionId: string, startedAt: number): EngineTurnTokenUsage | undefined {
	const data = JSON.parse(raw) as { sessionId?: string; messages: ClineMessage[] };
	if (data.sessionId !== sessionId || !Array.isArray(data.messages)) {
		return undefined;
	}
	const steps = createMultiStepTurnUsageAccumulator();
	for (const message of data.messages) {
		if (message.role !== 'assistant' || !(message.ts >= startedAt) || !message.metrics) {
			continue;
		}
		const metrics = message.metrics;
		// @cline/llms reports the whole prompt, including both cache counters.
		const step = normalizeProviderTokenUsage({
			inputTokens: metrics.inputTokens,
			outputTokens: metrics.outputTokens,
			cachedInputTokens: metrics.cacheReadTokens,
			cachedWriteTokens: metrics.cacheWriteTokens,
			reasoning: metrics.reasoningTokenCount,
		}, { model: message.modelInfo?.id });
		if (step) {
			steps.recordStep(message.id, step);
		}
	}
	return steps.getAggregatedUsage();
}

export async function readClineTurnUsage(sessionId: string, startedAt: number, remote?: CloudHostTarget, token?: CancellationTokenLike): Promise<EngineTurnTokenUsage | undefined> {
	if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(sessionId) || (remote && !remote.remoteHome)) {
		return undefined;
	}
	const parts = ['data', 'sessions', sessionId, `${sessionId}.messages.json`];
	// The CLI may acknowledge the prompt just before replacing the local transcript.
	for (const wait of remote ? [0] : [0, 120, 300]) {
		if (wait) { await delay(wait); }
		if (token?.isCancellationRequested) { break; }
		try {
			const raw = remote
				? await readRemoteTextFile(remote, joinRemotePath(remote.os, remote.remoteHome!, '.cline', ...parts), { bypassCache: true, timeoutMs: 3000, token })
				: await fs.readFile(path.join(process.env.CLINE_DIR?.trim() || path.join(os.homedir(), '.cline'), ...parts), 'utf8');
			const usage = raw && parseClineTurnUsage(raw, sessionId, startedAt);
			if (usage) { return usage; }
		} catch {
			// A missing or unfinished transcript must not turn a successful response into an error.
		}
	}
	return undefined;
}
