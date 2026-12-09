/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import test from 'node:test';
import {
	SessionTurnCoordinator,
	type ExternalCancellationToken,
	type TurnCancellationHandle,
	type TurnPreemptReason,
} from '../src/turnCoordinator.ts';

function createFakeCts(): TurnCancellationHandle {
	let cancelled = false;
	const listeners = new Set<() => unknown>();
	const token: ExternalCancellationToken = {
		get isCancellationRequested() {
			return cancelled;
		},
		onCancellationRequested(listener: () => unknown) {
			if (cancelled) {
				listener();
				return { dispose() { } };
			}
			listeners.add(listener);
			return { dispose: () => { listeners.delete(listener); } };
		},
	};
	return {
		token,
		cancel() {
			if (cancelled) {
				return;
			}
			cancelled = true;
			for (const l of [...listeners]) {
				l();
			}
			listeners.clear();
		},
		dispose() {
			listeners.clear();
		},
	};
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

test('UI turn recovers automatically via forceKill when a cancelled ACP turn hangs forever', async () => {
	const coord = new SessionTurnCoordinator();
	const key = 'antigravity:wedged-session';
	let forceKilled = 0;

	const stuckLease = await coord.acquire({
		key,
		createCts: createFakeCts,
		forceKill: async () => {
			forceKilled++;
		},
	});
	assert.ok(stuckLease);

	// Simulate user clicking Stop -> token cancelled, but engine ignores session/cancel and NEVER calls release!
	stuckLease.cts.cancel();

	const reasons: TurnPreemptReason[] = [];
	const nextLease = await coord.acquire({
		key,
		createCts: createFakeCts,
		onPreempt: (_prev, reason) => reasons.push(reason),
		graceTimeoutMs: 40,
		forceKillTimeoutMs: 200,
	});

	assert.ok(nextLease);
	assert.deepEqual(reasons, ['cancelled']);
	assert.equal(forceKilled, 1);
	assert.equal(coord.get(key)?.id, nextLease.id);

	// When the old wedged turn finally wakes up and runs its `finally`, it MUST NOT clobber the new turn's lock!
	coord.release(stuckLease);
	assert.equal(coord.isBusy(key), true);
	assert.equal(coord.get(key)?.id, nextLease.id);

	coord.release(nextLease);
	assert.equal(coord.isBusy(key), false);
});

test('UI turn waits smoothly when previous turn is already settling (post-send save)', async () => {
	const coord = new SessionTurnCoordinator();
	const key = 'antigravity:settling-session';

	const first = await coord.acquire({ key, createCts: createFakeCts });
	assert.ok(first);
	first.markSettling();
	setTimeout(() => coord.release(first), 20);

	const reasons: TurnPreemptReason[] = [];
	const second = await coord.acquire({
		key,
		createCts: createFakeCts,
		onPreempt: (_prev, reason) => reasons.push(reason),
		graceTimeoutMs: 500,
	});

	assert.ok(second);
	assert.deepEqual(reasons, ['settling']);
	assert.equal(first.cts.token.isCancellationRequested, false);
	coord.release(second);
	assert.equal(coord.isBusy(key), false);
});

test('stop() cancels active turn and escalates to forceKill + lock eviction if wedged', async () => {
	const coord = new SessionTurnCoordinator();
	const key = 'antigravity:stop-test';
	let forceKilled = 0;

	const lease = await coord.acquire({
		key,
		createCts: createFakeCts,
		forceKill: async () => { forceKilled++; },
	});
	assert.ok(lease);

	const stopped = await coord.stop(key, 40, 200);
	assert.equal(stopped, true);
	assert.equal(lease.cts.token.isCancellationRequested, true);
	assert.equal(forceKilled, 1);
	assert.equal(coord.isBusy(key), false);

	assert.equal(await coord.stop(key, 40), false);
});

test('Concurrent UI acquires serialize strictly without TOCTOU overlap or leaked locks', async () => {
	const coord = new SessionTurnCoordinator();
	const key = 'antigravity:concurrent';
	const order: string[] = [];

	const p1 = coord.acquire({ key, createCts: createFakeCts, graceTimeoutMs: 50 }).then(async l => {
		assert.ok(l);
		order.push('start-1');
		await delay(20);
		order.push('end-1');
		coord.release(l);
	});
	const p2 = coord.acquire({ key, createCts: createFakeCts, graceTimeoutMs: 100 }).then(async l => {
		assert.ok(l);
		order.push('start-2');
		coord.release(l);
	});

	await Promise.all([p1, p2]);
	assert.deepEqual(order, ['start-1', 'end-1', 'start-2']);
	assert.equal(coord.isBusy(key), false);
});

test('External cancellation while waiting in acquire() aborts cleanly without stealing lock', async () => {
	const coord = new SessionTurnCoordinator();
	const key = 'antigravity:ext-cancel';

	const first = await coord.acquire({ key, createCts: createFakeCts });
	assert.ok(first);

	const callerCts = createFakeCts();
	const waiting = coord.acquire({
		key,
		createCts: createFakeCts,
		externalToken: callerCts.token,
	});
	await delay(15);
	callerCts.cancel();

	const res = await waiting;
	assert.equal(res, undefined);
	assert.equal(coord.get(key)?.id, first.id);

	coord.release(first);
	assert.equal(coord.isBusy(key), false);
});

test('UI turn cleanly interrupts an active live UI turn (supportsInterruptions) with bounded grace', async () => {
	const coord = new SessionTurnCoordinator();
	const key = 'antigravity:interrupt';

	const first = await coord.acquire({ key, createCts: createFakeCts });
	assert.ok(first);
	first.cts.token.onCancellationRequested(() => {
		setTimeout(() => coord.release(first), 10);
	});

	const reasons: TurnPreemptReason[] = [];
	const second = await coord.acquire({
		key,
		createCts: createFakeCts,
		onPreempt: (_prev, reason) => reasons.push(reason),
		graceTimeoutMs: 500,
	});
	assert.ok(second);
	assert.deepEqual(reasons, ['interrupted']);
	assert.equal(first.cts.token.isCancellationRequested, true);
	assert.equal(coord.get(key)?.id, second.id);
	coord.release(second);
	assert.equal(coord.isBusy(key), false);
});

test('forceRelease cancels, invokes forceKill once, and immediately clears lock', async () => {
	const coord = new SessionTurnCoordinator();
	const key = 'antigravity:kill';
	let forceKilled = 0;

	const lease = await coord.acquire({
		key,
		createCts: createFakeCts,
		forceKill: async () => { forceKilled++; },
	});
	assert.ok(lease);

	const released = await coord.forceRelease(key, 200);
	assert.equal(released, true);
	assert.equal(lease.cts.token.isCancellationRequested, true);
	assert.equal(forceKilled, 1);
	assert.equal(coord.isBusy(key), false);

	// Subsequent stale release is a safe no-op
	coord.release(lease);
	assert.equal(coord.isBusy(key), false);
});

test('turnTimeoutMs auto-cancels, aborts abortSignal, and force-kills wedged turns so sessions never deadlock forever', async () => {
	const coord = new SessionTurnCoordinator();
	const key = 'kilo:deadline-watchdog';
	let forceKills = 0;
	let signalAborted = false;

	const wedged = await coord.acquire({
		key,
		createCts: createFakeCts,
		turnTimeoutMs: 45,
		graceTimeoutMs: 30,
		forceKillTimeoutMs: 200,
		forceKill: async () => { forceKills += 1; },
	});
	assert.ok(wedged);
	wedged.abortSignal.addEventListener('abort', () => {
		signalAborted = true;
	}, { once: true });

	// Do NOT call coord.release(wedged) — watchdog must cancel, abort signal, forceKill, and evict lock!
	await delay(130);
	assert.equal(wedged.cts.token.isCancellationRequested, true);
	assert.equal(signalAborted, true);
	assert.equal(forceKills, 1);
	assert.equal(coord.isBusy(key), false);
});

test('cancelling a middle queued UI waiter preserves uiChains serialization between U1 and U3 (#67 P2-7)', async () => {
	const coord = new SessionTurnCoordinator();
	const key = 'claude:ui-chain-cancel';
	const order: string[] = [];

	const u1 = await coord.acquire({ key, createCts: createFakeCts });
	assert.ok(u1);
	order.push('u1-start');

	// U1 stays active while U1b (waiting on U1) and U2 (cancelled mid-wait) and U3 queue behind it
	let releaseU1!: () => void;
	u1.cts.token.onCancellationRequested(() => {
		setTimeout(() => {
			order.push('u1-released');
			coord.release(u1);
			releaseU1?.();
		}, 40);
	});

	const u1bPromise = coord.acquire({ key, createCts: createFakeCts, graceTimeoutMs: 200 });
	await delay(5);

	const u2Ext = createFakeCts();
	const u2Promise = coord.acquire({ key, createCts: createFakeCts, externalToken: u2Ext.token, graceTimeoutMs: 200 });
	await delay(5);

	// Cancel U2 while U2 IS THE TAIL WAITER (`uiChains[key] === currentTail_2`) BEFORE U3 arrives (#78 item 2)!
	// `uiChains[key]` must stay pinned until U1b (`previousTail`) finishes so U3 arriving afterwards still waits behind U1b.
	u2Ext.cancel();
	assert.equal(await u2Promise, undefined);

	const u3Promise = coord.acquire({ key, createCts: createFakeCts, graceTimeoutMs: 200 });
	await delay(5);

	const u1b = await u1bPromise;
	assert.ok(u1b);
	order.push('u1b-acquired');
	u1b.cts.token.onCancellationRequested(() => {
		order.push('u1b-preempted-by-u3');
		coord.release(u1b);
	});

	const u3 = await u3Promise;
	assert.ok(u3);
	order.push('u3-acquired');
	coord.release(u3);

	assert.deepEqual(order, ['u1-start', 'u1-released', 'u1b-acquired', 'u1b-preempted-by-u3', 'u3-acquired']);
	assert.equal(coord.isBusy(key), false);
});
