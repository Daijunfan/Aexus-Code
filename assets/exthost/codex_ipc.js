'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const MAX_IPC_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_IPC_BUFFER_BYTES = MAX_IPC_FRAME_BYTES + 65536;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function codexHomeDir() {
  const custom = process.env.CODEX_HOME;
  if (typeof custom === 'string' && custom.trim()) {
    return path.resolve(custom.trim());
  }
  return path.join(os.homedir(), '.codex');
}

function localEndpoints() {
  if (process.platform === 'win32') return ['\\\\.\\pipe\\codex-ipc'];

  const dir = path.join(codexHomeDir(), 'ipc');
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const candidates = [];

  let primary = path.join(dir, 'ipc.sock');
  if (Buffer.byteLength(primary) > 100) {
    try {
      const key = createHash('sha256').update(fs.realpathSync(dir)).digest('hex');
      primary = path.join('/tmp', `codex-ipc-${uid}`, key, 'ipc.sock');
    } catch (_) {
      // Router directory may not exist yet.
    }
  }
  candidates.push(primary);

  const tmpSuffix = uid >= 0 ? `ipc-${uid}.sock` : 'ipc.sock';
  candidates.push(path.join(os.tmpdir(), 'codex-ipc', tmpSuffix));
  candidates.push(path.join('/tmp', 'codex-ipc', tmpSuffix));
  if (uid >= 0) {
    candidates.push(path.join(os.tmpdir(), 'codex-ipc', 'ipc.sock'));
    candidates.push(path.join('/tmp', 'codex-ipc', 'ipc.sock'));
  }

  const seen = new Set();
  const valid = [];
  for (const endpoint of candidates) {
    if (!endpoint || seen.has(endpoint)) continue;
    seen.add(endpoint);
    try {
      const info = fs.lstatSync(endpoint);
      if (info && info.isSocket() && (uid < 0 || info.uid === uid)) {
        valid.push(endpoint);
      }
    } catch (_) {
      // Ignore missing or inaccessible socket path.
    }
  }
  return valid;
}

// Queries the official Codex desktop/extension IPC router to check whether another live client
// owns `threadId` and can stream live turns & accept follower input.
function discoverOwnerDetailed(endpoint, threadId, hostId = 'local') {
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let socket;
    try {
      socket = net.createConnection(endpoint);
      if (typeof socket.unref === 'function') socket.unref();
    } catch (_) {
      resolve({ owned: false, routerAlive: false });
      return;
    }

    const finish = (owned, routerAlive) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { socket.destroy(); } catch (_) { /* ignore */ }
      resolve({ owned: Boolean(owned), routerAlive: Boolean(routerAlive) });
    };

    const timeout = setTimeout(() => finish(false, connected), 700);
    if (typeof timeout.unref === 'function') timeout.unref();

    let input = Buffer.alloc(0);
    let clientId = null;
    let requestId = null;

    const send = (method, version, params) => {
      if (settled || socket.destroyed) return;
      requestId = randomUUID();
      const message = Buffer.from(JSON.stringify({
        type: 'request',
        requestId,
        sourceClientId: clientId || 'initializing-client',
        version,
        method,
        params,
      }));
      const size = Buffer.alloc(4);
      size.writeUInt32LE(message.length);
      try {
        socket.write(Buffer.concat([size, message]));
      } catch (_) {
        finish(false, connected);
      }
    };

    socket.on('connect', () => {
      connected = true;
      send('initialize', 0, { clientType: 'vscode' });
    });
    socket.on('error', () => finish(false, false));
    socket.on('end', () => finish(false, connected));
    socket.on('close', () => finish(false, connected));
    socket.on('data', (chunk) => {
      if (!Buffer.isBuffer(chunk) || chunk.length === 0) return;
      if (input.length + chunk.length > MAX_IPC_BUFFER_BYTES) {
        finish(false, connected);
        return;
      }
      input = Buffer.concat([input, chunk]);
      while (input.length >= 4) {
        const length = input.readUInt32LE(0);
        if (length === 0 || length > MAX_IPC_FRAME_BYTES) {
          finish(false, connected);
          return;
        }
        if (input.length < 4 + length) return;
        let reply;
        try {
          reply = JSON.parse(input.toString('utf8', 4, 4 + length));
        } catch (_) {
          finish(false, connected);
          return;
        }
        input = input.subarray(4 + length);
        if (!reply || reply.type !== 'response' || reply.requestId !== requestId) continue;
        if (!clientId) {
          clientId = reply.result?.clientId;
          if (!clientId) {
            finish(false, true);
            return;
          }
          send('thread-owner-discovery', 1, {
            hostId: hostId || 'local',
            conversationId: threadId,
          });
        } else {
          const isOwned =
            reply.resultType === 'success' &&
            Boolean(reply.handledByClientId) &&
            reply.result !== false;
          finish(isOwned, true);
          return;
        }
      }
    });
  });
}

async function probeCodexOwnerStatus(threadId, hostId = 'local') {
  if (!threadId || typeof threadId !== 'string') {
    return { owned: false, routerAlive: false };
  }
  const trimmed = threadId.trim();
  if (!trimmed) {
    return { owned: false, routerAlive: false };
  }
  const endpoints = localEndpoints();
  if (endpoints.length === 0) {
    return { owned: false, routerAlive: false };
  }
  const results = await Promise.all(
    endpoints.map((endpoint) => discoverOwnerDetailed(endpoint, trimmed, hostId)),
  );
  return {
    owned: results.some((r) => r.owned),
    routerAlive: results.some((r) => r.routerAlive),
  };
}

async function hasCodexOwner(threadId, hostId = 'local') {
  const status = await probeCodexOwnerStatus(threadId, hostId);
  return status.owned;
}

function findLocalCodexRolloutFile(threadId) {
  if (typeof threadId !== 'string' || !UUID_RE.test(threadId.trim())) return null;
  const cleanId = threadId.trim().toLowerCase();
  const sessionsRoot = path.join(codexHomeDir(), 'sessions');
  const needle = cleanId;
  let bestPath = null;
  let bestMtime = -1;

  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (
        entry.isFile() &&
        entry.name.startsWith('rollout-') &&
        entry.name.endsWith('.jsonl') &&
        entry.name.toLowerCase().includes(needle)
      ) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= bestMtime) {
            bestMtime = st.mtimeMs;
            bestPath = full;
          }
        } catch (_) {
          // ignore transient unlink
        }
      }
    }
  };

  walk(sessionsRoot, 0);
  return bestPath;
}

function statCodexRolloutActivity(threadId) {
  const filePath = findLocalCodexRolloutFile(threadId);
  if (!filePath) return null;
  try {
    const st = fs.statSync(filePath);
    return {
      filePath,
      size: st.size,
      mtimeMs: Math.floor(st.mtimeMs),
    };
  } catch (_) {
    return null;
  }
}

module.exports = {
  hasCodexOwner,
  probeCodexOwnerStatus,
  findLocalCodexRolloutFile,
  statCodexRolloutActivity,
};
