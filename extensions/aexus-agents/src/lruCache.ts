/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export interface ByteBoundedLruCacheOptions<K, V> {
	readonly maxEntries: number;
	readonly maxBytes: number;
	readonly ttlMs?: number;
	readonly sizeOf: (value: V) => number;
	readonly onEvict?: (key: K, value: V) => void;
}

interface CacheSlot<V> {
	readonly value: V;
	readonly bytes: number;
	readonly expiresAt: number;
}

export class ByteBoundedLruCache<K, V> {
	private readonly map = new Map<K, CacheSlot<V>>();
	private bytes = 0;
	private readonly maxEntries: number;
	private readonly maxBytes: number;
	private readonly ttlMs?: number;
	private readonly sizeOf: (value: V) => number;
	private readonly onEvict?: (key: K, value: V) => void;

	constructor(options: ByteBoundedLruCacheOptions<K, V>) {
		this.maxEntries = Math.max(1, options.maxEntries);
		this.maxBytes = Math.max(1, options.maxBytes);
		this.ttlMs = options.ttlMs;
		this.sizeOf = options.sizeOf;
		this.onEvict = options.onEvict;
	}

	get size(): number {
		return this.map.size;
	}

	get totalBytes(): number {
		return this.bytes;
	}

	get(key: K): V | undefined {
		const slot = this.map.get(key);
		if (!slot) {
			return undefined;
		}
		if (slot.expiresAt > 0 && Date.now() > slot.expiresAt) {
			this.delete(key);
			return undefined;
		}
		// Refresh LRU order
		this.map.delete(key);
		this.map.set(key, slot);
		return slot.value;
	}

	has(key: K): boolean {
		return this.get(key) !== undefined;
	}

	set(key: K, value: V, customTtlMs?: number): void {
		const itemBytes = Math.max(1, Math.floor(this.sizeOf(value)));
		if (this.map.has(key)) {
			this.delete(key);
		}
		if (itemBytes > this.maxBytes) {
			return;
		}
		const ttl = customTtlMs ?? this.ttlMs;
		const expiresAt = ttl && ttl > 0 ? Date.now() + ttl : 0;
		this.map.set(key, { value, bytes: itemBytes, expiresAt });
		this.bytes += itemBytes;
		this.evictOverflow();
	}

	delete(key: K): boolean {
		const slot = this.map.get(key);
		if (!slot) {
			return false;
		}
		this.map.delete(key);
		this.bytes = Math.max(0, this.bytes - slot.bytes);
		this.onEvict?.(key, slot.value);
		return true;
	}

	deleteMatching(predicate: (key: K, value: V) => boolean): number {
		let removed = 0;
		for (const [key, slot] of [...this.map.entries()]) {
			if (predicate(key, slot.value)) {
				this.delete(key);
				removed++;
			}
		}
		return removed;
	}

	clear(): void {
		if (this.onEvict) {
			for (const [key, slot] of this.map.entries()) {
				this.onEvict(key, slot.value);
			}
		}
		this.map.clear();
		this.bytes = 0;
	}

	private evictOverflow(): void {
		const now = Date.now();
		if (this.ttlMs && this.ttlMs > 0) {
			for (const [key, slot] of [...this.map.entries()]) {
				if (slot.expiresAt > 0 && now > slot.expiresAt) {
					this.delete(key);
				}
			}
		}
		while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
			const oldest = this.map.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.delete(oldest);
		}
	}
}

export function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
	if (map.has(key)) {
		map.delete(key);
	}
	map.set(key, value);
	while (map.size > maxEntries) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) {
			break;
		}
		map.delete(oldest);
	}
}

export function estimateUtf8Bytes(text: string | undefined): number {
	return text ? Buffer.byteLength(text, 'utf8') : 0;
}

export class IdleSlotReaper<K> {
	private readonly timers = new Map<K, ReturnType<typeof setTimeout>>();

	touch(key: K, ttlMs: number, canReap: () => boolean, onReap: () => void): void {
		this.cancel(key);
		if (ttlMs <= 0) {
			if (canReap()) {
				onReap();
			}
			return;
		}
		const timer = setTimeout(() => {
			this.timers.delete(key);
			if (!canReap()) {
				this.touch(key, ttlMs, canReap, onReap);
				return;
			}
			onReap();
		}, ttlMs);
		timer.unref?.();
		this.timers.set(key, timer);
	}

	cancel(key: K): void {
		const timer = this.timers.get(key);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.timers.delete(key);
		}
	}

	clear(): void {
		for (const timer of this.timers.values()) {
			clearTimeout(timer);
		}
		this.timers.clear();
	}
}

export interface GateCancellationLike {
	readonly isCancellationRequested?: boolean;
	readonly onCancellationRequested?: (listener: () => void) => { dispose(): void };
}

interface GateWaiter {
	readonly hostKey: string;
	readonly resolve: (release: () => void) => void;
	readonly reject: (error: Error) => void;
	readonly cleanup?: () => void;
}

const DEFAULT_BREAKER_STEPS_MS = [5_000, 15_000, 30_000, 60_000] as const;

export function isForkPressureError(error: unknown): boolean {
	if (!error) {
		return false;
	}
	const code = typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
	if (code === 'EAGAIN' || code === 'ENOMEM' || code === 'EMFILE' || code === 'ENFILE') {
		return true;
	}
	const msg = error instanceof Error ? error.message : String(error);
	return /\b(?:EAGAIN|ENOMEM|EMFILE|ENFILE)\b|cannot allocate memory|resource temporarily unavailable/i.test(msg);
}

export class SshProcessGate {
	private readonly maxGlobal: number;
	private readonly maxPerHost: number;
	private readonly breakerSteps: readonly number[];
	private inFlightGlobal = 0;
	private readonly inFlightByHost = new Map<string, number>();
	private readonly waiters: GateWaiter[] = [];
	private breakerLevel = 0;
	private breakerOpenUntil = 0;

	constructor(options?: {
		readonly maxGlobal?: number;
		readonly maxPerHost?: number;
		readonly breakerStepsMs?: readonly number[];
	}) {
		this.maxGlobal = Math.max(1, options?.maxGlobal ?? 6);
		this.maxPerHost = Math.max(1, options?.maxPerHost ?? 3);
		this.breakerSteps = options?.breakerStepsMs?.length ? options.breakerStepsMs : DEFAULT_BREAKER_STEPS_MS;
	}

	get activeGlobal(): number {
		return this.inFlightGlobal;
	}

	isCircuitOpen(now = Date.now()): boolean {
		return now < this.breakerOpenUntil;
	}

	recordForkFailure(error: unknown): void {
		if (!isForkPressureError(error)) {
			return;
		}
		const stepMs = this.breakerSteps[Math.min(this.breakerLevel, this.breakerSteps.length - 1)];
		this.breakerLevel = Math.min(this.breakerLevel + 1, this.breakerSteps.length - 1);
		this.breakerOpenUntil = Math.max(this.breakerOpenUntil, Date.now() + stepMs);
		const backoffErr = this.makeCircuitOpenError(stepMs);
		while (this.waiters.length > 0) {
			const waiter = this.waiters.shift()!;
			waiter.cleanup?.();
			waiter.reject(backoffErr);
		}
	}

	recordSuccess(): void {
		this.breakerLevel = 0;
		this.breakerOpenUntil = 0;
	}

	reset(): void {
		this.breakerLevel = 0;
		this.breakerOpenUntil = 0;
	}

	acquire(hostKey: string, token?: GateCancellationLike): Promise<() => void> {
		const now = Date.now();
		if (now < this.breakerOpenUntil) {
			return Promise.reject(this.makeCircuitOpenError(this.breakerOpenUntil - now));
		}
		if (token?.isCancellationRequested) {
			const err = new Error('SSH operation cancelled');
			(err as NodeJS.ErrnoException).code = 'ECANCELED';
			return Promise.reject(err);
		}
		if (this.canRun(hostKey)) {
			return Promise.resolve(this.checkout(hostKey));
		}
		return new Promise<() => void>((resolve, reject) => {
			let settled = false;
			let cancelSub: { dispose(): void } | undefined;
			const cleanup = () => {
				cancelSub?.dispose();
				cancelSub = undefined;
			};
			const waiter: GateWaiter = {
				hostKey,
				resolve: release => {
					if (settled) {
						release();
						return;
					}
					settled = true;
					cleanup();
					resolve(release);
				},
				reject: err => {
					if (settled) {
						return;
					}
					settled = true;
					cleanup();
					reject(err);
				},
				cleanup,
			};
			if (token?.onCancellationRequested) {
				cancelSub = token.onCancellationRequested(() => {
					if (settled) {
						return;
					}
					settled = true;
					const idx = this.waiters.indexOf(waiter);
					if (idx >= 0) {
						this.waiters.splice(idx, 1);
					}
					cleanup();
					const err = new Error('SSH operation cancelled');
					(err as NodeJS.ErrnoException).code = 'ECANCELED';
					reject(err);
				});
			}
			this.waiters.push(waiter);
		});
	}

	private makeCircuitOpenError(remainingMs: number): NodeJS.ErrnoException {
		const secs = Math.max(1, Math.ceil(remainingMs / 1000));
		const err = new Error(`SSH spawn temporarily paused after EAGAIN/ENOMEM pressure; retrying in ${secs}s.`) as NodeJS.ErrnoException;
		err.code = 'EAGAIN';
		return err;
	}

	private canRun(hostKey: string): boolean {
		const hostCount = this.inFlightByHost.get(hostKey) ?? 0;
		return this.inFlightGlobal < this.maxGlobal && hostCount < this.maxPerHost;
	}

	private checkout(hostKey: string): () => void {
		this.inFlightGlobal++;
		this.inFlightByHost.set(hostKey, (this.inFlightByHost.get(hostKey) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			this.inFlightGlobal = Math.max(0, this.inFlightGlobal - 1);
			const nextHostCount = (this.inFlightByHost.get(hostKey) ?? 1) - 1;
			if (nextHostCount <= 0) {
				this.inFlightByHost.delete(hostKey);
			} else {
				this.inFlightByHost.set(hostKey, nextHostCount);
			}
			this.pump();
		};
	}

	private pump(): void {
		if (Date.now() < this.breakerOpenUntil) {
			return;
		}
		for (let i = 0; i < this.waiters.length; i++) {
			const waiter = this.waiters[i];
			if (this.canRun(waiter.hostKey)) {
				this.waiters.splice(i, 1);
				waiter.resolve(this.checkout(waiter.hostKey));
				i--;
				if (this.inFlightGlobal >= this.maxGlobal) {
					break;
				}
			}
		}
	}
}

export const sharedSshProcessGate = new SshProcessGate();
