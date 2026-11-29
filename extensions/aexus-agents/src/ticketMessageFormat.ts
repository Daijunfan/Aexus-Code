/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Exact, immutable prefix literal delivered by the Control Center on `ade_create` / `ade_edit`.
 * Recognizes Ticket messages in the chat UI strictly read-only without ever mutating message text.
 */
export const ADE_TICKET_MESSAGE_PREFIX_START = '[系统提示词: 此消息是来自Agent {';

export interface IParsedTicketMessageEnvelope {
	readonly fromAgentId: string;
	readonly ticketId?: string;
	readonly taskId?: string;
	readonly taskType?: string;
	readonly needReturn?: boolean;
	readonly hasDetailRef?: boolean;
	readonly hasHistoryRef?: boolean;
	readonly taskTitle?: string;
	readonly summary?: string;
	readonly body?: string;
}

export type ParsedAdeTicketEnvelope = IParsedTicketMessageEnvelope;

export function buildAdeTicketSystemPrefixLiteral(fromAgentId: string): string {
	return `[系统提示词: 此消息是来自Agent {${fromAgentId}}的Ticket] `;
}

export function isAdeTicketDeliveryMessage(text: string | undefined): boolean {
	return typeof text === 'string' && text.startsWith(ADE_TICKET_MESSAGE_PREFIX_START);
}

function parseEnvelopeBodyLines(lines: readonly string[], startIndex: number): {
	readonly ticketId?: string;
	readonly taskId?: string;
	readonly taskType?: string;
	readonly needReturn?: boolean;
	readonly hasDetailRef?: boolean;
	readonly hasHistoryRef?: boolean;
	readonly taskTitle?: string;
	readonly summary?: string;
	readonly extraBody?: string;
} {
	let ticketId: string | undefined;
	let taskId: string | undefined;
	let taskType: string | undefined;
	let needReturn: boolean | undefined;
	let hasDetailRef: boolean | undefined;
	let hasHistoryRef: boolean | undefined;
	let taskTitle: string | undefined;
	let summary: string | undefined;
	const extraLines: string[] = [];

	for (let i = startIndex; i < lines.length; i++) {
		const line = lines[i];
		if (line.startsWith('ticket_id:')) {
			for (const seg of line.split('|')) {
				const [k, v] = seg.split(':').map(s => s.trim());
				if (k === 'ticket_id') { ticketId = v; }
				else if (k === 'task_id') { taskId = v; }
				else if (k === 'task_type') { taskType = v; }
				else if (k === 'need_return') { needReturn = v === 'true'; }
			}
		} else if (line.startsWith('has_detail_ref:')) {
			for (const seg of line.split('|')) {
				const [k, v] = seg.split(':').map(s => s.trim());
				if (k === 'has_detail_ref') { hasDetailRef = v === 'true'; }
				else if (k === 'has_history_ref') { hasHistoryRef = v === 'true'; }
			}
		} else if (line.startsWith('task_title:')) {
			taskTitle = line.slice('task_title:'.length).trim();
		} else if (line.startsWith('summary:')) {
			summary = line.slice('summary:'.length).trim();
		} else {
			extraLines.push(line);
		}
	}

	const joinedExtra = extraLines.join('\n').trim();
	return {
		ticketId,
		taskId,
		taskType,
		needReturn,
		hasDetailRef,
		hasHistoryRef,
		taskTitle,
		summary,
		extraBody: joinedExtra || undefined,
	};
}

export function parseAdeTicketDeliveryMessage(text: string): IParsedTicketMessageEnvelope | undefined {
	if (!isAdeTicketDeliveryMessage(text)) {
		return undefined;
	}
	const lines = text.split(/\r?\n/);
	const headerMatch = /^\[系统提示词: 此消息是来自Agent \{([^}\r\n]+)\}的Ticket\] $/.exec(lines[0] ?? '');
	if (!headerMatch) {
		return undefined;
	}
	const fromAgentId = headerMatch[1];
	const parsed = parseEnvelopeBodyLines(lines, 1);

	return {
		fromAgentId,
		ticketId: parsed.ticketId,
		taskId: parsed.taskId,
		taskType: parsed.taskType,
		needReturn: parsed.needReturn,
		hasDetailRef: parsed.hasDetailRef,
		hasHistoryRef: parsed.hasHistoryRef,
		taskTitle: parsed.taskTitle,
		summary: parsed.summary,
	};
}

export const parseTicketMessageEnvelope = parseAdeTicketDeliveryMessage;

/**
 * Tolerant display-only parser that preserves strict `parseAdeTicketDeliveryMessage` priority
 * while recovering `.jsonl` history turns whose trailing space on line 1 was trimmed by a CLI engine.
 */
export function parseAdeTicketDeliveryMessageForDisplay(raw: string): ParsedAdeTicketEnvelope | undefined {
	if (typeof raw !== 'string' || !raw) {
		return undefined;
	}
	const strictParsed = parseAdeTicketDeliveryMessage(raw);
	if (strictParsed) {
		const lines = raw.split(/\r?\n/);
		const { extraBody } = parseEnvelopeBodyLines(lines, 1);
		return extraBody ? { ...strictParsed, body: extraBody } : strictParsed;
	}

	const trimmedLeading = raw.replace(/^\uFEFF/, '').replace(/^(?:\r?\n)+/, '');
	if (!trimmedLeading.startsWith(ADE_TICKET_MESSAGE_PREFIX_START)) {
		return undefined;
	}
	const lines = trimmedLeading.split(/\r?\n/);
	const tolerantHeaderMatch = /^\[系统提示词: 此消息是来自Agent \{([A-Za-z0-9_.-]+)\}的Ticket\]\s*$/.exec(lines[0] ?? '');
	if (!tolerantHeaderMatch) {
		return undefined;
	}
	const fromAgentId = tolerantHeaderMatch[1];
	const parsed = parseEnvelopeBodyLines(lines, 1);
	return {
		fromAgentId,
		ticketId: parsed.ticketId,
		taskId: parsed.taskId,
		taskType: parsed.taskType,
		needReturn: parsed.needReturn,
		hasDetailRef: parsed.hasDetailRef,
		hasHistoryRef: parsed.hasHistoryRef,
		taskTitle: parsed.taskTitle,
		summary: parsed.summary,
		...(parsed.extraBody ? { body: parsed.extraBody } : {}),
	};
}

/**
 * Formats a parsed Ticket delivery message strictly for read-only ChatSession history display.
 * Always retains the standard system prefix literal on line 1 so Tickets are unmistakably distinguished from human messages.
 */
export function formatTicketMessageDisplayMarkdown(env: ParsedAdeTicketEnvelope): string {
	const prefixLine = `\`${buildAdeTicketSystemPrefixLiteral(env.fromAgentId)}\``;
	const badges: string[] = [`Ticket from \`${env.fromAgentId}\``];
	if (env.ticketId) { badges.push(`\`${env.ticketId}\``); }
	if (env.taskId) { badges.push(`\`${env.taskId}\``); }
	if (env.taskType) { badges.push(`type: \`${env.taskType}\``); }
	if (env.needReturn !== undefined) { badges.push(`need_return: \`${String(env.needReturn)}\``); }
	const header = `${prefixLine}\n\n**${badges.join(' · ')}**`;

	const bodyLines: string[] = [];
	if (env.taskTitle) {
		bodyLines.push(`- **Title**: ${env.taskTitle}`);
	}
	if (env.summary) {
		bodyLines.push(`- **Summary**: ${env.summary}`);
	}
	if (env.hasDetailRef || env.hasHistoryRef) {
		bodyLines.push(`- **Refs**: detail=\`${Boolean(env.hasDetailRef)}\` | history=\`${Boolean(env.hasHistoryRef)}\``);
	}
	if (env.body?.trim()) {
		bodyLines.push(env.body.trim());
	}
	const body = bodyLines.join('\n');
	return body ? `${header}\n\n${body}` : header;
}

const LEGACY_BARE_TICKET_HEADER_RE = /^\s*(?:\*\*Ticket from `([A-Za-z0-9_.-]+)`|Ticket from `?([A-Za-z0-9_.-]+)`?\s*·|>\s*(?:⚡\s*)?\*\*Steer Ticket from `([A-Za-z0-9_.-]+)`\*\*)/;

/**
 * Idempotent chat history prompt formatter for Ticket turns across live Path A,
 * `publishHistory` refresh, headless Path B, and reopened `.jsonl` transcripts.
 */
export function formatRawTicketPromptForDisplay(rawText: string): string {
	if (typeof rawText !== 'string' || !rawText) {
		return rawText;
	}
	if (
		rawText.includes(ADE_TICKET_MESSAGE_PREFIX_START)
		&& (rawText.includes('**Ticket from `') || rawText.includes('**Steer Ticket from `'))
	) {
		return rawText;
	}
	const parsed = parseAdeTicketDeliveryMessageForDisplay(rawText);
	if (parsed) {
		return formatTicketMessageDisplayMarkdown(parsed);
	}
	const legacyMatch = LEGACY_BARE_TICKET_HEADER_RE.exec(rawText);
	if (legacyMatch) {
		const fromAgentId = legacyMatch[1] || legacyMatch[2] || legacyMatch[3];
		if (fromAgentId) {
			const prefixLine = `\`${buildAdeTicketSystemPrefixLiteral(fromAgentId)}\``;
			return `${prefixLine}\n\n${rawText.trimStart()}`;
		}
	}
	return rawText;
}

/**
 * Formats an in-stream Steer Ticket notice with the mandatory system prefix on line 1.
 */
export function formatSteerTicketStreamNoticeMarkdown(params: {
	readonly fromAgentId: string;
	readonly ticketId: string;
	readonly taskId: string;
	readonly taskType: string;
	readonly message?: string;
}): string {
	const prefixLine = `\`${buildAdeTicketSystemPrefixLiteral(params.fromAgentId)}\``;
	const cleanedMsg = params.message
		? params.message.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
		: '';
	const snippet = cleanedMsg ? ` — ${cleanedMsg}` : '';
	return `${prefixLine}\n\n> **Steer Ticket from \`${params.fromAgentId}\`** (\`${params.ticketId}\` · \`${params.taskId}\` · \`${params.taskType}\`)${snippet}\n\n`;
}
