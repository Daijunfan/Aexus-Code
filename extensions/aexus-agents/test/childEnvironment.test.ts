/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripAdeControlEnv } from '../src/agentEnvIsolation.ts';

test('standalone engines discard inherited dispatch credentials while preserving the caller environment', () => {
	const inherited = { PATH: '/usr/bin', ADE_AGENT_TOKEN: 'fixture', ADE_CONTROL_SOCKET: '/fixture', AEXUS_ADE_TOKEN: 'fixture' };
	assert.deepEqual(stripAdeControlEnv(inherited), { PATH: '/usr/bin' });
	assert.equal(inherited.ADE_AGENT_TOKEN, 'fixture');
});
