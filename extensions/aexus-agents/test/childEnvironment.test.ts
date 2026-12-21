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

test('Build children cannot inherit Work endpoints or credentials, regardless of key casing', () => {
	const keep = { PATH: '/usr/bin', AGENTS_SOCKET_DIR: '/build', AEXUS_CODE_WINDOW: '123' };
	const inherited = { ...keep, AEXUS_BOT_HOME: '/work', aexus_bot_token: 'secret', AEXUS_BOT_WEB_PORT: '1234', AGENTS_SOCKET: '/work.sock', Agents_Socket: 'socket' };
	assert.deepEqual(stripAdeControlEnv(inherited), keep);
	assert.equal(inherited.aexus_bot_token, 'secret');
});
