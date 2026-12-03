'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

function localEndpoints() {
  if (process.platform === 'win32') return ['\\\\.\\pipe\\codex-ipc'];
  const dir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'ipc');
  const uid = process.getuid();
  const legacy = path.join(os.tmpdir(), 'codex-ipc', `ipc-${uid}.sock`);
  const endpoints = [path.join(dir, 'ipc.sock'), legacy];
  if (Buffer.byteLength(endpoints[0]) > 100) {
    try {
      const key = createHash('sha256').update(fs.realpathSync(dir)).digest('hex');
      endpoints[0] = path.join('/tmp', `codex-ipc-${uid}`, key, 'ipc.sock');
    } catch (_) { /* The router has not created its endpoint. */ }
  }
  return endpoints.filter((endpoint) => {
    const info = fs.statSync(endpoint, { throwIfNoEntry: false });
    return info?.isSocket() && info.uid === uid;
  });
}

// Ask the same desktop/extension router used by the official panel. A writer lock alone
// cannot tell whether a peer can supply live history and accept input from the panel.
function discoverOwner(endpoint, threadId) {
  return new Promise((resolve) => {
    const socket = net.createConnection(endpoint);
    const timeout = setTimeout(() => finish(false), 800);
    let input = Buffer.alloc(0);
    let clientId;
    let requestId;
    const finish = (found) => {
      clearTimeout(timeout);
      socket.destroy();
      resolve(found);
    };
    const send = (method, version, params) => {
      requestId = randomUUID();
      const message = Buffer.from(JSON.stringify({
        type: 'request', requestId, sourceClientId: clientId || 'initializing-client',
        version, method, params,
      }));
      const size = Buffer.alloc(4);
      size.writeUInt32LE(message.length);
      socket.write(Buffer.concat([size, message]));
    };
    socket.on('connect', () => send('initialize', 0, { clientType: 'vscode' }));
    socket.on('error', () => finish(false));
    socket.on('end', () => finish(false));
    socket.on('data', (chunk) => {
      input = Buffer.concat([input, chunk]);
      while (input.length >= 4) {
        const length = input.readUInt32LE();
        if (length === 0 || length > 4 * 1024 * 1024) return finish(false);
        if (input.length < 4 + length) return;
        let reply;
        try { reply = JSON.parse(input.toString('utf8', 4, 4 + length)); }
        catch (_) { return finish(false); }
        input = input.subarray(4 + length);
        if (reply.type !== 'response' || reply.requestId !== requestId) continue;
        if (!clientId) {
          clientId = reply.result?.clientId;
          if (!clientId) return finish(false);
          send('thread-owner-discovery', 1, { hostId: 'local', conversationId: threadId });
        } else {
          return finish(reply.resultType === 'success' && Boolean(reply.handledByClientId));
        }
      }
    });
  });
}

async function hasCodexOwner(threadId) {
  const results = await Promise.all(localEndpoints().map((endpoint) => discoverOwner(endpoint, threadId)));
  return results.includes(true);
}

module.exports = { hasCodexOwner };
