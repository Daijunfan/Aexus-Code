/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export type TurnPreemptReason = 'settling' | 'cancelled' | 'interrupted';

export interface ExternalCancellationToken {
	readonly isCancellationRequested: boolean;
	onCancellationRequested(listener: () => unknown): { dispose(): void };
}

export interface TurnCancellationHandle {
	readonly token: ExternalCancellationToken;
	cancel(): void;
	dispose(): void;
}

export interface TurnLease<TCts extends TurnCancellationHandle> {
	readonly key: string;
	readonly id: number;
	readonly cts: TCts;
	readonly abortSignal: AbortSignal;
	readonly startedAt: number;
	readonly lastActivityAt: number;
	readonly done: Promise<void>;
	readonly isSettling: boolean;
	readonly timedOut: boolean;
	readonly idleTimedOut: boolean;
	readonly externalWaitCount: number;
	markSettling(): void;
	touchActivity(): void;
	beginExternalWait(): void;
	endExternalWait(): void;
}

export interface AcquireTurnOptions<TCts extends TurnCancellationHandle> {
	readonly key: string;
	readonly createCts: () => TCts;
	readonly externalToken?: ExternalCancellationToken;
	readonly externalSignal?: AbortSignal;
	/** Context-preserving interruption hook (`killTree: false`) invoked before grace-window escalation. */
	readonly interruptActive?: () => Promise<void>;
	readonly forceKill?: () => Promise<void>;
	readonly onPreempt?: (previous: TurnLease<TCts>, reason: TurnPreemptReason) => void;
	readonly graceTimeoutMs?: number;
	readonly forceKillTimeoutMs?: number;
	readonly turnTimeoutMs?: number;
	readonly idleStallTimeoutMs?: number;
}

interface InternalTurnLease<TCts extends TurnCancellationHandle> extends TurnLease<TCts> {
	lastActivityAt: number;
	externalWaitCount: number;
	isSettling: boolean;
	timedOut: boolean;
	idleTimedOut: boolean;
	readonly abortController: AbortController;
	readonly ctsTokenSub: { dispose(): void };
	readonly interruptActive?: () => Promise<void>;
	readonly forceKill?: () => Promise<void>;
	readonly resolveDone: () => void;
	turnDeadlineTimer?: ReturnType<typeof setTimeout>;
	idleStallTimer?: ReturnType<typeof setTimeout>;
	forceKillPromise?: Promise<void>;
}


const DEFAULT_GRACE_TIMEOUT_MS = 2500;
const DEFAULT_FORCE_KILL_TIMEOUT_MS = 3000;

function createSignalToken(signal: AbortSignal | undefined): ExternalCancellationToken | undefined {
	if (!signal) {
		return undefined;
	}
	return {
		get isCancellationRequested() {
			return signal.aborted;
		},
		onCancellationRequested(listener: () => unknown) {
			if (signal.aborted) {
				listener();
				return { dispose() { } };
			}
			const onAbort = () => listener();
			signal.addEventListener('abort', onAbort, { once: true });
			return {
				dispose() {
					signal.removeEventListener('abort', onAbort);
				},
			};
		},
	};
}

function racePromiseWithTimeoutAndToken(
	promise: Promise<void>,
	timeoutMs: number | undefined,
	...tokens: ReadonlyArray<ExternalCancellationToken | undefined>
): Promise<'done' | 'timeout' | 'cancelled'> {
	for (const tok of tokens) {
		if (tok?.isCancellationRequested) {
			return Promise.resolve('cancelled');
		}
	}
	return new Promise(resolve => {
		let settled = false;
		const disposables: Array<{ dispose(): void }> = [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (outcome: 'done' | 'timeout' | 'cancelled') => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			for (const d of disposables) {
				try { d.dispose(); } catch { /* ignore */ }
			}
			disposables.length = 0;
			resolve(outcome);
		};
		if (timeoutMs !== undefined) {
			timer = setTimeout(() => finish('timeout'), Math.max(0, timeoutMs));
			timer.unref?.();
		}
		for (const tok of tokens) {
			if (!tok) {
				continue;
			}
			disposables.push(tok.onCancellationRequested(() => finish('cancelled')));
		}
		promise.then(() => finish('done'), () => finish('done'));
	});
}

/** Serializes conversation turns, preserves session context on interruption, and bounds stalled engines. */
export class SessionTurnCoordinator<TCts extends TurnCancellationHandle> {
	private readonly active = new Map<string, InternalTurnLease<TCts>>();
	private readonly uiChains = new Map<string, Promise<void>>();
	private nextLeaseId = 0;

	isBusy(key: string): boolean {
		return this.active.has(key);
	}

	get(key: string): TurnLease<TCts> | undefined {
		return this.active.get(key);
	}

	async acquire(options: AcquireTurnOptions<TCts>): Promise<TurnLease<TCts> | undefined> {
		const extSigToken = createSignalToken(options.externalSignal);
		if (options.externalToken?.isCancellationRequested || extSigToken?.isCancellationRequested) {
			return undefined;
		}
		const {
			key,
			externalToken,
			onPreempt,
			graceTimeoutMs = DEFAULT_GRACE_TIMEOUT_MS,
			forceKillTimeoutMs = DEFAULT_FORCE_KILL_TIMEOUT_MS,
		} = options;

		const previousTail = this.uiChains.get(key) ?? Promise.resolve();
		let releaseChain!: () => void;
		const gatePromise = new Promise<void>(resolve => { releaseChain = resolve; });
		const currentTail = previousTail.catch(() => undefined).then(() => gatePromise);
		this.uiChains.set(key, currentTail);

		try {
			const queueWait = await racePromiseWithTimeoutAndToken(previousTail, undefined, externalToken, extSigToken);
			if (queueWait === 'cancelled' || externalToken?.isCancellationRequested || extSigToken?.isCancellationRequested) {
				return undefined;
			}

			while (true) {
				if (externalToken?.isCancellationRequested || extSigToken?.isCancellationRequested) {
					return undefined;
				}
				const existing = this.active.get(key);
				if (!existing) {
					break;
				}

				let reason: TurnPreemptReason;
				if (existing.isSettling) {
					reason = 'settling';
				} else if (existing.cts.token.isCancellationRequested) {
					reason = 'cancelled';
				} else {
					reason = 'interrupted';
					existing.cts.cancel();
					void existing.interruptActive?.().catch(() => undefined);
				}
				try { onPreempt?.(existing, reason); } catch { /* ignore */ }

				const outcome = await racePromiseWithTimeoutAndToken(existing.done, graceTimeoutMs, externalToken, extSigToken);
				if (outcome === 'cancelled' || externalToken?.isCancellationRequested || extSigToken?.isCancellationRequested) {
					return undefined;
				}
				if (this.active.get(key) === existing) {
					await this.forceEvict(existing, forceKillTimeoutMs);
				}
			}

			if (externalToken?.isCancellationRequested || extSigToken?.isCancellationRequested) {
				return undefined;
			}
			return this.mintAndActivateLease(options);
		} finally {
			releaseChain();
			void currentTail.finally(() => {
				if (this.uiChains.get(key) === currentTail) {
					this.uiChains.delete(key);
				}
			});
		}
	}

	private mintAndActivateLease(options: AcquireTurnOptions<TCts>): TurnLease<TCts> {
		const {
			key,
			createCts,
			interruptActive,
			forceKill,
			graceTimeoutMs = DEFAULT_GRACE_TIMEOUT_MS,
			forceKillTimeoutMs = DEFAULT_FORCE_KILL_TIMEOUT_MS,
			turnTimeoutMs,
			idleStallTimeoutMs,
		} = options;

		let resolveDone!: () => void;
		let resolved = false;
		const done = new Promise<void>(resolve => {
			resolveDone = () => {
				if (!resolved) {
					resolved = true;
					resolve();
				}
			};
		});

		const cts = createCts();
		const abortController = new AbortController();
		const ctsTokenSub = cts.token.onCancellationRequested(() => {
			if (!abortController.signal.aborted) {
				abortController.abort(new Error('Turn cancelled'));
			}
		});

		const now = Date.now();
		const lease: InternalTurnLease<TCts> = {
			key,
			id: ++this.nextLeaseId,
			cts,
			abortSignal: abortController.signal,
			startedAt: now,
			lastActivityAt: now,
			externalWaitCount: 0,
			done,
			isSettling: false,
			timedOut: false,
			idleTimedOut: false,
			abortController,
			ctsTokenSub,
			interruptActive,
			forceKill,
			resolveDone,
			markSettling() {
				this.isSettling = true;
			},
			touchActivity() {
				this.lastActivityAt = Date.now();
			},
			beginExternalWait() {
				this.externalWaitCount += 1;
				this.lastActivityAt = Date.now();
			},
			endExternalWait() {
				this.externalWaitCount = Math.max(0, this.externalWaitCount - 1);
				this.lastActivityAt = Date.now();
			},
		};

		const triggerTimeoutEviction = (reason: Error, isIdle: boolean) => {
			if (this.active.get(key) !== lease || lease.timedOut || lease.isSettling) {
				return;
			}
			lease.timedOut = true;
			if (isIdle) {
				lease.idleTimedOut = true;
			}
			if (lease.turnDeadlineTimer !== undefined) {
				clearTimeout(lease.turnDeadlineTimer);
				lease.turnDeadlineTimer = undefined;
			}
			if (lease.idleStallTimer !== undefined) {
				clearTimeout(lease.idleStallTimer);
				lease.idleStallTimer = undefined;
			}
			if (!abortController.signal.aborted) {
				abortController.abort(reason);
			}
			try { lease.cts.cancel(); } catch { /* ignore */ }
			void lease.interruptActive?.().catch(() => undefined);
			void (async () => {
				const outcome = await racePromiseWithTimeoutAndToken(lease.done, graceTimeoutMs);
				if (outcome === 'timeout' && this.active.get(key) === lease) {
					await this.forceEvict(lease, forceKillTimeoutMs);
				}
			})();
		};

		if (typeof turnTimeoutMs === 'number' && Number.isFinite(turnTimeoutMs) && turnTimeoutMs > 0) {
			const timer = setTimeout(() => {
				lease.turnDeadlineTimer = undefined;
				triggerTimeoutEviction(new Error(`Turn exceeded hard deadline of ${turnTimeoutMs}ms`), false);
			}, turnTimeoutMs);
			timer.unref?.();
			lease.turnDeadlineTimer = timer;
		}

		if (typeof idleStallTimeoutMs === 'number' && Number.isFinite(idleStallTimeoutMs) && idleStallTimeoutMs > 0) {
			const armIdleCheck = (delayMs: number) => {
				const timer = setTimeout(() => {
					lease.idleStallTimer = undefined;
					if (this.active.get(key) !== lease || lease.isSettling || lease.timedOut) {
						return;
					}
					if (lease.externalWaitCount > 0) {
						armIdleCheck(idleStallTimeoutMs);
						return;
					}
					const idleElapsed = Date.now() - lease.lastActivityAt;
					if (idleElapsed < idleStallTimeoutMs) {
						armIdleCheck(Math.max(1, idleStallTimeoutMs - idleElapsed));
						return;
					}
					triggerTimeoutEviction(new Error(`Turn stalled with no engine stream activity for ${idleStallTimeoutMs}ms`), true);
				}, delayMs);
				timer.unref?.();
				lease.idleStallTimer = timer;
			};
			armIdleCheck(idleStallTimeoutMs);
		}

		this.active.set(key, lease);
		return lease;
	}

	release(lease: TurnLease<TCts>): void {
		const internal = lease as InternalTurnLease<TCts>;
		internal.isSettling = true;
		if (internal.turnDeadlineTimer !== undefined) {
			clearTimeout(internal.turnDeadlineTimer);
			internal.turnDeadlineTimer = undefined;
		}
		if (internal.idleStallTimer !== undefined) {
			clearTimeout(internal.idleStallTimer);
			internal.idleStallTimer = undefined;
		}
		try { internal.ctsTokenSub.dispose(); } catch { /* ignore */ }
		if (this.active.get(internal.key) === internal) {
			this.active.delete(internal.key);
		}
		internal.resolveDone();
	}

	async stop(
		key: string,
		graceTimeoutMs = DEFAULT_GRACE_TIMEOUT_MS,
		forceKillTimeoutMs = DEFAULT_FORCE_KILL_TIMEOUT_MS,
	): Promise<boolean> {
		const existing = this.active.get(key);
		if (!existing) {
			return false;
		}
		existing.cts.cancel();
		void existing.interruptActive?.().catch(() => undefined);
		const outcome = await racePromiseWithTimeoutAndToken(existing.done, graceTimeoutMs);
		if (outcome === 'timeout' && this.active.get(key) === existing) {
			await this.forceEvict(existing, forceKillTimeoutMs);
		}
		return true;
	}

	async forceRelease(
		key: string,
		forceKillTimeoutMs = DEFAULT_FORCE_KILL_TIMEOUT_MS,
	): Promise<boolean> {
		const existing = this.active.get(key);
		if (!existing) {
			return false;
		}
		existing.cts.cancel();
		await this.forceEvict(existing, forceKillTimeoutMs);
		return true;
	}

	private async forceEvict(lease: InternalTurnLease<TCts>, forceKillTimeoutMs: number): Promise<void> {
		try { lease.cts.cancel(); } catch { /* ignore */ }
		if (lease.forceKill) {
			lease.forceKillPromise ??= Promise.resolve()
				.then(() => lease.forceKill!())
				.catch(() => undefined);
			await racePromiseWithTimeoutAndToken(lease.forceKillPromise, forceKillTimeoutMs);
		}
		this.release(lease);
	}
}
