/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { canonicalEdgePairKey, IAdeProjectSnapshot } from '../../../../platform/ade/common/adeModels.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';

export const ACTIVITY_PULSE_TTL_MS = 3_000;
export const COLLISION_ACTIVE_WINDOW_MS = 30_000;

export type AdeReplaySpeed = 0.5 | 1 | 2 | 4 | 8;

export interface IStationFileWriteEvent {
	readonly stationId: string;
	readonly stationLabel: string;
	readonly worktreeRoot?: string;
	readonly relativePath: string;
	readonly addedLines: number;
	readonly deletedLines: number;
	readonly timestamp?: number;
	readonly uri?: URI;
}

export interface ICardActivityPulse {
	readonly stationId: string;
	readonly relativePath: string;
	readonly addedLines: number;
	readonly deletedLines: number;
	readonly badgeText: string;
	readonly emittedAt: number;
	readonly expiresAt: number;
}

export interface ICollisionStationEntry {
	readonly stationId: string;
	readonly stationLabel: string;
	readonly worktreeRoot?: string;
	readonly uri?: URI;
	readonly lastWriteAt: number;
	readonly addedLines: number;
	readonly deletedLines: number;
}

export interface IFileCollisionAlert {
	readonly relativePath: string;
	readonly severity: 'amber';
	readonly stations: readonly ICollisionStationEntry[];
	readonly detectedAt: number;
	readonly summary: string;
	readonly suggestedAction: 'open-3way-diff';
}

export function normalizeCollisionRelPath(rawPath: string): string {
	return rawPath
		.replace(/\\/g, '/')
		.replace(/^\.\/+/, '')
		.replace(/^\/+/, '')
		.trim();
}

export function formatActivityPulseBadge(relativePath: string, addedLines: number, deletedLines: number): string {
	const norm = normalizeCollisionRelPath(relativePath);
	const parts = norm.split('/');
	const fileName = parts[parts.length - 1] || norm;
	const add = Math.max(0, Math.round(addedLines));
	const del = Math.max(0, Math.round(deletedLines));
	return `${fileName} +${add}/-${del}`;
}

/**
 * Tracks concurrent file writes across worktrees/agent cards:
 * - Emits per-card 3s activity pulse events (`file +N/-M`).
 * - Raises an amber 3-way Diff collision alert whenever 2+ active stations modify
 *   the same relative path within `COLLISION_ACTIVE_WINDOW_MS`.
 */
export class AdeFileCollisionRadar extends Disposable {
	private readonly _onDidEmitActivityPulse = this._register(new Emitter<ICardActivityPulse>());
	readonly onDidEmitActivityPulse: Event<ICardActivityPulse> = this._onDidEmitActivityPulse.event;

	private readonly _onDidChangeCollisions = this._register(new Emitter<readonly IFileCollisionAlert[]>());
	readonly onDidChangeCollisions: Event<readonly IFileCollisionAlert[]> = this._onDidChangeCollisions.event;

	private readonly pulsesByStation = new Map<string, ICardActivityPulse>();
	private readonly writersByPath = new Map<string, Map<string, ICollisionStationEntry>>();
	private readonly dismissedPaths = new Set<string>();

	constructor(
		private readonly pulseTtlMs: number = ACTIVITY_PULSE_TTL_MS,
		private readonly collisionWindowMs: number = COLLISION_ACTIVE_WINDOW_MS,
	) {
		super();
	}

	recordWrite(event: IStationFileWriteEvent): {
		readonly pulse: ICardActivityPulse;
		readonly collision: IFileCollisionAlert | undefined;
	} {
		const now = event.timestamp ?? Date.now();
		const relativePath = normalizeCollisionRelPath(event.relativePath);
		const addedLines = Math.max(0, Math.round(event.addedLines));
		const deletedLines = Math.max(0, Math.round(event.deletedLines));

		const pulse: ICardActivityPulse = {
			stationId: event.stationId,
			relativePath,
			addedLines,
			deletedLines,
			badgeText: formatActivityPulseBadge(relativePath, addedLines, deletedLines),
			emittedAt: now,
			expiresAt: now + this.pulseTtlMs,
		};
		this.pulsesByStation.set(event.stationId, pulse);
		this._onDidEmitActivityPulse.fire(pulse);

		let pathWriters = this.writersByPath.get(relativePath);
		if (!pathWriters) {
			pathWriters = new Map();
			this.writersByPath.set(relativePath, pathWriters);
		}
		pathWriters.set(event.stationId, {
			stationId: event.stationId,
			stationLabel: event.stationLabel,
			worktreeRoot: event.worktreeRoot,
			uri: event.uri,
			lastWriteAt: now,
			addedLines,
			deletedLines,
		});
		this.dismissedPaths.delete(relativePath);

		const collisions = this.computeActiveCollisions(now);
		this._onDidChangeCollisions.fire(collisions);
		const collision = collisions.find(c => c.relativePath === relativePath);
		return { pulse, collision };
	}

	getActivePulses(now: number = Date.now()): readonly ICardActivityPulse[] {
		const result: ICardActivityPulse[] = [];
		for (const [stationId, pulse] of this.pulsesByStation) {
			if (pulse.expiresAt > now) {
				result.push(pulse);
			} else {
				this.pulsesByStation.delete(stationId);
			}
		}
		return result;
	}

	getActivePulseForStation(stationId: string, now: number = Date.now()): ICardActivityPulse | undefined {
		const pulse = this.pulsesByStation.get(stationId);
		if (!pulse) {
			return undefined;
		}
		if (pulse.expiresAt <= now) {
			this.pulsesByStation.delete(stationId);
			return undefined;
		}
		return pulse;
	}

	getActiveCollisions(now: number = Date.now()): readonly IFileCollisionAlert[] {
		return this.computeActiveCollisions(now);
	}

	dismissCollision(relativePath: string): void {
		const norm = normalizeCollisionRelPath(relativePath);
		this.dismissedPaths.add(norm);
		this._onDidChangeCollisions.fire(this.computeActiveCollisions(Date.now()));
	}

	clearStation(stationId: string): void {
		this.pulsesByStation.delete(stationId);
		for (const [path, writers] of this.writersByPath) {
			writers.delete(stationId);
			if (writers.size === 0) {
				this.writersByPath.delete(path);
			}
		}
		this._onDidChangeCollisions.fire(this.computeActiveCollisions(Date.now()));
	}

	private computeActiveCollisions(now: number): IFileCollisionAlert[] {
		const alerts: IFileCollisionAlert[] = [];
		for (const [relativePath, writers] of this.writersByPath) {
			for (const [stationId, entry] of writers) {
				if (now - entry.lastWriteAt > this.collisionWindowMs) {
					writers.delete(stationId);
				}
			}
			if (writers.size === 0) {
				this.writersByPath.delete(relativePath);
				continue;
			}
			if (writers.size >= 2 && !this.dismissedPaths.has(relativePath)) {
				const stations = [...writers.values()].sort((a, b) => b.lastWriteAt - a.lastWriteAt);
				const names = stations.map(s => s.stationLabel).join(' vs ');
				alerts.push({
					relativePath,
					severity: 'amber',
					stations,
					detectedAt: stations[0].lastWriteAt,
					summary: `${relativePath} modified concurrently by ${names}`,
					suggestedAction: 'open-3way-diff',
				});
			}
		}
		return alerts.sort((a, b) => b.detectedAt - a.detectedAt);
	}
}

//#region Ticket Time-Lapse Replay & Edge Traffic Heatmap

export interface IAdeReplayEvent {
	readonly timestamp: number;
	readonly kind: 'ticket-created' | 'ticket-updated' | 'edge-transfer';
	readonly edgePairKey: string;
	readonly fromId: string;
	readonly toId: string;
	readonly ticketId?: string;
	readonly title?: string;
}

export interface IAdeReplayTimeline {
	readonly projectId: string;
	readonly startTime: number;
	readonly endTime: number;
	readonly events: readonly IAdeReplayEvent[];
}

export interface IAdeEdgeTrafficHeat {
	readonly edgePairKey: string;
	readonly count: number;
	readonly intensity: number; // 0..1 normalized
	readonly lastActiveAt: number;
}

export interface IAdeReplayCursorState {
	readonly projectId: string;
	readonly cursorTimestamp: number;
	readonly progress: number; // 0..1
	readonly isPlaying: boolean;
	readonly speed: AdeReplaySpeed;
	readonly activeEventCount: number;
	readonly totalEventCount: number;
	readonly activeTicketIds: readonly string[];
	readonly edgeHeatmap: Readonly<Record<string, IAdeEdgeTrafficHeat>>;
}

/**
 * Extracts a chronological replay timeline over `IAdeProjectSnapshot` ticket & edge timestamps.
 */
export function extractReplayTimelineFromSnapshot(snapshot: IAdeProjectSnapshot): IAdeReplayTimeline {
	const events: IAdeReplayEvent[] = [];

	for (const ticket of snapshot.tickets) {
		const edgePairKey = canonicalEdgePairKey(ticket.from_id, ticket.to_id);
		events.push({
			timestamp: ticket.created_at,
			kind: 'ticket-created',
			edgePairKey,
			fromId: ticket.from_id,
			toId: ticket.to_id,
			ticketId: ticket.ticket_id,
			title: ticket.current_task_title,
		});
		if (ticket.updated_at > ticket.created_at) {
			events.push({
				timestamp: ticket.updated_at,
				kind: 'ticket-updated',
				edgePairKey,
				fromId: ticket.from_id,
				toId: ticket.to_id,
				ticketId: ticket.ticket_id,
				title: ticket.current_task_title,
			});
		}
	}

	for (const [edgePairKey, ts] of Object.entries(snapshot.edge_latest_transfer_at)) {
		if (!Number.isFinite(ts) || ts <= 0) {
			continue;
		}
		const [a, b] = edgePairKey.split('<->');
		if (!a || !b) {
			continue;
		}
		// Avoid exact duplicate timestamp already recorded by a ticket on the same edge
		const duplicate = events.some(e => e.edgePairKey === edgePairKey && e.timestamp === ts);
		if (!duplicate) {
			events.push({
				timestamp: ts,
				kind: 'edge-transfer',
				edgePairKey,
				fromId: a,
				toId: b,
			});
		}
	}

	events.sort((a, b) => a.timestamp - b.timestamp);
	const startTime = events.length > 0 ? events[0].timestamp : snapshot.meta.created_at;
	const endTime = events.length > 0 ? events[events.length - 1].timestamp : Math.max(startTime, snapshot.meta.updated_at);

	return {
		projectId: snapshot.meta.project_id,
		startTime,
		endTime,
		events,
	};
}

/**
 * Pure computation of replay state & normalized edge traffic heatmap at a given cursor timestamp.
 */
export function computeReplayStateAt(
	timeline: IAdeReplayTimeline,
	cursorTimestamp: number,
	options?: { readonly isPlaying?: boolean; readonly speed?: AdeReplaySpeed },
): IAdeReplayCursorState {
	const clamped = Math.max(timeline.startTime, Math.min(timeline.endTime, cursorTimestamp));
	const span = timeline.endTime - timeline.startTime;
	const progress = span > 0 ? (clamped - timeline.startTime) / span : 1;

	const counts = new Map<string, { count: number; lastActiveAt: number }>();
	const activeTickets = new Set<string>();
	let activeEventCount = 0;

	for (const ev of timeline.events) {
		if (ev.timestamp > clamped) {
			break;
		}
		activeEventCount++;
		if (ev.ticketId) {
			activeTickets.add(ev.ticketId);
		}
		const prev = counts.get(ev.edgePairKey);
		if (prev) {
			prev.count++;
			prev.lastActiveAt = Math.max(prev.lastActiveAt, ev.timestamp);
		} else {
			counts.set(ev.edgePairKey, { count: 1, lastActiveAt: ev.timestamp });
		}
	}

	let maxCount = 0;
	for (const entry of counts.values()) {
		if (entry.count > maxCount) {
			maxCount = entry.count;
		}
	}

	const edgeHeatmap: Record<string, IAdeEdgeTrafficHeat> = {};
	for (const [edgePairKey, entry] of counts) {
		edgeHeatmap[edgePairKey] = {
			edgePairKey,
			count: entry.count,
			intensity: maxCount > 0 ? entry.count / maxCount : 0,
			lastActiveAt: entry.lastActiveAt,
		};
	}

	return {
		projectId: timeline.projectId,
		cursorTimestamp: clamped,
		progress,
		isPlaying: Boolean(options?.isPlaying),
		speed: options?.speed ?? 1,
		activeEventCount,
		totalEventCount: timeline.events.length,
		activeTicketIds: [...activeTickets],
		edgeHeatmap,
	};
}

/**
 * Variable-speed Ticket Time-Lapse Replay Controller over `IAdeProjectSnapshot`.
 */
export class AdeTicketReplayController extends Disposable {
	private readonly _onDidUpdateState = this._register(new Emitter<IAdeReplayCursorState>());
	readonly onDidUpdateState: Event<IAdeReplayCursorState> = this._onDidUpdateState.event;

	private timeline: IAdeReplayTimeline | undefined;
	private cursorTimestamp = 0;
	private speed: AdeReplaySpeed = 1;
	private playing = false;
	private playTimer: ReturnType<typeof setInterval> | undefined;

	loadSnapshot(snapshot: IAdeProjectSnapshot): IAdeReplayCursorState {
		this.pause();
		this.timeline = extractReplayTimelineFromSnapshot(snapshot);
		this.cursorTimestamp = this.timeline.endTime;
		const state = this.getState()!;
		this._onDidUpdateState.fire(state);
		return state;
	}

	getState(): IAdeReplayCursorState | undefined {
		if (!this.timeline) {
			return undefined;
		}
		return computeReplayStateAt(this.timeline, this.cursorTimestamp, {
			isPlaying: this.playing,
			speed: this.speed,
		});
	}

	seekTo(timestamp: number): IAdeReplayCursorState | undefined {
		if (!this.timeline) {
			return undefined;
		}
		this.cursorTimestamp = Math.max(this.timeline.startTime, Math.min(this.timeline.endTime, timestamp));
		const state = this.getState()!;
		this._onDidUpdateState.fire(state);
		return state;
	}

	seekToProgress(ratio: number): IAdeReplayCursorState | undefined {
		if (!this.timeline) {
			return undefined;
		}
		const clampedRatio = Math.max(0, Math.min(1, ratio));
		const ts = this.timeline.startTime + (this.timeline.endTime - this.timeline.startTime) * clampedRatio;
		return this.seekTo(ts);
	}

	setSpeed(speed: AdeReplaySpeed): void {
		this.speed = speed;
		const state = this.getState();
		if (state) {
			this._onDidUpdateState.fire(state);
		}
	}

	play(): void {
		if (!this.timeline || this.playing) {
			return;
		}
		if (this.cursorTimestamp >= this.timeline.endTime) {
			this.cursorTimestamp = this.timeline.startTime;
		}
		this.playing = true;
		const tickMs = 100;
		const span = Math.max(1_000, this.timeline.endTime - this.timeline.startTime);
		// Complete full timeline in ~10s at 1x speed
		const stepPerTick = (span / 100) * this.speed;
		this.playTimer = setInterval(() => {
			if (!this.timeline) {
				this.pause();
				return;
			}
			const next = this.cursorTimestamp + stepPerTick;
			if (next >= this.timeline.endTime) {
				this.cursorTimestamp = this.timeline.endTime;
				this.pause();
				return;
			}
			this.cursorTimestamp = next;
			const state = this.getState();
			if (state) {
				this._onDidUpdateState.fire(state);
			}
		}, tickMs);
		const state = this.getState();
		if (state) {
			this._onDidUpdateState.fire(state);
		}
	}

	pause(): void {
		if (this.playTimer !== undefined) {
			clearInterval(this.playTimer);
			this.playTimer = undefined;
		}
		if (this.playing) {
			this.playing = false;
			const state = this.getState();
			if (state) {
				this._onDidUpdateState.fire(state);
			}
		}
	}

	override dispose(): void {
		this.pause();
		super.dispose();
	}
}

//#endregion

export const IAdeCollisionAndReplayService = createDecorator<IAdeCollisionAndReplayService>('adeCollisionAndReplayService');

export interface IAdeCollisionAndReplayService {
	readonly _serviceBrand: undefined;
	readonly radar: AdeFileCollisionRadar;
	readonly replay: AdeTicketReplayController;
}

export class AdeCollisionAndReplayService extends Disposable implements IAdeCollisionAndReplayService {
	readonly _serviceBrand: undefined;
	readonly radar: AdeFileCollisionRadar;
	readonly replay: AdeTicketReplayController;

	constructor() {
		super();
		this.radar = this._register(new AdeFileCollisionRadar());
		this.replay = this._register(new AdeTicketReplayController());
	}
}

let collisionServiceRegistered = false;

export function registerAdeCollisionAndReplayService(): void {
	if (collisionServiceRegistered) {
		return;
	}
	collisionServiceRegistered = true;
	registerSingleton(IAdeCollisionAndReplayService, AdeCollisionAndReplayService, InstantiationType.Delayed);
}
