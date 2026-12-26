/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import test from 'node:test';
import assert from 'node:assert/strict';
import {
	ByteBoundedLruCache,
	IdleSlotReaper,
	SshProcessGate,
	estimateUtf8Bytes,
	isForkPressureError,
	setBoundedMapEntry,
} from '../src/lruCache.ts';

test('ByteBoundedLruCache enforces entry count, byte cap, LRU recency, and TTL', async () => {
	const evicted: string[] = [];
	const cache = new ByteBoundedLruCache<string, string>({
		maxEntries: 3,
		maxBytes: 10,
		sizeOf: v => estimateUtf8Bytes(v),
		onEvict: key => evicted.push(key),
	});

	cache.set('a', '1234'); // 4 bytes
	cache.set('b', '5678'); // 8 bytes
	assert.equal(cache.get('a'), '1234'); // refresh 'a', so 'b' is oldest
	cache.set('c', '9012'); // 4+4+4=12 > 10 -> evicts 'b'
	assert.equal(cache.has('b'), false);
	assert.equal(cache.has('a'), true);
	assert.equal(cache.has('c'), true);
	assert.equal(cache.totalBytes, 8);
	assert.deepEqual(evicted, ['b']);

	// Oversized single entry is dropped rather than thrashing cache
	cache.set('huge', '12345678901');
	assert.equal(cache.has('huge'), false);
	assert.equal(cache.size, 2);

	// deleteMatching removes only matching entries
	assert.equal(cache.deleteMatching(k => k === 'a'), 1);
	assert.equal(cache.size, 1);
	assert.equal(cache.totalBytes, 4);

	// TTL expiry
	const ttlCache = new ByteBoundedLruCache<string, string>({
		maxEntries: 4,
		maxBytes: 1024,
		ttlMs: 15,
		sizeOf: v => estimateUtf8Bytes(v),
	});
	ttlCache.set('k', 'val');
	assert.equal(ttlCache.get('k'), 'val');
	await new Promise(resolve => setTimeout(resolve, 35));
	assert.equal(ttlCache.get('k'), undefined);
	assert.equal(ttlCache.totalBytes, 0);
});

test('setBoundedMapEntry caps map size using insertion/refresh LRU order', () => {
	const map = new Map<string, number>();
	setBoundedMapEntry(map, 'a', 1, 2);
	setBoundedMapEntry(map, 'b', 2, 2);
	setBoundedMapEntry(map, 'a', 10, 2); // refresh 'a'
	setBoundedMapEntry(map, 'c', 3, 2); // evicts 'b'
	assert.deepEqual([...map.entries()], [['a', 10], ['c', 3]]);
});

test('IdleSlotReaper defers reaping while busy and reaps once idle', async () => {
	const reaper = new IdleSlotReaper<string>();
	let busy = true;
	let reaped = 0;

	reaper.touch('slot1', 20, () => !busy, () => { reaped++; });
	await new Promise(resolve => setTimeout(resolve, 35));
	assert.equal(reaped, 0);

	busy = false;
	await new Promise(resolve => setTimeout(resolve, 45));
	assert.equal(reaped, 1);
	reaper.clear();
});

test('SshProcessGate enforces per-host and global caps and opens circuit on fork pressure', async () => {
	const gate = new SshProcessGate({
		maxGlobal: 3,
		maxPerHost: 2,
		breakerStepsMs: [40, 80],
	});

	const r1 = await gate.acquire('host-a');
	const r2 = await gate.acquire('host-a');
	assert.equal(gate.activeGlobal, 2);

	// 3rd acquire on host-a queues because maxPerHost=2
	let thirdAcquired = false;
	const p3 = gate.acquire('host-a').then(rel => {
		thirdAcquired = true;
		return rel;
	});

	// Meanwhile host-b can still acquire up to global cap 3
	const rb = await gate.acquire('host-b');
	assert.equal(gate.activeGlobal, 3);
	assert.equal(thirdAcquired, false);

	r1();
	const r3 = await p3;
	assert.equal(thirdAcquired, true);
	assert.equal(gate.activeGlobal, 3);

	r2();
	r3();
	rb();
	assert.equal(gate.activeGlobal, 0);

	// Fork pressure triggers circuit breaker
	const eagain = Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' });
	assert.equal(isForkPressureError(eagain), true);
	assert.equal(isForkPressureError(new Error('normal error')), false);
	gate.recordForkFailure(eagain);
	assert.equal(gate.isCircuitOpen(), true);
	await assert.rejects(() => gate.acquire('host-a'), /EAGAIN\/ENOMEM pressure/);

	// After cooldown window, gate accepts again and resets on success
	await new Promise(resolve => setTimeout(resolve, 55));
	assert.equal(gate.isCircuitOpen(), false);
	const afterCooldown = await gate.acquire('host-a');
	gate.recordSuccess();
	afterCooldown();
});
