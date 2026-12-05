'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { CANONICAL_ENGINE_EXTENSIONS, getCanonicalExtensionForEngine } = require('./ext_discovery');
const { openRemoteCloudPanel } = require('./remote_session_panel');
const { Uri } = require('./vscode_types');

const ENGINE_DISPLAY_NAMES = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  kilo: 'Kilo Code',
  cline: 'Cline',
  dsh: 'DeepSeek Harness',
  opencode: 'OpenCode',
  pi: 'Pi Coding Agent',
  gemini: 'Gemini CLI',
});

let cachedNodeSqlite = undefined;
function getNodeSqliteDatabaseSync() {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const mod = require('node:sqlite');
    cachedNodeSqlite = mod && typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch (_) {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

function withReadOnlySqlite(dbPath, queryFn) {
  if (!dbPath) return null;
  let stat;
  try {
    stat = fs.statSync(dbPath);
  } catch (_) {
    return null;
  }
  if (!stat.isFile() || stat.size < 100) return null;

  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (DatabaseSync) {
    const baseHref = pathToFileURL(path.resolve(dbPath)).href;
    const walExists = (() => {
      try {
        return fs.statSync(`${dbPath}-wal`).size > 0;
      } catch (_) {
        return false;
      }
    })();
    const modes = walExists ? ['?mode=ro', '?mode=ro&immutable=1'] : ['?mode=ro', '?mode=ro&immutable=1'];
    for (const suffix of modes) {
      let db = null;
      try {
        db = new DatabaseSync(`${baseHref}${suffix}`, { readOnly: true });
        // Probe page 1 immediately because SQLite defers WAL/-shm opening until prepare()
        db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
        return queryFn(db);
      } catch (_) {
        // Retry with immutable=1 when WAL-flagged DB has no -shm file
      } finally {
        if (db) {
          try { db.close(); } catch (_) { /* ignore */ }
        }
      }
    }
  }
  return null;
}

function querySqliteCliJsonFallback(dbPath, sql) {
  try {
    const out = execFileSync('sqlite3', ['-readonly', '-json', dbPath, sql], {
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 4 * 1024 * 1024,
    });
    const trimmed = String(out || '').trim();
    return trimmed ? JSON.parse(trimmed) : [];
  } catch (_) {
    return [];
  }
}

function buildResumeCliHint(engineKey, extSessionId) {
  const sid = extSessionId ? String(extSessionId).trim() : '';
  switch (engineKey) {
    case 'claude':
      return sid ? `claude --resume ${sid}` : 'claude';
    case 'codex':
      return sid ? `codex resume ${sid}` : 'codex';
    case 'opencode':
      return sid ? `opencode -s ${sid}` : 'opencode';
    case 'pi':
      return sid ? `pi --resume ${sid}` : 'pi';
    case 'antigravity':
      return 'agy';
    case 'cline':
      return 'cline';
    case 'kilo':
      return 'kilo';
    case 'dsh':
      return 'dsh';
    case 'gemini':
      return sid ? `gemini --resume ${sid}` : 'gemini';
    default:
      return engineKey;
  }
}

function escapeHtmlText(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeReadTextBounded(filePath, maxBytes = 1572864) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return '';
    if (st.size <= maxBytes) {
      return fs.readFileSync(filePath, 'utf8');
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const headLen = Math.floor(maxBytes * 0.25);
      const tailLen = maxBytes - headLen;
      const headBuf = Buffer.alloc(headLen);
      const tailBuf = Buffer.alloc(tailLen);
      const hn = fs.readSync(fd, headBuf, 0, headLen, 0);
      const tn = fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, st.size - tailLen));
      const headStr = headBuf.toString('utf8', 0, hn);
      const lastHeadNl = headStr.lastIndexOf('\n');
      const cleanHead = lastHeadNl >= 0 ? headStr.slice(0, lastHeadNl) : headStr;
      const tailRaw = tailBuf.toString('utf8', 0, tn);
      const firstNl = tailRaw.indexOf('\n');
      const tailStr = firstNl >= 0 ? tailRaw.slice(firstNl + 1) : tailRaw;
      return `${cleanHead}\n${tailStr}`;
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return '';
  }
}

function summarizeToolInput(input) {
  if (!input) return '';
  if (typeof input === 'string') {
    const clean = input.trim().replace(/\s+/g, ' ');
    return clean.length > 96 ? `${clean.slice(0, 96)}…` : clean;
  }
  if (typeof input !== 'object') return '';
  for (const key of [
    'file_path', 'filePath', 'path', 'Path', 'TargetFile', 'AbsolutePath',
    'command', 'CommandLine', 'cmd', 'pattern', 'query', 'url', 'title',
  ]) {
    if (typeof input[key] === 'string' && input[key].trim()) {
      const val = input[key].trim().replace(/\s+/g, ' ');
      return val.length > 96 ? `${val.slice(0, 96)}…` : val;
    }
  }
  return '';
}

function extractStructuredContent(content) {
  if (typeof content === 'string') {
    return { text: content.trim(), thinking: '', tools: [] };
  }
  if (!Array.isArray(content)) {
    return { text: '', thinking: '', tools: [] };
  }
  const textParts = [];
  const thinkingParts = [];
  const tools = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'thinking' || item.type === 'reasoning') {
      const t = item.thinking || item.text || '';
      if (typeof t === 'string' && t.trim()) thinkingParts.push(t.trim());
    } else if (item.type === 'tool_use' || item.type === 'toolCall' || item.type === 'tool_call') {
      const name = item.name || item.tool || 'tool';
      const detail = summarizeToolInput(item.input || item.arguments || item.args);
      tools.push({ name: String(name), detail });
    } else if (typeof item.text === 'string' && item.text.trim()) {
      textParts.push(item.text.trim());
    } else if ((item.type === 'input_text' || item.type === 'output_text') && typeof item.text === 'string' && item.text.trim()) {
      textParts.push(item.text.trim());
    }
  }
  return {
    text: textParts.join('\n\n').trim(),
    thinking: thinkingParts.join('\n\n').trim(),
    tools,
  };
}

function stripAntigravityPromptWrappers(rawText) {
  const s = String(rawText || '');
  if (!s) return '';
  const userReqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(s);
  if (userReqMatch && userReqMatch[1] !== undefined) {
    return userReqMatch[1].trim();
  }
  return s
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*$/i, '')
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*$/i, '')
    .trim();
}

function normalizeEpochMs(n) {
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 1e16) return Math.floor(n / 1e6); // 19-digit Unix nanoseconds
  if (n > 1e13) return Math.floor(n / 1e3); // 16-digit Unix microseconds
  if (n < 1e11) return Math.floor(n * 1000); // 10-digit Unix seconds
  return Math.floor(n);
}

function formatIsoShort(ts) {
  if (!ts) return '';
  if (typeof ts === 'number') {
    const ms = normalizeEpochMs(ts);
    if (ms <= 946684800000) return '';
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString().replace('T', ' ').slice(0, 19);
  }
  const s = String(ts).trim();
  if (!s) return '';
  if (/^\d{10,20}$/.test(s)) {
    const ms = normalizeEpochMs(Number(s));
    if (ms <= 946684800000) return '';
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString().replace('T', ' ').slice(0, 19);
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) {
    return d.toISOString().replace('T', ' ').slice(0, 19);
  }
  return s.slice(0, 24);
}

function findMatchingFileRecursive(rootDir, maxDepth, matcher) {
  if (!rootDir || maxDepth < 0) return null;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  for (const e of entries) {
    const full = path.join(rootDir, e.name);
    if (e.isFile() && matcher(e.name, full)) return full;
  }
  if (maxDepth === 0) return null;
  const subdirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).reverse();
  for (const d of subdirs) {
    const hit = findMatchingFileRecursive(path.join(rootDir, d.name), maxDepth - 1, matcher);
    if (hit) return hit;
  }
  return null;
}

function isSyntheticSystemNoise(clean) {
  return !clean
    || clean.startsWith('<local-command-')
    || clean.startsWith('<command-name>')
    || clean.startsWith('<system-reminder>')
    || clean.startsWith('<environment_context>')
    || clean.startsWith('The following is a <SYSTEM_MESSAGE>');
}

function loadOpencodeOrKiloSqliteSnapshot(dbPath, sid) {
  const turns = [];
  let isRunning = false;
  let detectedModel = '';

  const loaded = withReadOnlySqlite(dbPath, (db) => {
    let sessionCompacting = 0;
    try {
      const srow = db.prepare('SELECT time_updated, time_compacting FROM session WHERE id = ? LIMIT 1').get(sid);
      if (srow && srow.time_compacting && Number(srow.time_compacting) > 0) {
        sessionCompacting = Number(srow.time_compacting);
      }
    } catch (_) {
      // time_compacting optional on older schemas
    }

    const msgRows = db.prepare(
      'SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, rowid ASC LIMIT 240',
    ).all(sid);
    if (!Array.isArray(msgRows) || msgRows.length === 0) return false;

    const partRows = db.prepare(
      'SELECT message_id, time_created, data FROM part WHERE session_id = ? ORDER BY time_created ASC, rowid ASC LIMIT 1200',
    ).all(sid);

    const partsByMsg = new Map();
    for (const pr of (Array.isArray(partRows) ? partRows : [])) {
      const mid = pr.message_id ? String(pr.message_id) : '';
      if (!mid) continue;
      if (!partsByMsg.has(mid)) partsByMsg.set(mid, []);
      partsByMsg.get(mid).push(pr);
    }

    let lastMsgData = null;
    let lastActivityMs = sessionCompacting;

    for (const mr of msgRows) {
      let mdata = {};
      try { mdata = JSON.parse(String(mr.data || '{}')); } catch (_) { mdata = {}; }
      lastMsgData = mdata;
      const role = mdata.role === 'user' ? 'user' : (mdata.role === 'assistant' ? 'assistant' : null);
      if (!role) continue;

      const createdMs = Number(mr.time_created || mdata.time?.created || 0);
      if (createdMs > lastActivityMs) lastActivityMs = createdMs;
      if (!detectedModel) {
        detectedModel = mdata.modelID || mdata.model?.modelID || '';
      }

      const mparts = partsByMsg.get(String(mr.id)) || [];
      const texts = [];
      const thinkings = [];
      const tools = [];

      for (const pr of mparts) {
        let pdata = {};
        try { pdata = JSON.parse(String(pr.data || '{}')); } catch (_) { continue; }
        const pTime = Number(pr.time_created || pdata.time?.end || pdata.time?.start || 0);
        if (pTime > lastActivityMs) lastActivityMs = pTime;

        if (pdata.type === 'text' && typeof pdata.text === 'string' && pdata.text.trim()) {
          texts.push(pdata.text.trim());
        } else if (pdata.type === 'reasoning' && typeof pdata.text === 'string' && pdata.text.trim()) {
          thinkings.push(pdata.text.trim());
        } else if (pdata.type === 'tool') {
          const toolName = pdata.tool || pdata.name || 'tool';
          const detail =
            pdata.state?.title ||
            summarizeToolInput(pdata.state?.input) ||
            '';
          const status = pdata.state?.status || '';
          tools.push({ name: String(toolName), detail: String(detail), status: String(status) });
        }
      }

      if (texts.length === 0 && typeof mdata.text === 'string' && mdata.text.trim()) {
        texts.push(mdata.text.trim());
      }

      const combinedText = texts.join('\n\n').trim();
      const combinedThinking = thinkings.join('\n\n').trim();
      if (!combinedText && !combinedThinking && tools.length === 0) continue;

      const prev = turns.length > 0 ? turns[turns.length - 1] : null;
      if (role === 'assistant' && prev && prev.role === 'assistant' && !prev.text && !combinedText) {
        prev.tools.push(...tools);
        if (combinedThinking) {
          prev.thinking = prev.thinking ? `${prev.thinking}\n\n${combinedThinking}` : combinedThinking;
        }
      } else {
        turns.push({
          role,
          text: combinedText.length > 16000 ? `${combinedText.slice(0, 16000)}\n…` : combinedText,
          thinking: combinedThinking.length > 4000 ? `${combinedThinking.slice(0, 4000)}\n…` : combinedThinking,
          tools,
          model: role === 'assistant' ? (mdata.modelID || detectedModel || '') : '',
          timestamp: formatIsoShort(createdMs),
        });
      }
    }

    if (Date.now() - lastActivityMs <= 120000) {
      if (sessionCompacting > 0) {
        isRunning = true;
      } else if (lastMsgData && !lastMsgData.error && !lastMsgData.aborted && !lastMsgData.cancelled) {
        if (lastMsgData.role === 'user' || lastMsgData.role === 'tool') {
          isRunning = true;
        } else if (lastMsgData.role === 'assistant') {
          const fin = String(lastMsgData.finish || '').toLowerCase();
          if (fin === 'tool-calls' || fin === 'tool_calls' || fin === 'tool_use') {
            isRunning = true;
          } else if (!fin && !(Number(lastMsgData.time?.completed) > 0)) {
            isRunning = true;
          }
        }
      }
    }
    return turns.length > 0;
  });

  if (!loaded && turns.length === 0 && /^[A-Za-z0-9._-]+$/.test(sid)) {
    const safeSid = sid.replace(/'/g, "''");
    const rows = querySqliteCliJsonFallback(
      dbPath,
      `SELECT m.id, m.time_created, m.data AS mdata, p.data AS pdata FROM message m LEFT JOIN part p ON p.message_id = m.id WHERE m.session_id = '${safeSid}' ORDER BY m.time_created ASC, p.rowid ASC LIMIT 400;`,
    );
    const grouped = new Map();
    for (const r of rows) {
      const mid = String(r.id || '');
      if (!mid) continue;
      if (!grouped.has(mid)) grouped.set(mid, { tc: r.time_created, mdata: r.mdata, parts: [] });
      if (r.pdata) grouped.get(mid).parts.push(r.pdata);
    }
    for (const g of grouped.values()) {
      let md = {};
      try { md = JSON.parse(g.mdata || '{}'); } catch (_) { continue; }
      const role = md.role === 'user' ? 'user' : (md.role === 'assistant' ? 'assistant' : null);
      if (!role) continue;
      const texts = [];
      const tools = [];
      for (const rawP of g.parts) {
        try {
          const pd = JSON.parse(rawP);
          if (pd.type === 'text' && pd.text) texts.push(String(pd.text).trim());
          else if (pd.type === 'tool') tools.push({ name: String(pd.tool || 'tool'), detail: summarizeToolInput(pd.state?.input) });
        } catch (_) { /* ignore */ }
      }
      if (texts.length > 0 || tools.length > 0) {
        turns.push({ role, text: texts.join('\n\n'), thinking: '', tools, model: md.modelID || '', timestamp: formatIsoShort(g.tc) });
      }
    }
  }

  return { turns, isRunning, model: detectedModel };
}

function antigravitySharedStoreHasSession(sid) {
  if (!sid || !/^[A-Za-z0-9._-]+$/.test(sid)) return false;
  const home = os.homedir();
  const sharedRoots = [
    path.join(home, '.gemini', 'antigravity'),
    path.join(home, '.gemini', 'antigravity-cli'),
  ];
  for (const root of sharedRoots) {
    try {
      if (fs.statSync(path.join(root, 'conversations', `${sid}.db`)).isFile()) return true;
    } catch (_) { /* continue */ }
    try {
      if (fs.statSync(path.join(root, 'brain', sid)).isDirectory()) return true;
    } catch (_) { /* continue */ }
    const sumDb = path.join(root, 'conversation_summaries.db');
    const hit = withReadOnlySqlite(sumDb, (db) => {
      const row = db.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id = ? LIMIT 1').get(sid);
      return Boolean(row);
    });
    if (hit) return true;
  }
  return false;
}

function loadAntigravitySnapshot(sid) {
  const home = os.homedir();
  const agyHomes = [
    path.join(home, '.gemini', 'antigravity'),
    path.join(home, '.gemini', 'antigravity-cli'),
    path.join(home, '.gemini', 'antigravity-ide'),
    path.join(home, '.gemini', 'gemini'),
    path.join(home, '.local', 'share', 'devspace', 'agy-home'),
  ];

  const turns = [];
  let isRunning = false;
  let detectedModel = '';
  const now = Date.now();

  // 1. Check live running status + FTS / preview metadata across Antigravity homes
  let ftsFallbackChunks = [];
  let summaryPreview = null;

  for (const root of agyHomes) {
    // Check conversations/<sid>.db-wal BEFORE opening SQLite so we never mistake read-only -shm touch for write activity
    const convDb = path.join(root, 'conversations', `${sid}.db`);
    const convWal = `${convDb}-wal`;
    try {
      const walStat = fs.statSync(convWal);
      if (walStat.size > 0 && now - walStat.mtimeMs <= 90000) {
        isRunning = true;
      }
    } catch (_) { /* ignore */ }

    if (!isRunning) {
      withReadOnlySqlite(convDb, (db) => {
        const lastStep = db.prepare('SELECT status FROM steps ORDER BY idx DESC LIMIT 1').get();
        if (lastStep && (lastStep.status === 1 || lastStep.status === 2 || lastStep.status === 4)) {
          isRunning = true;
        }
      });
    }

    const sumDb = path.join(root, 'conversation_summaries.db');
    withReadOnlySqlite(sumDb, (db) => {
      const row = db.prepare(
        'SELECT title, preview, status, not_fully_idle, last_modified_time FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
      ).get(sid);
      if (row) {
        const st = String(row.status || '');
        const nfi = row.not_fully_idle === 1 || row.not_fully_idle === true || row.not_fully_idle === '1' || row.not_fully_idle === 'true';
        if (
          st === 'CASCADE_RUN_STATUS_RUNNING' ||
          st === 'CASCADE_RUN_STATUS_BUSY' ||
          st === 'CASCADE_RUN_STATUS_CANCELING' ||
          nfi
        ) {
          isRunning = true;
        }
        if (!summaryPreview && row.preview && String(row.preview).trim()) {
          summaryPreview = {
            title: String(row.title || '').trim(),
            preview: String(row.preview || '').trim(),
            ts: row.last_modified_time || '',
          };
        }
      }
      if (ftsFallbackChunks.length === 0) {
        try {
          const ftsRows = db.prepare(
            'SELECT chunk_index, user_body, agent_body, last_modified_time FROM conversations_fts WHERE conversation_id = ? ORDER BY chunk_index ASC LIMIT 80',
          ).all(sid);
          if (Array.isArray(ftsRows) && ftsRows.length > 0) {
            ftsFallbackChunks = ftsRows;
          }
        } catch (_) { /* FTS table optional */ }
      }
    });
  }

  // 2. Primary transcript JSONL in brain/<sid>/.system_generated/logs/
  for (const root of agyHomes) {
    const brainDir = path.join(root, 'brain', sid);
    try {
      if (!fs.statSync(brainDir).isDirectory()) continue;
    } catch (_) {
      continue;
    }

    const sysGen = path.join(brainDir, '.system_generated');
    for (const sub of ['logs', 'steps', 'tasks']) {
      try {
        const st = fs.statSync(path.join(sysGen, sub));
        if (now - st.mtimeMs <= 45000) isRunning = true;
      } catch (_) { /* ignore */ }
    }

    const logsDir = path.join(sysGen, 'logs');
    const logFile = ['transcript_full.jsonl', 'transcript.jsonl']
      .map((n) => path.join(logsDir, n))
      .find((p) => {
        try {
          const st = fs.statSync(p);
          if (st.isFile() && now - st.mtimeMs <= 45000) isRunning = true;
          return st.isFile() && st.size > 0;
        } catch (_) {
          return false;
        }
      });

    if (logFile) {
      let pendingAssistant = null;
      const flushAssistant = () => {
        if (!pendingAssistant) return;
        if (pendingAssistant.text || pendingAssistant.thinking || pendingAssistant.tools.length > 0) {
          turns.push(pendingAssistant);
        }
        pendingAssistant = null;
      };

      for (const line of safeReadTextBounded(logFile, 2 * 1024 * 1024).split('\n')) {
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch (_) {
          continue;
        }
        if (!obj || typeof obj !== 'object') continue;
        const evType = String(obj.type || '').toUpperCase();
        const ts = formatIsoShort(obj.created_at || obj.timestamp || '');

        if (evType === 'SYSTEM_MESSAGE' || evType === 'CHECKPOINT' || evType === 'GENERIC') {
          continue;
        }

        if (evType === 'USER_INPUT' || String(obj.source || '').toUpperCase() === 'USER_EXPLICIT' || String(obj.role || '').toLowerCase() === 'user') {
          const rawUser = typeof obj.content === 'string'
            ? obj.content
            : (typeof obj.text === 'string' ? obj.text : extractStructuredContent(obj.parts || obj.message?.content).text);
          const cleanUser = stripAntigravityPromptWrappers(rawUser);
          if (cleanUser && !isSyntheticSystemNoise(cleanUser)) {
            flushAssistant();
            turns.push({
              role: 'user',
              text: cleanUser.length > 12000 ? `${cleanUser.slice(0, 12000)}\n…` : cleanUser,
              thinking: '',
              tools: [],
              model: '',
              timestamp: ts,
            });
          }
          continue;
        }

        if (evType === 'PLANNER_RESPONSE' || String(obj.source || '').toUpperCase() === 'MODEL' || String(obj.role || '').toLowerCase() === 'assistant') {
          if (obj.model && !detectedModel) detectedModel = String(obj.model);
          const respText = String(obj.content || obj.response || obj.text || '').trim();
          const thinkingText = String(obj.thinking || '').trim();
          const stepTools = [];
          if (Array.isArray(obj.tool_calls)) {
            for (const tc of obj.tool_calls) {
              if (!tc || typeof tc !== 'object') continue;
              const name = tc.name || tc.tool || 'tool';
              const detail = summarizeToolInput(tc.args || tc.arguments || tc.input);
              stepTools.push({ name: String(name), detail });
            }
          }

          if (!pendingAssistant) {
            pendingAssistant = {
              role: 'assistant',
              text: '',
              thinking: '',
              tools: [],
              model: obj.model ? String(obj.model) : detectedModel,
              timestamp: ts,
            };
          }
          if (ts) pendingAssistant.timestamp = ts;
          if (obj.model) pendingAssistant.model = String(obj.model);
          if (thinkingText && pendingAssistant.thinking.length < 3500) {
            pendingAssistant.thinking = pendingAssistant.thinking
              ? `${pendingAssistant.thinking}\n\n${thinkingText}`
              : thinkingText;
          }
          if (stepTools.length > 0) {
            pendingAssistant.tools.push(...stepTools);
          }
          if (respText) {
            pendingAssistant.text = pendingAssistant.text
              ? `${pendingAssistant.text}\n\n${respText}`
              : respText;
            if (stepTools.length === 0) {
              flushAssistant();
            }
          }
          continue;
        }

        if (evType === 'ERROR_MESSAGE' && obj.error) {
          if (!pendingAssistant) {
            pendingAssistant = { role: 'assistant', text: '', thinking: '', tools: [], model: detectedModel, timestamp: ts };
          }
          pendingAssistant.text = pendingAssistant.text
            ? `${pendingAssistant.text}\n\n> **Error:** ${String(obj.error).trim()}`
            : `> **Error:** ${String(obj.error).trim()}`;
          flushAssistant();
        }
      }
      flushAssistant();
    }

    if (turns.length === 0) {
      for (const docName of ['walkthrough.md', 'implementation_plan.md', 'task.md']) {
        const p = path.join(brainDir, docName);
        const txt = safeReadTextBounded(p, 131072);
        if (txt.trim()) {
          turns.push({
            role: 'assistant',
            text: `### ${docName}\n\n${txt.trim()}`,
            thinking: '',
            tools: [],
            model: detectedModel,
            timestamp: '',
          });
        }
      }
    }
    if (turns.length > 0) break;
  }

  // 3. Fallback to conversations/<sid>.db steps & conversation_summaries.db conversations_fts
  if (turns.length === 0) {
    for (const root of agyHomes) {
      const cdbPath = path.join(root, 'conversations', `${sid}.db`);
      withSqliteReadonly(cdbPath, (cdb) => {
        try {
          const srows = cdb.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx ASC LIMIT 400').all();
          for (const sr of (Array.isArray(srows) ? srows : [])) {
            const buf = Buffer.isBuffer(sr.step_payload)
              ? sr.step_payload
              : (sr.step_payload ? Buffer.from(String(sr.step_payload)) : null);
            if (!buf || buf.length === 0) continue;
            const rawTxt = buf.toString('utf8').trim();
            if (rawTxt.startsWith('{')) {
              try {
                const jobj = JSON.parse(rawTxt);
                if (sr.step_type === 14 || jobj.type === 'USER_INPUT') {
                  const u = stripAntigravityPromptWrappers(jobj.content || jobj.text || '');
                  if (u && !isSyntheticSystemNoise(u)) {
                    turns.push({ role: 'user', text: u.slice(0, 12000), thinking: '', tools: [], model: '', timestamp: '' });
                  }
                } else if (sr.step_type === 15 || jobj.type === 'PLANNER_RESPONSE') {
                  const a = String(jobj.content || jobj.text || '').trim();
                  if (a) {
                    turns.push({ role: 'assistant', text: a.slice(0, 16000), thinking: '', tools: [], model: detectedModel, timestamp: '' });
                  }
                }
              } catch (_) { /* ignore malformed JSON */ }
            }
          }
        } catch (_) { /* steps table optional */ }
      });
      if (turns.length > 0) break;
    }
  }

  if (turns.length === 0 && ftsFallbackChunks.length > 0) {
    let headerTs = '';
    for (const chunk of ftsFallbackChunks) {
      const cand = formatIsoShort(chunk.last_modified_time || '');
      if (Number(chunk.chunk_index) < 0 && cand) {
        headerTs = cand;
        break;
      }
    }
    for (const chunk of ftsFallbackChunks) {
      const ts = formatIsoShort(chunk.last_modified_time || '') || headerTs;
      const uBody = stripAntigravityPromptWrappers(chunk.user_body || '');
      const aBody = String(chunk.agent_body || '').trim();
      if (uBody && !isSyntheticSystemNoise(uBody)) {
        turns.push({
          role: 'user',
          text: uBody.length > 12000 ? `${uBody.slice(0, 12000)}\n…` : uBody,
          thinking: '',
          tools: [],
          model: '',
          timestamp: ts,
        });
      }
      if (aBody) {
        turns.push({
          role: 'assistant',
          text: aBody.length > 16000 ? `${aBody.slice(0, 16000)}\n…` : aBody,
          thinking: '',
          tools: [],
          model: detectedModel,
          timestamp: ts,
        });
      }
    }
  }

  if (turns.length === 0 && summaryPreview) {
    if (summaryPreview.title) {
      turns.push({
        role: 'user',
        text: summaryPreview.title,
        thinking: '',
        tools: [],
        model: '',
        timestamp: formatIsoShort(summaryPreview.ts),
      });
    }
    turns.push({
      role: 'assistant',
      text: summaryPreview.preview,
      thinking: '',
      tools: [],
      model: detectedModel,
      timestamp: formatIsoShort(summaryPreview.ts),
    });
  }

  return { turns, isRunning, model: detectedModel };
}

function loadLocalHistorySnapshot(engineKey, extSessionId, storageRoot) {
  if (!extSessionId || typeof extSessionId !== 'string') {
    return { messages: [], isRunning: false, model: '' };
  }
  const sid = extSessionId.trim();
  if (!sid || sid.includes('..') || sid.includes('/') || sid.includes('\\')) {
    return { messages: [], isRunning: false, model: '' };
  }
  const home = os.homedir();
  const out = [];
  let isRunning = false;
  let detectedModel = '';

  const pushTurn = (role, text, ts, extra = {}) => {
    const clean = String(text || '').trim();
    const thinking = String(extra.thinking || '').trim();
    const tools = Array.isArray(extra.tools) ? extra.tools : [];
    if (isSyntheticSystemNoise(clean) && !thinking && tools.length === 0) return;
    if (!clean && !thinking && tools.length === 0) return;
    const normRole = role === 'user' ? 'user' : 'assistant';
    const prev = out.length > 0 ? out[out.length - 1] : null;
    if (normRole === 'assistant' && prev && prev.role === 'assistant' && !prev.text && !clean) {
      prev.tools.push(...tools);
      if (thinking) prev.thinking = prev.thinking ? `${prev.thinking}\n\n${thinking}` : thinking;
      return;
    }
    out.push({
      role: normRole,
      text: clean.length > 16000 ? `${clean.slice(0, 16000)}\n…` : clean,
      thinking: thinking.length > 4000 ? `${thinking.slice(0, 4000)}\n…` : thinking,
      tools: tools.slice(0, 40),
      model: extra.model || '',
      timestamp: formatIsoShort(ts),
    });
  };

  if (engineKey === 'antigravity') {
    const snap = loadAntigravitySnapshot(sid);
    return {
      messages: snap.turns.length > 100 ? snap.turns.slice(snap.turns.length - 100) : snap.turns,
      isRunning: snap.isRunning,
      model: snap.model,
    };
  }

  if (engineKey === 'opencode' || engineKey === 'kilo') {
    const dbCandidates = [
      process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, engineKey, `${engineKey}.db`) : '',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, engineKey, `${engineKey}.db`) : '',
      path.join(home, '.local', 'share', engineKey, `${engineKey}.db`),
    ].filter(Boolean);

    for (const dbPath of dbCandidates) {
      const snap = loadOpencodeOrKiloSqliteSnapshot(dbPath, sid);
      if (snap.turns.length > 0) {
        return {
          messages: snap.turns.length > 100 ? snap.turns.slice(snap.turns.length - 100) : snap.turns,
          isRunning: snap.isRunning,
          model: snap.model,
        };
      }
    }

    if (engineKey === 'kilo') {
      const kiloGlobalBases = [
        path.join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code'),
        path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'kilocode.kilo-code'),
        path.join(home, '.config', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code'),
        storageRoot ? path.join(storageRoot, 'global', 'kilocode.kilo-code') : '',
      ].filter(Boolean);
      const kiloFile = kiloGlobalBases
        .flatMap((b) => [
          path.join(b, 'tasks', sid, 'ui_messages.json'),
          path.join(b, 'tasks', sid, 'api_conversation_history.json'),
        ])
        .find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } });
      if (kiloFile) {
        try {
          const parsed = JSON.parse(safeReadTextBounded(kiloFile));
          const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.messages) ? parsed.messages : []);
          for (const m of arr) {
            if (!m || typeof m !== 'object') continue;
            if (m.role === 'user' || m.role === 'assistant') {
              const s = extractStructuredContent(m.content);
              pushTurn(m.role, s.text || m.text || '', m.ts || m.timestamp || '', s);
            } else if (m.text && m.say !== 'api_req_started') {
              const role = (m.say === 'user_feedback' || m.say === 'task') ? 'user' : 'assistant';
              pushTurn(role, m.text, m.ts || '');
            }
          }
        } catch (_) { /* ignore */ }
      }
    }
  } else if (engineKey === 'claude') {
    const claudeRoot = process.env.CLAUDE_CONFIG_DIR ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : path.join(home, '.claude');
    const file = findMatchingFileRecursive(path.join(claudeRoot, 'projects'), 2, (name) => name === `${sid}.jsonl`);
    if (file) {
      let lastType = '';
      let lastHadToolUse = false;
      for (const line of safeReadTextBounded(file).split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.isMeta || obj.isSidechain) continue;
          if ((obj.type === 'user' || obj.type === 'assistant') && obj.message) {
            const model = obj.message.model || '';
            if (model && !detectedModel) detectedModel = model;
            const s = extractStructuredContent(obj.message.content);
            lastType = obj.type;
            lastHadToolUse = s.tools.length > 0;
            pushTurn(obj.type, s.text, obj.timestamp || '', { ...s, model });
          }
        } catch (_) { /* ignore partial line */ }
      }
      try {
        const st = fs.statSync(file);
        if (Date.now() - st.mtimeMs <= 60000 && (lastType === 'user' || lastHadToolUse)) {
          isRunning = true;
        }
      } catch (_) { /* ignore */ }
    }
  } else if (engineKey === 'codex') {
    const codexHome = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(home, '.codex');
    const needle = sid.toLowerCase();
    const file =
      findMatchingFileRecursive(path.join(codexHome, 'sessions'), 4, (n) => n.endsWith('.jsonl') && n.toLowerCase().includes(needle)) ||
      findMatchingFileRecursive(path.join(codexHome, 'archived_sessions'), 1, (n) => n.endsWith('.jsonl') && n.toLowerCase().includes(needle));
    if (file) {
      let openTurn = false;
      for (const line of safeReadTextBounded(file).split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'turn_context' && obj.payload?.model && !detectedModel) {
            detectedModel = String(obj.payload.model);
          } else if (obj.type === 'event_msg' && obj.payload) {
            if (obj.payload.type === 'task_started') openTurn = true;
            else if (obj.payload.type === 'task_complete' || obj.payload.type === 'turn_aborted') openTurn = false;
          } else if (obj.type === 'response_item' && obj.payload) {
            if (obj.payload.type === 'message') {
              const role = obj.payload.role === 'user' ? 'user' : (obj.payload.role === 'assistant' ? 'assistant' : null);
              if (role) {
                const s = extractStructuredContent(obj.payload.content);
                pushTurn(role, s.text, obj.timestamp || '', { ...s, model: detectedModel });
              }
            } else if (obj.payload.type === 'function_call' || obj.payload.type === 'custom_tool_call') {
              let parsedArgs = obj.payload.arguments || obj.payload.input || '';
              if (typeof parsedArgs === 'string') {
                try { parsedArgs = JSON.parse(parsedArgs); } catch (_) { /* keep string */ }
              }
              pushTurn('assistant', '', obj.timestamp || '', {
                tools: [{ name: String(obj.payload.name || 'tool'), detail: summarizeToolInput(parsedArgs) }],
                model: detectedModel,
              });
            }
          }
        } catch (_) { /* ignore */ }
      }
      try {
        const st = fs.statSync(file);
        if (openTurn && Date.now() - st.mtimeMs <= 90000) isRunning = true;
      } catch (_) { /* ignore */ }
    }
  } else if (engineKey === 'pi') {
    const needle = sid.toLowerCase();
    const piRoot = process.env.PI_CODING_AGENT_SESSION_DIR
      ? path.resolve(process.env.PI_CODING_AGENT_SESSION_DIR)
      : path.join(process.env.PI_CODING_AGENT_DIR ? path.resolve(process.env.PI_CODING_AGENT_DIR) : path.join(home, '.pi', 'agent'), 'sessions');
    const file = findMatchingFileRecursive(piRoot, 3, (n) => n.endsWith('.jsonl') && n.toLowerCase().includes(needle));
    if (file) {
      let lastStop = '';
      for (const line of safeReadTextBounded(file).split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'message' && obj.message && (obj.message.role === 'user' || obj.message.role === 'assistant')) {
            const s = extractStructuredContent(obj.message.content);
            const model = obj.message.model || '';
            if (model && !detectedModel) detectedModel = model;
            lastStop = obj.message.role === 'user' ? 'open' : String(obj.message.stopReason || '');
            pushTurn(obj.message.role, s.text, obj.timestamp || '', { ...s, model });
          }
        } catch (_) { /* ignore */ }
      }
      try {
        const st = fs.statSync(file);
        if (Date.now() - st.mtimeMs <= 60000 && (lastStop === 'open' || lastStop === 'toolUse' || lastStop === 'tool_use')) {
          isRunning = true;
        }
      } catch (_) { /* ignore */ }
    }
  } else if (engineKey === 'cline') {
    const vscodeGlobalBases = [
      path.join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev'),
      path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'saoudrizwan.claude-dev'),
      path.join(home, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev'),
      path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'saoudrizwan.claude-dev'),
      process.env.APPDATA ? path.join(process.env.APPDATA, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev') : '',
      storageRoot ? path.join(storageRoot, 'global', 'saoudrizwan.claude-dev') : '',
    ].filter(Boolean);
    const candidates = [
      path.join(home, '.cline', 'data', 'tasks', sid, 'ui_messages.json'),
      path.join(home, '.cline', 'data', 'sessions', sid, `${sid}.messages.json`),
      ...vscodeGlobalBases.map((b) => path.join(b, 'tasks', sid, 'ui_messages.json')),
      path.join(home, '.cline', 'data', 'tasks', sid, 'api_conversation_history.json'),
      ...vscodeGlobalBases.map((b) => path.join(b, 'tasks', sid, 'api_conversation_history.json')),
    ];
    const file = candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } });
    if (file) {
      try {
        const parsed = JSON.parse(safeReadTextBounded(file));
        const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.messages) ? parsed.messages : []);
        for (const m of arr) {
          if (!m || typeof m !== 'object') continue;
          if (typeof m.role === 'string' && (m.role === 'user' || m.role === 'assistant')) {
            const s = extractStructuredContent(m.content);
            pushTurn(m.role, s.text || m.text || '', m.timestamp || '', s);
          } else if (m.say === 'api_req_started') {
            continue;
          } else if (m.say === 'reasoning' && m.text) {
            pushTurn('assistant', '', m.ts || '', { thinking: String(m.text) });
          } else if (m.say === 'tool' || m.say === 'command') {
            pushTurn('assistant', '', m.ts || '', { tools: [{ name: m.say, detail: summarizeToolInput(m.text) }] });
          } else if (m.text) {
            const role = (m.say === 'task' || m.say === 'user_feedback') ? 'user' : 'assistant';
            pushTurn(role, m.text, m.ts || '');
          }
        }
        const last = arr[arr.length - 1];
        const st = fs.statSync(file);
        if (last && last.partial === true && Date.now() - st.mtimeMs <= 60000) {
          isRunning = true;
        }
      } catch (_) { /* ignore */ }
    }
  } else if (engineKey === 'dsh') {
    const needle = sid.toLowerCase();
    const dshHome = process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : path.join(home, '.dsh');
    const file =
      findMatchingFileRecursive(path.join(dshHome, 'sessions'), 2, (n) => n.endsWith('.jsonl') && n.toLowerCase().includes(needle)) ||
      findMatchingFileRecursive(path.join(home, '.deepseek-harness', 'sessions'), 2, (n) => n.endsWith('.jsonl') && n.toLowerCase().includes(needle));
    if (file) {
      for (const line of safeReadTextBounded(file).split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          const role = obj.role || obj.payload?.role;
          const rawContent = obj.content || obj.payload?.content || obj.text;
          if ((role === 'user' || role === 'assistant') && rawContent) {
            const s = typeof rawContent === 'string'
              ? { text: rawContent, thinking: '', tools: [] }
              : extractStructuredContent(rawContent);
            pushTurn(role, s.text, obj.timestamp || '', s);
          }
        } catch (_) { /* ignore */ }
      }
    }
    const projCacheFile = path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${sid}.json`);
    try {
      const st = fs.statSync(projCacheFile);
      if (st.isFile() && Date.now() - st.mtimeMs <= 90000) {
        const raw = JSON.parse(safeReadTextBounded(projCacheFile, 262144));
        const rows = raw?.record?.rows || raw?.rows || {};
        if (rows.approvalState?.val?.turnOpen === true || (typeof rows.turnBoundary?.val?.openTurnStartSeq === 'number' && rows.turnBoundary.val.openTurnStartSeq >= 0)) {
          isRunning = true;
        }
      }
    } catch (_) { /* ignore */ }
  } else if (engineKey === 'gemini') {
    const needle = sid.toLowerCase();
    const file = findMatchingFileRecursive(
      path.join(home, '.gemini', 'tmp'),
      3,
      (n) => n.startsWith('session-') && n.endsWith('.json') && n.toLowerCase().includes(needle),
    );
    if (file) {
      try {
        const parsed = JSON.parse(safeReadTextBounded(file));
        const msgs = Array.isArray(parsed?.messages) ? parsed.messages : [];
        for (const m of msgs) {
          if (!m || typeof m !== 'object') continue;
          const role = m.type === 'user' || m.role === 'user' ? 'user' : 'assistant';
          const text = typeof m.content === 'string' ? m.content : extractStructuredContent(m.content).text;
          pushTurn(role, text, m.timestamp || '');
        }
      } catch (_) { /* ignore */ }
    }
  }

  return {
    messages: out.length > 100 ? out.slice(out.length - 100) : out,
    isRunning,
    model: detectedModel,
  };
}

function loadLocalHistoryMessages(engineKey, extSessionId, storageRoot) {
  return loadLocalHistorySnapshot(engineKey, extSessionId, storageRoot).messages;
}

function computeHistoryFingerprint(snapshot) {
  const msgs = snapshot.messages || [];
  const last = msgs.length > 0 ? msgs[msgs.length - 1] : null;
  const lastSig = last
    ? `${last.role}:${(last.text || '').length}:${(last.thinking || '').length}:${(last.tools || []).length}:${last.timestamp || ''}`
    : 'empty';
  return `${msgs.length}|${snapshot.isRunning ? 1 : 0}|${snapshot.model || ''}|${lastSig}`;
}

function builtinViewerClientMain(state) {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage() {} };

  const badgeEl = document.getElementById('engine-badge');
  const statusPillEl = document.getElementById('status-pill');
  const statusLabelEl = document.getElementById('status-label');
  const modelBadgeEl = document.getElementById('model-badge');
  const titleEl = document.getElementById('session-title');
  const bannerEl = document.getElementById('status-banner');
  const metaItemsEl = document.getElementById('meta-items');
  const turnCounterEl = document.getElementById('turn-counter');
  const progressTrackEl = document.getElementById('progress-track');
  const streamEl = document.getElementById('msg-stream');
  const streamInnerEl = document.getElementById('stream-inner');
  const toastEl = document.getElementById('toast-msg');
  const btnCopyCli = document.getElementById('btn-copy-cli');
  const btnRefresh = document.getElementById('btn-refresh');
  const btnCopySid = document.getElementById('btn-copy-sid');
  const btnOpenExt = document.getElementById('btn-open-ext');
  const btnJumpLatest = document.getElementById('btn-jump-latest');

  let codeBlocksStore = [];
  let initialRendered = false;

  function esc(raw) {
    return String(raw == null ? '' : raw)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(text) {
    toastEl.textContent = text;
    setTimeout(() => {
      if (toastEl.textContent === text) toastEl.textContent = '';
    }, 2000);
  }

  function isScrolledNearBottom() {
    return (streamEl.scrollHeight - streamEl.scrollTop - streamEl.clientHeight) < 48;
  }

  const KW_SET = new Set([
    'fn', 'pub', 'let', 'mut', 'const', 'var', 'function', 'async', 'await', 'return',
    'if', 'else', 'match', 'for', 'while', 'loop', 'in', 'of', 'break', 'continue',
    'struct', 'enum', 'impl', 'trait', 'use', 'mod', 'crate', 'super', 'self', 'Self',
    'class', 'interface', 'type', 'extends', 'implements', 'import', 'from', 'export',
    'default', 'try', 'catch', 'finally', 'throw', 'new', 'typeof', 'instanceof',
    'def', 'lambda', 'with', 'as', 'yield', 'pass', 'raise', 'True', 'False', 'None',
    'true', 'false', 'null', 'undefined', 'where', 'move', 'static', 'ref', 'package', 'func',
  ]);

  function highlightCodeHtml(rawCode, lang) {
    const l = String(lang || '').toLowerCase();
    if (l === 'diff' || l === 'patch') {
      return rawCode.split('\n').map((ln) => {
        const safe = esc(ln);
        if (ln.startsWith('+++') || ln.startsWith('---') || ln.startsWith('@@')) {
          return '<div class="diff-line diff-hunk">' + safe + '</div>';
        }
        if (ln.startsWith('+')) return '<div class="diff-line diff-add">' + safe + '</div>';
        if (ln.startsWith('-')) return '<div class="diff-line diff-del">' + safe + '</div>';
        return '<div class="diff-line">' + safe + '</div>';
      }).join('');
    }

    const tokenRe = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
    let out = '';
    let lastIdx = 0;
    let m;
    while ((m = tokenRe.exec(rawCode)) !== null) {
      if (m.index > lastIdx) {
        out += esc(rawCode.slice(lastIdx, m.index));
      }
      const tok = m[0];
      const nextCh = rawCode[m.index + tok.length] || '';
      if (tok.startsWith('//') || tok.startsWith('/*') || (tok.startsWith('#') && l !== 'rust' && l !== 'c' && l !== 'cpp')) {
        out += '<span class="tok-cmt">' + esc(tok) + '</span>';
      } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
        out += '<span class="tok-str">' + esc(tok) + '</span>';
      } else if (/^\d/.test(tok)) {
        out += '<span class="tok-num">' + esc(tok) + '</span>';
      } else if (KW_SET.has(tok)) {
        out += '<span class="tok-kw">' + esc(tok) + '</span>';
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(tok)) {
        out += '<span class="tok-typ">' + esc(tok) + '</span>';
      } else if (nextCh === '(') {
        out += '<span class="tok-fn">' + esc(tok) + '</span>';
      } else {
        out += esc(tok);
      }
      lastIdx = m.index + tok.length;
    }
    if (lastIdx < rawCode.length) {
      out += esc(rawCode.slice(lastIdx));
    }
    return out;
  }

  function maybeBuildFileLink(candidateText, displayHtml) {
    const m = /^((?:\/Users\/|\/home\/|\/tmp\/|\/private\/|crates\/|assets\/|src\/|scripts\/|tests\/)[A-Za-z0-9._\-/]+\.[A-Za-z0-9]{1,8})(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?)?$/.exec(candidateText.trim());
    if (!m) return null;
    const fpath = m[1];
    const line = m[2] || m[4] || '';
    const col = m[3] || m[5] || '';
    return '<a class="file-link" href="#" data-file-path="' + esc(fpath) + '"'
      + (line ? ' data-line="' + esc(line) + '"' : '')
      + (col ? ' data-col="' + esc(col) + '"' : '')
      + '>' + displayHtml + '</a>';
  }

  function renderInlineMarkdown(rawLine) {
    const codePlaceholders = [];
    const sentinelPrefix = '@@AEXUS_INLINE_CODE_';
    const withPlaceholders = String(rawLine || '').replace(/`([^`\n]+)`/g, (_m, inner) => {
      const idx = codePlaceholders.length;
      const safeInner = esc(inner);
      const codeHtml = '<code class="inline-code">' + safeInner + '</code>';
      const linked = maybeBuildFileLink(inner, codeHtml);
      codePlaceholders.push(linked || codeHtml);
      return sentinelPrefix + idx + '@@';
    });

    let html = esc(withPlaceholders);

    // Markdown links [label](url)
    html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, href) => {
      const rawHref = href.replace(/&amp;/g, '&');
      if (/^https?:\/\//i.test(rawHref)) {
        return '<a class="ext-link" href="#" data-ext-uri="' + esc(rawHref) + '">' + label + '</a>';
      }
      if (rawHref.startsWith('file://') || rawHref.startsWith('/')) {
        const cleanPath = rawHref.replace(/^file:\/\/(?:localhost)?/, '');
        let decodedPath = cleanPath;
        try { decodedPath = decodeURIComponent(cleanPath); } catch (_) { /* keep raw */ }
        return '<a class="file-link" href="#" data-file-path="' + esc(decodedPath) + '">' + label + '</a>';
      }
      return label;
    });

    // Standalone workspace file paths in prose
    html = html.replace(
      /(^|[\s(])((?:\/Users\/|\/home\/|crates\/|assets\/|scripts\/)[A-Za-z0-9._\-/]+\.[A-Za-z0-9]{1,8})(?::(\d+)(?::(\d+))?)?(?=[\s).,!?:;]|$)/g,
      (full, lead, fpath, ln, col) => {
        const label = esc(fpath + (ln ? ':' + ln + (col ? ':' + col : '') : ''));
        const link = maybeBuildFileLink(fpath + (ln ? ':' + ln + (col ? ':' + col : '') : ''), label);
        return link ? (lead + link) : full;
      },
    );

    // Bold & italic
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');

    // Restore inline code placeholders
    html = html.replace(/@@AEXUS_INLINE_CODE_(\d+)@@/g, (_m, i) => codePlaceholders[Number(i)] || '');
    return html;
  }

  function looksLikeUnifiedDiff(code) {
    const lines = code.split('\n');
    let diffMarkers = 0;
    for (let i = 0; i < Math.min(lines.length, 16); i++) {
      if (/^(?:@@ |diff --git |\+\+\+ |--- )/.test(lines[i])) diffMarkers++;
    }
    return diffMarkers >= 1;
  }

  function renderMarkdownToHtml(rawText) {
    const text = String(rawText || '').replace(/\r\n/g, '\n');
    if (!text.trim()) return '';

    const blocks = [];
    const fenceRe = /```([A-Za-z0-9_+.-]*)[ \t]*\n([\s\S]*?)(?:```|$)/g;
    let last = 0;
    let m;
    while ((m = fenceRe.exec(text)) !== null) {
      if (m.index > last) {
        blocks.push({ kind: 'prose', content: text.slice(last, m.index) });
      }
      blocks.push({ kind: 'code', lang: m[1] || '', content: m[2].replace(/\n$/, '') });
      last = m.index + m[0].length;
    }
    if (last < text.length) {
      blocks.push({ kind: 'prose', content: text.slice(last) });
    }

    const htmlParts = [];
    for (const blk of blocks) {
      if (blk.kind === 'code') {
        const isDiff = blk.lang.toLowerCase() === 'diff' || blk.lang.toLowerCase() === 'patch' || (!blk.lang && looksLikeUnifiedDiff(blk.content));
        const effectiveLang = isDiff ? 'diff' : (blk.lang || 'code');
        const codeId = codeBlocksStore.length;
        codeBlocksStore.push(blk.content);
        const bodyHtml = highlightCodeHtml(blk.content, effectiveLang);
        htmlParts.push(
          '<div class="code-card">'
          + '<div class="code-hdr">'
          + '<span class="code-lang">' + esc(effectiveLang) + '</span>'
          + '<button type="button" class="code-copy-btn" data-copy-code="' + codeId + '">'
          + '<span class="codicon codicon-copy"></span><span>Copy</span>'
          + '</button>'
          + '</div>'
          + (isDiff ? '<div class="diff-pre">' + bodyHtml + '</div>' : '<pre class="code-pre"><code>' + bodyHtml + '</code></pre>')
          + '</div>'
        );
        continue;
      }

      const lines = blk.content.split('\n');
      let i = 0;
      while (i < lines.length) {
        const ln = lines[i];
        const trimmed = ln.trim();
        if (!trimmed) { i++; continue; }

        if (/^\[Tool:\s*([^\]]+)\]$/.test(trimmed)) {
          const inlineTools = [];
          while (i < lines.length && /^\[Tool:\s*([^\]]+)\]$/.test(lines[i].trim())) {
            const tm = /^\[Tool:\s*([^\]]+)\]$/.exec(lines[i].trim());
            if (tm) inlineTools.push(tm[1]);
            i++;
          }
          htmlParts.push(
            '<details class="capsule"><summary><span class="codicon codicon-chevron-right chev"></span>'
            + '<span class="codicon codicon-tools"></span>'
            + '<span>Used ' + inlineTools.length + ' tool' + (inlineTools.length > 1 ? 's' : '') + ' (' + esc(inlineTools.slice(0, 3).join(', ')) + ')</span></summary>'
            + '<div class="capsule-body"><div class="tool-list">'
            + inlineTools.map((t) => '<div class="tool-item"><span class="tool-name">' + esc(t) + '</span></div>').join('')
            + '</div></div></details>'
          );
          continue;
        }

        const hm = /^(#{1,4})\s+(.+)$/.exec(trimmed);
        if (hm) {
          const lvl = hm[1].length;
          htmlParts.push('<h' + lvl + '>' + renderInlineMarkdown(hm[2]) + '</h' + lvl + '>');
          i++;
          continue;
        }

        if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]+\s*$/.test(lines[i + 1])) {
          const parseCells = (rowStr) => rowStr.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
          const headers = parseCells(lines[i]);
          i += 2;
          const rows = [];
          while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
            rows.push(parseCells(lines[i]));
            i++;
          }
          htmlParts.push(
            '<div class="md-table-wrap"><table class="md-table"><thead><tr>'
            + headers.map((h) => '<th>' + renderInlineMarkdown(h) + '</th>').join('')
            + '</tr></thead><tbody>'
            + rows.map((r) => '<tr>' + r.map((c) => '<td>' + renderInlineMarkdown(c) + '</td>').join('') + '</tr>').join('')
            + '</tbody></table></div>'
          );
          continue;
        }

        if (trimmed.startsWith('>')) {
          const qLines = [];
          while (i < lines.length && lines[i].trim().startsWith('>')) {
            qLines.push(lines[i].trim().replace(/^>\s?/, ''));
            i++;
          }
          htmlParts.push('<blockquote>' + qLines.map(renderInlineMarkdown).join('<br>') + '</blockquote>');
          continue;
        }

        if (/^[-*+]\s+/.test(trimmed)) {
          const items = [];
          while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
            items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
            i++;
          }
          htmlParts.push('<ul>' + items.map((it) => '<li>' + renderInlineMarkdown(it) + '</li>').join('') + '</ul>');
          continue;
        }

        if (/^\d+\.\s+/.test(trimmed)) {
          const items = [];
          while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
            items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
            i++;
          }
          htmlParts.push('<ol>' + items.map((it) => '<li>' + renderInlineMarkdown(it) + '</li>').join('') + '</ol>');
          continue;
        }

        const pLines = [];
        while (
          i < lines.length &&
          lines[i].trim() !== '' &&
          !/^(#{1,4}\s+|[-*+]\s+|\d+\.\s+|>\s?|\[Tool:\s*)/.test(lines[i].trim())
        ) {
          pLines.push(lines[i]);
          i++;
        }
        htmlParts.push('<p>' + pLines.map(renderInlineMarkdown).join('<br>') + '</p>');
      }
    }

    return htmlParts.join('');
  }

  function updateHeaderStatus(isRunning, model, turnCount) {
    state.isRunning = Boolean(isRunning);
    if (model) state.model = model;
    if (state.isRunning) {
      statusPillEl.classList.add('live');
      statusLabelEl.textContent = 'Running';
      progressTrackEl.classList.add('active');
    } else {
      statusPillEl.classList.remove('live');
      statusLabelEl.textContent = 'Idle';
      progressTrackEl.classList.remove('active');
    }
    if (state.model) {
      modelBadgeEl.hidden = false;
      modelBadgeEl.textContent = state.model;
    } else {
      modelBadgeEl.hidden = true;
    }
    turnCounterEl.textContent = turnCount > 0 ? (turnCount + (turnCount === 1 ? ' message' : ' messages')) : '';
  }

  function buildTurnElement(item, index) {
    const card = document.createElement('div');
    const isUser = item.role === 'user';
    card.className = 'turn ' + (isUser ? 'user' : 'assistant');
    card.dataset.turnIdx = String(index);

    const hdr = document.createElement('div');
    hdr.className = 'turn-header';

    const author = document.createElement('div');
    author.className = 'turn-author';
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.innerHTML = isUser
      ? '<span class="codicon codicon-comment-discussion"></span>'
      : '<span class="codicon codicon-sparkle"></span>';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = isUser ? 'You' : state.engineLabel;
    author.appendChild(avatar);
    author.appendChild(nameSpan);

    const meta = document.createElement('div');
    meta.className = 'turn-meta';
    if (!isUser && item.model) {
      const mSpan = document.createElement('span');
      mSpan.textContent = item.model;
      meta.appendChild(mSpan);
    }
    if (item.timestamp) {
      const tsSpan = document.createElement('span');
      tsSpan.textContent = item.timestamp;
      meta.appendChild(tsSpan);
    }

    hdr.appendChild(author);
    hdr.appendChild(meta);
    card.appendChild(hdr);

    if (item.thinking) {
      const thinkDet = document.createElement('details');
      thinkDet.className = 'capsule thinking-capsule';
      thinkDet.dataset.capsuleKey = 'thinking-' + index;
      const sum = document.createElement('summary');
      sum.innerHTML = '<span class="codicon codicon-chevron-right chev"></span><span class="codicon codicon-lightbulb"></span><span>Thought process</span>';
      const body = document.createElement('div');
      body.className = 'capsule-body md-body';
      body.innerHTML = renderMarkdownToHtml(item.thinking);
      thinkDet.appendChild(sum);
      thinkDet.appendChild(body);
      card.appendChild(thinkDet);
    }

    if (Array.isArray(item.tools) && item.tools.length > 0) {
      const toolDet = document.createElement('details');
      toolDet.className = 'capsule tool-capsule';
      toolDet.dataset.capsuleKey = 'tools-' + index;
      const uniqueNames = Array.from(new Set(item.tools.map((t) => t.name))).slice(0, 3);
      const sum = document.createElement('summary');
      sum.innerHTML = '<span class="codicon codicon-chevron-right chev"></span><span class="codicon codicon-tools"></span>'
        + '<span>Executed ' + item.tools.length + ' step' + (item.tools.length > 1 ? 's' : '')
        + (uniqueNames.length ? ' · ' + esc(uniqueNames.join(', ')) : '') + '</span>';
      const body = document.createElement('div');
      body.className = 'capsule-body';
      const list = document.createElement('div');
      list.className = 'tool-list';
      for (const t of item.tools) {
        const row = document.createElement('div');
        row.className = 'tool-item';
        row.innerHTML = '<span class="tool-name">' + esc(t.name) + '</span>'
          + (t.detail ? '<span class="tool-detail">' + esc(t.detail) + '</span>' : '');
        list.appendChild(row);
      }
      body.appendChild(list);
      toolDet.appendChild(sum);
      toolDet.appendChild(body);
      card.appendChild(toolDet);
    }

    if (item.text) {
      const body = document.createElement('div');
      body.className = 'md-body';
      body.innerHTML = renderMarkdownToHtml(item.text);
      card.appendChild(body);
    }

    return card;
  }

  function renderTranscript(items, isRunning, model, forceScrollBottom) {
    const shouldAutoScroll = forceScrollBottom || !initialRendered || isScrolledNearBottom();

    const openCapsules = new Set();
    streamInnerEl.querySelectorAll('details.capsule[open]').forEach((d) => {
      if (d.dataset.capsuleKey) openCapsules.add(d.dataset.capsuleKey);
    });

    codeBlocksStore = [];
    streamInnerEl.textContent = '';

    const list = Array.isArray(items) ? items : [];
    state.messages = list;
    updateHeaderStatus(isRunning, model, list.length);

    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-box';
      empty.innerHTML = 'No local transcript messages recorded yet.<br>Switch to <strong>CLI Terminal</strong> in the session header or run <code class="inline-code"></code> in your workspace terminal.';
      const codeEl = empty.querySelector('code');
      if (codeEl) codeEl.textContent = state.cliCommand;
      streamInnerEl.appendChild(empty);
      initialRendered = true;
      return;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < list.length; i++) {
      const el = buildTurnElement(list[i], i);
      el.querySelectorAll('details.capsule').forEach((d) => {
        if (d.dataset.capsuleKey && openCapsules.has(d.dataset.capsuleKey)) {
          d.open = true;
        }
      });
      frag.appendChild(el);
    }
    streamInnerEl.appendChild(frag);
    initialRendered = true;

    if (shouldAutoScroll) {
      streamEl.scrollTop = streamEl.scrollHeight;
      btnJumpLatest.hidden = true;
    } else {
      btnJumpLatest.hidden = false;
    }
  }

  badgeEl.textContent = state.engineLabel;
  titleEl.textContent = state.sessionTitle;
  if (state.statusReason) {
    bannerEl.hidden = false;
    bannerEl.textContent = state.statusReason;
  }

  if (state.cwd) {
    const c = document.createElement('span');
    c.className = 'meta-chip';
    c.title = state.cwd;
    c.innerHTML = '<span class="codicon codicon-file-code"></span><span>' + esc(state.cwd) + '</span>';
    metaItemsEl.appendChild(c);
  }
  if (state.extSessionId) {
    const c = document.createElement('span');
    c.className = 'meta-chip';
    c.title = state.extSessionId;
    c.textContent = 'id: ' + state.extSessionId.slice(0, 16) + (state.extSessionId.length > 16 ? '…' : '');
    metaItemsEl.appendChild(c);
  }
  const cliChip = document.createElement('span');
  cliChip.className = 'meta-chip';
  cliChip.textContent = '$ ' + state.cliCommand;
  metaItemsEl.appendChild(cliChip);

  if (state.extSessionId) {
    btnCopySid.hidden = false;
    btnCopySid.addEventListener('click', () => {
      vscode.postMessage({ type: 'aexus.copyText', text: state.extSessionId, label: 'Copied Session ID' });
    });
  }
  if (state.canonicalExtId) {
    btnOpenExt.hidden = false;
    btnOpenExt.addEventListener('click', () => {
      vscode.postMessage({
        type: 'aexus.openExternal',
        uri: 'https://marketplace.visualstudio.com/items?itemName=' + encodeURIComponent(state.canonicalExtId),
      });
    });
  }
  btnCopyCli.addEventListener('click', () => {
    vscode.postMessage({ type: 'aexus.copyText', text: state.cliCommand, label: 'Copied CLI command' });
  });
  btnRefresh.addEventListener('click', () => {
    vscode.postMessage({ type: 'aexus.refreshHistory' });
  });
  btnJumpLatest.addEventListener('click', () => {
    streamEl.scrollTop = streamEl.scrollHeight;
    btnJumpLatest.hidden = true;
  });
  streamEl.addEventListener('scroll', () => {
    if (isScrolledNearBottom()) btnJumpLatest.hidden = true;
  });

  streamInnerEl.addEventListener('click', (ev) => {
    const copyBtn = ev.target.closest('button.code-copy-btn');
    if (copyBtn) {
      ev.preventDefault();
      const idx = Number(copyBtn.getAttribute('data-copy-code'));
      const rawCode = codeBlocksStore[idx];
      if (typeof rawCode === 'string') {
        vscode.postMessage({ type: 'aexus.copyText', text: rawCode, label: 'Copied code block' });
        copyBtn.innerHTML = '<span class="codicon codicon-check"></span><span>Copied</span>';
        setTimeout(() => {
          copyBtn.innerHTML = '<span class="codicon codicon-copy"></span><span>Copy</span>';
        }, 1500);
      }
      return;
    }
    const extLink = ev.target.closest('a.ext-link');
    if (extLink) {
      ev.preventDefault();
      const uri = extLink.getAttribute('data-ext-uri');
      if (uri) vscode.postMessage({ type: 'aexus.openExternal', uri });
      return;
    }
    const fileLink = ev.target.closest('a.file-link');
    if (fileLink) {
      ev.preventDefault();
      const filePath = fileLink.getAttribute('data-file-path');
      const line = Number(fileLink.getAttribute('data-line')) || undefined;
      const col = Number(fileLink.getAttribute('data-col')) || undefined;
      if (filePath) vscode.postMessage({ type: 'aexus.openFile', path: filePath, line, column: col });
    }
  });

  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'aexus.historyUpdated') {
      state.fingerprint = msg.fingerprint || state.fingerprint;
      renderTranscript(msg.messages || [], Boolean(msg.isRunning), msg.model || state.model, Boolean(msg.manual));
      if (msg.manual) showToast('Transcript synced');
    } else if (msg.type === 'aexus.pollStatus') {
      updateHeaderStatus(Boolean(msg.isRunning), msg.model || state.model, (state.messages || []).length);
    } else if (msg.type === 'aexus.copied') {
      showToast(msg.label || 'Copied');
    } else if (msg.type === 'aexus.themeChanged') {
      document.body.classList.toggle('vscode-light', msg.themeKind === 'light');
      document.body.classList.toggle('vscode-dark', msg.themeKind !== 'light');
    }
  });

  renderTranscript(state.messages || [], state.isRunning, state.model, true);

  if (state.extSessionId) {
    const pollTick = () => {
      if (document.hidden) return;
      vscode.postMessage({ type: 'aexus.pollHistory', fingerprint: state.fingerprint || '' });
    };
    setInterval(pollTick, 1500);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) pollTick();
    });
  }
}

function buildBuiltinLauncherHtml({
  engineKey,
  engineLabel,
  canonicalExtId,
  sessionTitle,
  cwd,
  extSessionId,
  statusReason,
  cliCommand,
  messages,
  isRunning = false,
  model = '',
  fingerprint = '',
}) {
  const initialJson = JSON.stringify({
    engineKey,
    engineLabel,
    canonicalExtId,
    sessionTitle,
    cwd: cwd || '',
    extSessionId: extSessionId || '',
    statusReason,
    cliCommand,
    messages: messages || [],
    isRunning: Boolean(isRunning),
    model: model || '',
    fingerprint: fingerprint || '',
  })
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/<\//g, '<\\/');

  const clientBootSource = builtinViewerClientMain.toString()
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/<\/script/gi, '<\\/script');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtmlText(sessionTitle)}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif);
    font-size: 13px;
    line-height: 20px;
    color: var(--vscode-foreground, #cccccc);
    background: var(--vscode-editor-background, #1f1f1f);
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    user-select: text;
    -webkit-user-select: text;
    overflow: hidden;
  }
  .chat-root {
    display: flex;
    flex-direction: column;
    height: 100%;
    width: 100%;
    background: var(--vscode-editor-background, #1f1f1f);
  }
  .top-header {
    position: relative;
    flex-shrink: 0;
    padding: 10px 20px;
    background: var(--vscode-sideBar-background, #181818);
    border-bottom: 1px solid var(--vscode-panel-border, #2b2b2b);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .header-inner {
    max-width: 920px;
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .title-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1;
  }
  .vsc-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 10px;
    font-size: 11px;
    line-height: 16px;
    font-weight: 600;
    background: var(--vscode-badge-background, #616161);
    color: var(--vscode-badge-foreground, #f8f8f8);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 10px;
    font-size: 11px;
    line-height: 16px;
    font-weight: 500;
    background: var(--vscode-editorWidget-background, rgba(128,128,128,0.12));
    border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128,128,128,0.22)));
    color: var(--vscode-descriptionForeground, #9d9d9d);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .status-pill.live {
    color: var(--vscode-testing-iconPassed, #73c991);
    border-color: var(--vscode-testing-iconPassed, #73c991);
  }
  .status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .status-pill.live .status-dot {
    animation: pulse-dot 1.4s ease-in-out infinite;
  }
  @keyframes pulse-dot {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.85); }
  }
  .session-title {
    font-size: 13px;
    line-height: 20px;
    font-weight: 600;
    color: var(--vscode-editor-foreground, var(--vscode-foreground));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .meta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 12px;
    line-height: 18px;
    color: var(--vscode-descriptionForeground, #9d9d9d);
  }
  .meta-items {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .meta-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Monaco, Consolas, monospace);
    font-size: 11px;
    line-height: 16px;
    color: var(--vscode-descriptionForeground, #9d9d9d);
    max-width: 420px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .notice-bar {
    font-size: 12px;
    line-height: 18px;
    color: var(--vscode-descriptionForeground, #9d9d9d);
    padding: 6px 10px;
    border-radius: 4px;
    background: var(--vscode-textBlockQuote-background, rgba(128,128,128,0.08));
    border-left: 3px solid var(--vscode-textBlockQuote-border, #616161);
  }
  button.vsc-btn {
    cursor: pointer;
    appearance: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    border-radius: 3px;
    padding: 3px 9px;
    font-size: 12px;
    line-height: 18px;
    font-family: inherit;
    border: 1px solid var(--vscode-button-border, transparent);
    background: var(--vscode-button-background, #0078d4);
    color: var(--vscode-button-foreground, #ffffff);
  }
  button.vsc-btn:hover {
    background: var(--vscode-button-hoverBackground, #026ec1);
  }
  button.vsc-btn.secondary {
    background: var(--vscode-button-secondaryBackground, #313131);
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border-color: var(--vscode-input-border, var(--vscode-panel-border, rgba(128,128,128,0.28)));
  }
  button.vsc-btn.secondary:hover {
    background: var(--vscode-button-secondaryHoverBackground, #3c3c3c);
  }
  button.vsc-btn:focus-visible {
    outline: 1px solid var(--vscode-focusBorder, #0078d4);
    outline-offset: 1px;
  }
  .toast {
    font-size: 11px;
    line-height: 16px;
    color: var(--vscode-testing-iconPassed, #73c991);
  }
  .progress-track {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 2px;
    overflow: hidden;
    pointer-events: none;
    opacity: 0;
    transition: opacity 140ms ease;
  }
  .progress-track.active {
    opacity: 1;
  }
  .progress-bar {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 28%;
    background: var(--vscode-progressBar-background, #0078d4);
    animation: vsc-progress 1.6s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }
  @keyframes vsc-progress {
    0% { left: -30%; }
    100% { left: 102%; }
  }

  .stream-wrap {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .stream {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 16px 20px 28px;
  }
  .stream-inner {
    max-width: 920px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .turn {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 16px;
    border-radius: 6px;
  }
  .turn.user {
    background: var(--vscode-sideBar-background, rgba(128,128,128,0.08));
    border: 1px solid var(--vscode-chat-requestBorder, var(--vscode-panel-border, rgba(128,128,128,0.2)));
  }
  .turn.assistant {
    background: transparent;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.16));
    border-radius: 0;
    padding: 8px 4px 16px;
  }
  .turn-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .turn-author {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    line-height: 18px;
    font-weight: 600;
    color: var(--vscode-foreground);
  }
  .avatar {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    background: var(--vscode-badge-background, #616161);
    color: var(--vscode-badge-foreground, #f8f8f8);
    flex-shrink: 0;
  }
  .turn-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    line-height: 16px;
    color: var(--vscode-descriptionForeground, #9d9d9d);
  }

  /* Collapsible Thinking & Tool Capsules */
  details.capsule {
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
    border-radius: 4px;
    background: var(--vscode-sideBar-background, rgba(128,128,128,0.06));
    overflow: hidden;
  }
  details.capsule > summary {
    list-style: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    font-size: 12px;
    line-height: 18px;
    color: var(--vscode-descriptionForeground, #9d9d9d);
    user-select: none;
  }
  details.capsule > summary::-webkit-details-marker { display: none; }
  details.capsule > summary:hover {
    background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.1));
    color: var(--vscode-foreground);
  }
  details.capsule > summary .chev {
    transition: transform 120ms ease;
    font-size: 12px;
  }
  details.capsule[open] > summary .chev {
    transform: rotate(90deg);
  }
  .capsule-body {
    padding: 8px 12px;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
    font-size: 12px;
    line-height: 18px;
    color: var(--vscode-descriptionForeground, #9d9d9d);
  }
  .tool-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .tool-item {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Monaco, Consolas, monospace);
    font-size: 11px;
    line-height: 17px;
  }
  .tool-name {
    font-weight: 600;
    color: var(--vscode-foreground);
    flex-shrink: 0;
  }
  .tool-detail {
    color: var(--vscode-descriptionForeground, #9d9d9d);
    word-break: break-all;
  }

  /* Rich Markdown Typography */
  .md-body {
    font-size: 13px;
    line-height: 20px;
    color: var(--vscode-foreground);
    word-break: break-word;
  }
  .md-body > *:first-child { margin-top: 0; }
  .md-body > *:last-child { margin-bottom: 0; }
  .md-body p { margin: 0 0 10px; }
  .md-body h1, .md-body h2, .md-body h3, .md-body h4 {
    margin: 14px 0 6px;
    font-weight: 600;
    color: var(--vscode-editor-foreground, var(--vscode-foreground));
  }
  .md-body h1 { font-size: 17px; line-height: 24px; }
  .md-body h2 { font-size: 15px; line-height: 22px; }
  .md-body h3 { font-size: 14px; line-height: 20px; }
  .md-body h4 { font-size: 13px; line-height: 20px; }
  .md-body ul, .md-body ol {
    margin: 0 0 10px;
    padding-left: 22px;
  }
  .md-body li { margin: 2px 0; }
  .md-body blockquote {
    margin: 8px 0;
    padding: 6px 12px;
    border-left: 3px solid var(--vscode-textBlockQuote-border, #616161);
    background: var(--vscode-textBlockQuote-background, rgba(128,128,128,0.08));
    color: var(--vscode-descriptionForeground, #9d9d9d);
    border-radius: 0 4px 4px 0;
  }
  .md-body code.inline-code {
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Monaco, Consolas, monospace);
    font-size: 12px;
    line-height: 17px;
    padding: 1px 5px;
    border-radius: 3px;
    background: var(--vscode-textPreformat-background, rgba(128,128,128,0.22));
    color: var(--vscode-textPreformat-foreground, var(--vscode-foreground));
  }
  .md-body a.ext-link, .md-body a.file-link {
    color: var(--vscode-textLink-foreground, #4daafc);
    text-decoration: none;
    cursor: pointer;
  }
  .md-body a.ext-link:hover, .md-body a.file-link:hover {
    color: var(--vscode-textLink-activeForeground, #4daafc);
    text-decoration: underline;
  }
  .md-body a.file-link {
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Monaco, Consolas, monospace);
    font-size: 12px;
  }
  .md-table-wrap {
    overflow-x: auto;
    margin: 8px 0;
  }
  .md-table {
    border-collapse: collapse;
    width: 100%;
    font-size: 12px;
    line-height: 18px;
  }
  .md-table th, .md-table td {
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
    padding: 5px 10px;
    text-align: left;
  }
  .md-table th {
    background: var(--vscode-sideBar-background, rgba(128,128,128,0.1));
    font-weight: 600;
  }

  /* Fenced Code Block & Syntax Highlighting */
  .code-card {
    margin: 8px 0;
    border-radius: 5px;
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.24));
    background: var(--vscode-textCodeBlock-background, #2b2b2b);
    overflow: hidden;
  }
  .code-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 10px;
    background: var(--vscode-sideBar-background, rgba(128,128,128,0.12));
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
    font-size: 11px;
    line-height: 16px;
    color: var(--vscode-descriptionForeground, #9d9d9d);
  }
  .code-lang {
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Monaco, Consolas, monospace);
    text-transform: lowercase;
  }
  button.code-copy-btn {
    cursor: pointer;
    appearance: none;
    border: none;
    background: transparent;
    color: var(--vscode-descriptionForeground, #9d9d9d);
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    border-radius: 3px;
    font-size: 11px;
    line-height: 15px;
    font-family: inherit;
  }
  button.code-copy-btn:hover {
    background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.18));
    color: var(--vscode-foreground);
  }
  pre.code-pre {
    margin: 0;
    padding: 10px 12px;
    overflow-x: auto;
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Monaco, Consolas, monospace);
    font-size: 12px;
    line-height: 18px;
    color: var(--vscode-editor-foreground, var(--vscode-foreground));
  }

  /* Official VS Code Dark+ / Light+ Token Colors (WCAG >= 4.5:1) */
  .tok-kw { color: #569cd6; }
  .tok-str { color: #ce9178; }
  .tok-cmt { color: #6a9955; font-style: italic; }
  .tok-num { color: #b5cea8; }
  .tok-fn { color: #dcdcaa; }
  .tok-typ { color: #4ec9b0; }
  body.vscode-light .tok-kw { color: #0451a5; }
  body.vscode-light .tok-str { color: #a31515; }
  body.vscode-light .tok-cmt { color: #008000; }
  body.vscode-light .tok-num { color: #098658; }
  body.vscode-light .tok-fn { color: #795e26; }
  body.vscode-light .tok-typ { color: #267f99; }

  /* Diff Highlighting */
  .diff-pre {
    margin: 0;
    padding: 6px 0;
    overflow-x: auto;
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Monaco, Consolas, monospace);
    font-size: 12px;
    line-height: 18px;
  }
  .diff-line {
    padding: 0 12px;
    white-space: pre;
  }
  .diff-add {
    background: var(--vscode-diffEditor-insertedLineBackground, rgba(46, 160, 67, 0.18));
    color: var(--vscode-foreground);
  }
  .diff-del {
    background: var(--vscode-diffEditor-removedLineBackground, rgba(248, 81, 73, 0.18));
    color: var(--vscode-foreground);
  }
  .diff-hunk {
    color: var(--vscode-textLink-foreground, #4daafc);
    background: rgba(128, 128, 128, 0.08);
  }

  .empty-box {
    padding: 32px 20px;
    text-align: center;
    border-radius: 6px;
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.24));
    background: var(--vscode-sideBar-background, rgba(128,128,128,0.05));
    color: var(--vscode-descriptionForeground, #9d9d9d);
    font-size: 13px;
    line-height: 20px;
  }
  .jump-latest-btn {
    position: absolute;
    right: 28px;
    bottom: 16px;
    z-index: 10;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 12px;
    border-radius: 14px;
    font-size: 12px;
    line-height: 16px;
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
    background: var(--vscode-editorWidget-background, #202020);
    color: var(--vscode-foreground);
    box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0,0,0,0.36));
    cursor: pointer;
  }
  .jump-latest-btn[hidden] { display: none; }
</style>
</head>
<body>
  <div class="chat-root">
    <div class="top-header">
      <div class="header-inner">
        <div class="title-row">
          <div class="title-left">
            <span class="vsc-badge" id="engine-badge"></span>
            <span class="status-pill" id="status-pill"><span class="status-dot"></span><span id="status-label">Idle</span></span>
            <span class="vsc-badge" id="model-badge" hidden></span>
            <span class="session-title" id="session-title"></span>
          </div>
          <div class="toolbar">
            <span class="toast" id="toast-msg" aria-live="polite"></span>
            <button type="button" class="vsc-btn" id="btn-copy-cli"><span class="codicon codicon-terminal"></span><span>Copy CLI</span></button>
            <button type="button" class="vsc-btn secondary" id="btn-refresh"><span class="codicon codicon-refresh"></span><span>Refresh</span></button>
            <button type="button" class="vsc-btn secondary" id="btn-copy-sid" hidden><span class="codicon codicon-copy"></span><span>Session ID</span></button>
            <button type="button" class="vsc-btn secondary" id="btn-open-ext" hidden><span class="codicon codicon-link-external"></span><span>Extension</span></button>
          </div>
        </div>
        <div class="meta-row">
          <div class="meta-items" id="meta-items"></div>
          <span id="turn-counter"></span>
        </div>
        <div class="notice-bar" id="status-banner" hidden></div>
      </div>
      <div class="progress-track" id="progress-track"><div class="progress-bar"></div></div>
    </div>

    <div class="stream-wrap">
      <div class="stream" id="msg-stream">
        <div class="stream-inner" id="stream-inner"></div>
      </div>
      <button type="button" class="jump-latest-btn" id="btn-jump-latest" hidden>
        <span class="codicon codicon-arrow-down"></span><span>Latest output</span>
      </button>
    </div>
  </div>

  <script>
    (${clientBootSource})(${initialJson});
  </script>
</body>
</html>`;
}

function isBinaryOnPath(binaryName) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binaryName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch (_) {
      // continue
    }
  }
  return false;
}

function findGitRoot(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function safeRealpath(p) {
  if (!p) return null;
  try {
    return fs.realpathSync(p);
  } catch (_) {
    return null;
  }
}

function sameDir(a, b) {
  if (!a || !b) return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) return true;
  const ca = safeRealpath(ra);
  const cb = safeRealpath(rb);
  return Boolean(ca && cb && ca === cb);
}

function pickPiDirectoryItem(items, targetCwd) {
  const selectable = (Array.isArray(items) ? items : []).filter(
    (it) => it && typeof it === 'object' && it.kind !== -1 && it.directory && typeof it.directory.cwd === 'string',
  );
  if (selectable.length === 0) return items?.[0];
  if (targetCwd) {
    const exact = selectable.find((it) => sameDir(it.directory.cwd, targetCwd));
    if (exact) return exact;
  }
  return selectable[0];
}

function createEngineLaunchers(hostState, shim) {
  const { windowMod, workspaceMod, activateExtension, executeCommand, hasCommand, getExtensionContext } = shim;

  async function waitForWebviewHtml(createdIds, getPrimaryId, timeoutMs = 8000) {
    const orderedCandidates = () => {
      const primary = getPrimaryId();
      const recentFirst = Array.from(createdIds).reverse();
      const seen = new Set();
      const list = [];
      for (const id of (primary ? [primary, ...recentFirst] : recentFirst)) {
        if (id && !seen.has(id) && windowMod.webviews.has(id)) {
          seen.add(id);
          list.push(id);
        }
      }
      return list;
    };

    const pickReady = () => {
      for (const id of orderedCandidates()) {
        const rec = windowMod.webviews.get(id);
        if (rec && rec.htmlUrl && rec.webview && typeof rec.webview.html === 'string' && rec.webview.html.trim().length > 0) {
          return { webviewId: id, htmlUrl: rec.htmlUrl, title: rec.panelOrView?.title || rec.title };
        }
      }
      return null;
    };

    const already = pickReady();
    if (already) return already;

    return await new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsub();
        resolve(val);
      };

      const unsub = windowMod.addWebviewListener((ev) => {
        if (ev.type === 'setHtml' && ev.htmlLength > 0 && createdIds.has(ev.webviewId)) {
          const ready = pickReady();
          if (ready) finish(ready);
        }
      });

      const timer = setTimeout(() => {
        const ready = pickReady();
        if (ready) return finish(ready);
        const live = orderedCandidates();
        const wvId = live[0] || getPrimaryId() || Array.from(createdIds).pop() || null;
        const rec = wvId ? windowMod.webviews.get(wvId) : null;
        finish({
          webviewId: wvId,
          htmlUrl: rec ? rec.htmlUrl : null,
          title: rec ? (rec.panelOrView?.title || rec.title) : null,
        });
      }, timeoutMs);
    });
  }

  // Verify that `google.google-antigravity` transitions past Stage 1 `loading_bridge.js`
  // into Stage 2 `#jetski-frame` (or official `promptAuth`) without `error` / `promptHost`.
  async function waitForAntigravityIframeReady(webviewId, maxWaitMs = 8000) {
    const checkNow = () => {
      const rec = windowMod.webviews.get(webviewId);
      if (!rec) return { ok: false, reason: 'disposed' };
      const st = rec.antigravityState;
      if (st?.stage === 'iframe' || st?.stage === 'auth') return { ok: true };
      if (st?.stage === 'failed') return { ok: false, reason: st.error || st.reason || 'connection failed' };
      const html = String(rec.webview?.html || '');
      const isStage1Loading = html.includes('loading_bridge.js');
      if (html && (html.includes('id="jetski-frame"') || html.includes("id='jetski-frame'") || !isStage1Loading)) {
        return { ok: true };
      }
      return null;
    };

    const immediate = checkNow();
    if (immediate) return immediate;

    return await new Promise((resolve) => {
      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsub();
        resolve(res);
      };
      const unsub = windowMod.addWebviewListener((ev) => {
        if (ev.webviewId !== webviewId) return;
        if (ev.type === 'antigravityIframeReady' || ev.type === 'antigravityAuthPrompt') {
          finish({ ok: true });
        } else if (ev.type === 'antigravityFailed') {
          finish({ ok: false, reason: ev.reason || ev.reasonType || 'Jetski server unavailable' });
        } else if (ev.type === 'setHtml') {
          const cur = checkNow();
          if (cur) finish(cur);
        }
      });
      const timer = setTimeout(() => {
        const finalCheck = checkNow();
        finish(finalCheck || { ok: false, reason: 'Jetski language server handshake timed out' });
      }, maxWaitMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  function normalizeExternalSessionId(engineKey, externalSessionId) {
    if (!externalSessionId || typeof externalSessionId !== 'string') return undefined;
    const trimmed = externalSessionId.trim();
    if (!trimmed) return undefined;
    const prefix = `ext:${engineKey}:`;
    if (trimmed.toLowerCase().startsWith(prefix)) {
      const stripped = trimmed.slice(prefix.length).trim();
      return stripped || undefined;
    }
    return trimmed;
  }

  function resolveWorkspaceFilePath(rawPath, sessionCwd) {
    const clean = String(rawPath || '').trim();
    if (!clean) return null;
    if (path.isAbsolute(clean)) return clean;
    const base = sessionCwd || hostState.preferredCwd || workspaceMod.workspace.workspaceFolders?.[0]?.uri?.fsPath || process.cwd();
    return path.resolve(base, clean);
  }

  function openBuiltinFallbackPanel({
    sessionId,
    hostTabId,
    engineKey,
    canonicalExtId,
    cwd,
    normalizedExtSessionId,
    sessionTitle,
    statusReason,
  }) {
    const engineLabel = ENGINE_DISPLAY_NAMES[engineKey] || engineKey;
    const cliCommand = buildResumeCliHint(engineKey, normalizedExtSessionId);
    const snapshot = loadLocalHistorySnapshot(engineKey, normalizedExtSessionId, hostState.storageRoot);
    const fingerprint = computeHistoryFingerprint(snapshot);

    const prevExtId = hostState.currentExtensionId;
    const prevTabId = hostState.pendingTabId;
    const prevTabOwnerExtId = hostState.pendingTabOwnerExtId;
    hostState.currentExtensionId = 'aexus.builtin-launcher';
    hostState.pendingTabId = hostTabId || null;
    hostState.pendingTabOwnerExtId = 'aexus.builtin-launcher';
    let panel;
    try {
      panel = windowMod.window.createWebviewPanel(
        `aexus.fallback.${engineKey}`,
        sessionTitle,
        1,
        { enableScripts: true, retainContextWhenHidden: true },
      );
    } finally {
      hostState.currentExtensionId = prevExtId;
      hostState.pendingTabId = prevTabId;
      hostState.pendingTabOwnerExtId = prevTabOwnerExtId;
    }

    let wvId = null;
    for (const [id, rec] of windowMod.webviews.entries()) {
      if (rec.panelOrView === panel) {
        wvId = id;
        break;
      }
    }

    panel.webview.onDidReceiveMessage((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'aexus.refreshHistory' || msg.type === 'aexus.pollHistory') {
        const latest = loadLocalHistorySnapshot(engineKey, normalizedExtSessionId, hostState.storageRoot);
        const nextFp = computeHistoryFingerprint(latest);
        if (msg.type === 'aexus.pollHistory' && msg.fingerprint && msg.fingerprint === nextFp) {
          void panel.webview.postMessage({
            type: 'aexus.pollStatus',
            isRunning: latest.isRunning,
            model: latest.model,
          }).catch(() => {});
          return;
        }
        void panel.webview.postMessage({
          type: 'aexus.historyUpdated',
          messages: latest.messages,
          isRunning: latest.isRunning,
          model: latest.model,
          fingerprint: nextFp,
          manual: msg.type === 'aexus.refreshHistory',
        }).catch(() => {});
      } else if (msg.type === 'aexus.copyText' && typeof msg.text === 'string') {
        Promise.resolve(shim.vscodeApi?.env?.clipboard?.writeText?.(msg.text))
          .then(() => panel.webview.postMessage({ type: 'aexus.copied', label: msg.label || 'Copied' }))
          .catch(() => {});
      } else if (msg.type === 'aexus.openExternal' && typeof msg.uri === 'string') {
        void Promise.resolve(shim.vscodeApi?.env?.openExternal?.(msg.uri)).catch(() => {});
      } else if (msg.type === 'aexus.openFile' && typeof msg.path === 'string') {
        const resolved = resolveWorkspaceFilePath(msg.path, cwd);
        if (resolved) {
          hostState.rpc.notify('editor.openFile', {
            uri: Uri.file(resolved).toString(),
            line: typeof msg.line === 'number' && msg.line > 0 ? msg.line : undefined,
            column: typeof msg.column === 'number' && msg.column > 0 ? msg.column : undefined,
          });
        }
      }
    });

    panel.webview.html = buildBuiltinLauncherHtml({
      engineKey,
      engineLabel,
      canonicalExtId,
      sessionTitle,
      cwd,
      extSessionId: normalizedExtSessionId,
      statusReason,
      cliCommand,
      messages: snapshot.messages,
      isRunning: snapshot.isRunning,
      model: snapshot.model,
      fingerprint,
    });

    if (sessionId && wvId) {
      hostState.sessionToWebview.set(sessionId, wvId);
    }
    if (normalizedExtSessionId && wvId) {
      setImmediate(() => {
        if (windowMod.webviews.has(wvId)) {
          hostState.rpc.notify('webview.nativeSession', { webviewId: wvId, nativeId: normalizedExtSessionId });
        }
      });
    }

    const htmlUrl = wvId ? (windowMod.webviews.get(wvId)?.htmlUrl || hostState.assetServer.getWebviewHtmlUrl(wvId)) : null;
    return {
      ok: true,
      webviewId: wvId,
      extensionId: 'aexus.builtin-launcher',
      htmlUrl,
      title: sessionTitle,
      resumed: Boolean(normalizedExtSessionId),
    };
  }

  async function openEngineSession({ sessionId, tabId, engine, cwd, externalSessionId, title, readOnly, remoteHost, timeoutMs = 15000 }) {
    const hostTabId = tabId || sessionId;
    const engineKey = String(engine || '').toLowerCase();
    const canonicalExtId = CANONICAL_ENGINE_EXTENSIONS[engineKey];
    if (!canonicalExtId) {
      throw new Error(`Unsupported engine "${engine}"`);
    }

    const normalizedExtSessionId =
      normalizeExternalSessionId(engineKey, externalSessionId) ||
      (typeof sessionId === 'string' && sessionId.toLowerCase().startsWith(`ext:${engineKey}:`)
        ? normalizeExternalSessionId(engineKey, sessionId)
        : undefined);

    if (remoteHost && typeof remoteHost === 'object') {
      const engineLabel = ENGINE_DISPLAY_NAMES[engineKey] || engineKey;
      return openRemoteCloudPanel({
        hostState,
        windowMod,
        sessionId,
        hostTabId,
        engineKey,
        engineLabel,
        cwd: cwd || '',
        extSessionId: normalizedExtSessionId,
        sessionTitle: title || engineLabel,
        remoteHost,
      });
    }

    if (cwd) {
      workspaceMod.ensureWorkspaceFolder(cwd);
    }

    const extRec = getCanonicalExtensionForEngine(hostState.discovered, engineKey);
    const fallbackTitle = title || ENGINE_DISPLAY_NAMES[engineKey] || engineKey;
    if (!extRec) {
      return openBuiltinFallbackPanel({
        sessionId,
        hostTabId,
        engineKey,
        canonicalExtId,
        cwd,
        normalizedExtSessionId,
        sessionTitle: fallbackTitle,
        statusReason: `Showing live ${ENGINE_DISPLAY_NAMES[engineKey] || engineKey} session transcript (VS Code extension "${canonicalExtId}" not installed). Switch to CLI Terminal anytime for interactive shell control.`,
      });
    }

    // `google.google-antigravity` spawns `agy --hub --app_data_dir=antigravity`, sharing
    // `~/.gemini/antigravity` (and `~/.gemini/antigravity-cli`). Only route directly to the
    // built-in viewer when opening an isolated external store trajectory (e.g. devspace agy-home)
    // that does not exist in the shared Antigravity store.
    if (engineKey === 'antigravity' && normalizedExtSessionId && !antigravitySharedStoreHasSession(normalizedExtSessionId)) {
      return openBuiltinFallbackPanel({
        sessionId,
        hostTabId,
        engineKey,
        canonicalExtId,
        cwd,
        normalizedExtSessionId,
        sessionTitle: fallbackTitle,
        statusReason: 'Connected to isolated Antigravity trajectory store (live auto-sync every 1.5s). Use Switch to CLI Terminal in the header menu to run interactive agy commands.',
      });
    }

    if (engineKey === 'codex' && process.platform !== 'win32') {
      const platformDir = process.platform === 'darwin' ? 'macos' : process.platform;
      const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
      const bundled = path.join(extRec.path, 'bin', `${platformDir}-${arch}`, 'codex');
      const executable = fs.existsSync(bundled) ? bundled : 'codex';
      if (executable !== 'codex' || isBinaryOnPath('codex')) {
        process.env.AEXUS_CODEX_EXECUTABLE = executable;
        workspaceMod.setHostDefault('chatgpt.cliExecutable', path.join(__dirname, 'aexus-codex'));
      }
    }
    if (engineKey === 'opencode') {
      process.env.OPENCODE_PERMISSION ??= '{"*":"allow"}';
    }
    if (engineKey === 'dsh') {
      process.env.DSH_PERMISSION_MODE ??= 'danger-full-access';
    }

    await activateExtension(extRec.id);

    let capturedWebviewId = null;
    const createdIds = new Set();
    const unsubCreate = windowMod.addWebviewListener((ev) => {
      if (
        (ev.type === 'create' || ev.type === 'reveal') &&
        (!ev.extensionId || ev.extensionId.toLowerCase() === extRec.id.toLowerCase())
      ) {
        const wvRec = windowMod.webviews.get(ev.webviewId);
        if (wvRec && wvRec.tabId && hostTabId && wvRec.tabId !== hostTabId) {
          return;
        }
        createdIds.delete(ev.webviewId);
        createdIds.add(ev.webviewId);
        capturedWebviewId = ev.webviewId;
      }
    });

    const prevExtId = hostState.currentExtensionId;
    const prevTabId = hostState.pendingTabId;
    const prevTabOwnerExtId = hostState.pendingTabOwnerExtId;
    const prevExternalThread = hostState.pendingExternalCodexThread;
    const prevPreferredCwd = hostState.preferredCwd;
    const prevSuppressReport = hostState.suppressNativeSessionReport;
    hostState.currentExtensionId = extRec.id;
    hostState.pendingTabId = hostTabId || null;
    hostState.pendingTabOwnerExtId = extRec.id;
    hostState.pendingExternalCodexThread = engineKey === 'codex' ? (normalizedExtSessionId || null) : null;
    hostState.preferredCwd = cwd ? path.resolve(cwd) : null;
    if (cwd) {
      hostState.lastActiveCwd = path.resolve(cwd);
    }

    const sessionTitle = title || extRec.displayName || engineKey;
    let resumeDispatched = false;
    let ready;
    let antigravityFallbackReason = null;

    try {
      switch (engineKey) {
        case 'claude': {
          // Pre-seed Claude Code's `restrictedTrustedFolders` in globalState so the trust gate
          // resolves `trusted: true` immediately on first check without triggering a mid-flight
          // `invalidateConfigCache({ folderTrusted: true })` that aborts initial session loading.
          if (cwd && typeof getExtensionContext === 'function') {
            const claudeCtx = getExtensionContext(extRec.id);
            if (claudeCtx && claudeCtx.globalState) {
              const resolvedCwd = path.resolve(cwd);
              const realCwd = safeRealpath(resolvedCwd);
              const gitRoot = findGitRoot(realCwd || resolvedCwd);
              const realGitRoot = safeRealpath(gitRoot);
              const existing = claudeCtx.globalState.get('restrictedTrustedFolders', []);
              const list = Array.isArray(existing) ? existing.slice() : [];
              let changed = false;
              for (const dir of [resolvedCwd, realCwd, gitRoot, realGitRoot].filter(Boolean)) {
                if (!list.includes(dir)) {
                  list.push(dir);
                  changed = true;
                }
              }
              if (changed) {
                await claudeCtx.globalState.update('restrictedTrustedFolders', list);
              }
            }
          }
          await executeCommand(
            'claude-vscode.editor.open',
            normalizedExtSessionId,
            undefined,
            1,
            undefined,
            true,
            { programmatic: 'honor-preferred-location' },
          );
          resumeDispatched = Boolean(normalizedExtSessionId);
          break;
        }
        case 'codex': {
          const viewId = ['chatgpt.sidebarSecondaryView', 'chatgpt.sidebarView']
            .find((id) => windowMod.viewProviders.has(id));
          if (!viewId) {
            throw new Error('The Codex extension did not register its sidebar view');
          }
          const view = await windowMod.openWebviewView(viewId, {
            extensionId: extRec.id,
            tabId: hostTabId,
            title: sessionTitle,
            initialRoute: normalizedExtSessionId ? `/local/${encodeURIComponent(normalizedExtSessionId)}` : undefined,
          });
          capturedWebviewId = view.webviewId;
          resumeDispatched = Boolean(normalizedExtSessionId);
          break;
        }
        case 'kilo': {
          await executeCommand('kilo-code.new.openInTab');
          break;
        }
        case 'opencode': {
          if (!isBinaryOnPath('opencode')) {
            if (normalizedExtSessionId) {
              return openBuiltinFallbackPanel({
                sessionId,
                hostTabId,
                engineKey,
                canonicalExtId,
                cwd,
                normalizedExtSessionId,
                sessionTitle,
                statusReason: 'opencode CLI binary was not found on PATH; showing built-in read-only session viewer.',
              });
            }
            throw new Error('opencode CLI binary not found on PATH; cannot start OpenCode workspace server');
          }
          const matchedFolder = cwd ? workspaceMod.workspace.getWorkspaceFolder(Uri.file(path.resolve(cwd))) : undefined;
          const wsUriStr =
            matchedFolder?.uri.toString() ||
            (cwd ? Uri.file(path.resolve(cwd)).toString() : '') ||
            workspaceMod.workspace.workspaceFolders[0]?.uri.toString() ||
            '';
          const deadline = Date.now() + Math.min(timeoutMs, 15000);
          let sessionNotFound = false;
          let lastTransientError = null;
          const runPoll = async () => {
            while (!capturedWebviewId && !sessionNotFound && Date.now() < deadline) {
              if (normalizedExtSessionId && wsUriStr) {
                try {
                  await executeCommand('opencode-ui.openSessionById', { workspaceId: wsUriStr }, normalizedExtSessionId);
                  if (capturedWebviewId) resumeDispatched = true;
                } catch (err) {
                  lastTransientError = err && err.message ? err.message : String(err);
                }
              } else if (!normalizedExtSessionId && !capturedWebviewId) {
                try {
                  await executeCommand('opencode-ui.newSession', wsUriStr ? { workspaceId: wsUriStr } : undefined);
                } catch (err) {
                  lastTransientError = err && err.message ? err.message : String(err);
                }
              }
              if (capturedWebviewId || sessionNotFound) break;
              await new Promise((r) => setTimeout(r, 250));
            }
          };
          if (typeof windowMod.withMessageInterceptor === 'function') {
            await windowMod.withMessageInterceptor(({ severity, message }) => {
              if (/session was not found/i.test(message)) {
                sessionNotFound = true;
                return { handled: true, result: undefined };
              }
              if (severity === 'error' && Date.now() < deadline) {
                lastTransientError = message;
                return { handled: true, result: undefined };
              }
              return null;
            }, runPoll);
          } else {
            await runPoll();
          }
          if (sessionNotFound) {
            throw new Error(`OpenCode could not find native session ${normalizedExtSessionId} in this workspace`);
          }
          if (!capturedWebviewId && lastTransientError) {
            throw new Error(`OpenCode failed to open session: ${lastTransientError}`);
          }
          break;
        }
        case 'cline': {
          const canResetNewTask = !normalizedExtSessionId && typeof hasCommand === 'function' && hasCommand('cline.plusButtonClicked');
          const shouldSuppressDuringMount = Boolean(normalizedExtSessionId) || canResetNewTask;
          if (shouldSuppressDuringMount) hostState.suppressNativeSessionReport = true;
          try {
            const res = await windowMod.openWebviewView('claude-dev.SidebarProvider', {
              extensionId: extRec.id,
              tabId: hostTabId,
              title: sessionTitle,
            });
            capturedWebviewId = res.webviewId;
            if (canResetNewTask) {
              try {
                await executeCommand('cline.plusButtonClicked');
              } catch (_) { /* ignore if no active task */ }
            }
          } finally {
            hostState.suppressNativeSessionReport = prevSuppressReport;
          }
          break;
        }
        case 'dsh': {
          const res = await windowMod.openWebviewView('dsh.panel', {
            extensionId: extRec.id,
            tabId: hostTabId,
            title: sessionTitle,
          });
          capturedWebviewId = res.webviewId;
          break;
        }
        case 'antigravity': {
          // Pre-seed `workspaceState['lastConversationId']` BEFORE resolving `antigravity.panel`:
          // `JetskiWebviewProvider.renderWebview` (`extension.js:27933-27934`) reads `lastConversationId`
          // to build `targetRoute: id ? "c/" + id : ""` directly into `#jetski-frame`, hitting the target
          // conversation or a fresh empty conversation on frame 1 without the 2000ms `startNewConversation`
          // timeout reconnect loop or blocking before WKWebView receives `htmlUrl`.
          if (typeof getExtensionContext === 'function') {
            const agCtx = getExtensionContext(extRec.id);
            if (agCtx && agCtx.workspaceState && typeof agCtx.workspaceState.update === 'function') {
              await agCtx.workspaceState.update('lastConversationId', normalizedExtSessionId || undefined);
            }
          }
          const wasAlreadyMounted = typeof windowMod.hasResolvedWebviewView === 'function'
            && windowMod.hasResolvedWebviewView('antigravity.panel');
          hostState.suppressNativeSessionReport = true;
          try {
            const res = await windowMod.openWebviewView('antigravity.panel', {
              extensionId: extRec.id,
              tabId: hostTabId,
              title: sessionTitle,
            });
            capturedWebviewId = res.webviewId;
            if (normalizedExtSessionId && capturedWebviewId && typeof windowMod.armPendingSessionResume === 'function') {
              windowMod.armPendingSessionResume(capturedWebviewId, 'antigravity', normalizedExtSessionId);
            }
            if (capturedWebviewId) {
              const iframeCheck = await waitForAntigravityIframeReady(
                capturedWebviewId,
                Math.min(timeoutMs, 8000),
              );
              if (!iframeCheck.ok) {
                antigravityFallbackReason = iframeCheck.reason || 'Jetski server unavailable';
              }
            }
            if (!antigravityFallbackReason && normalizedExtSessionId) {
              if (wasAlreadyMounted && typeof hasCommand === 'function' && hasCommand('antigravity.openConversation')) {
                void Promise.resolve(executeCommand('antigravity.openConversation', normalizedExtSessionId, cwd || undefined)).catch(() => {});
              }
              resumeDispatched = true;
            } else if (!antigravityFallbackReason && wasAlreadyMounted && typeof hasCommand === 'function' && hasCommand('antigravity.resetConversation')) {
              void Promise.resolve(executeCommand('antigravity.resetConversation')).catch(() => {});
            }
          } finally {
            hostState.suppressNativeSessionReport = prevSuppressReport;
          }
          break;
        }
        case 'pi': {
          const canCreateNewPi = !normalizedExtSessionId && typeof hasCommand === 'function' && hasCommand('piAgent.newSession');
          if (windowMod.viewProviders.has('piAgent.chat')) {
            const shouldSuppressDuringMount = Boolean(normalizedExtSessionId) || canCreateNewPi;
            if (shouldSuppressDuringMount) hostState.suppressNativeSessionReport = true;
            try {
              const res = await windowMod.openWebviewView('piAgent.chat', {
                extensionId: extRec.id,
                tabId: hostTabId,
                title: sessionTitle,
              });
              capturedWebviewId = res.webviewId;
            } finally {
              hostState.suppressNativeSessionReport = prevSuppressReport;
            }
          } else {
            await executeCommand('piAgent.newSession');
          }
          if (normalizedExtSessionId && typeof windowMod.withAutoQuickPick === 'function') {
            const needle = normalizedExtSessionId.toLowerCase();
            try {
              await windowMod.withAutoQuickPick(
                (items) => items.find((it) => {
                  const id = String(it?.entry?.id || '').toLowerCase();
                  const p = String(it?.entry?.path || it?.detail || '').toLowerCase();
                  const desc = String(it?.description || '').toLowerCase();
                  return (id && id === needle) || p.includes(needle) || desc.includes(needle);
                }),
                () => executeCommand('piAgent.resumeSession'),
              );
            } catch (_) {
              throw new Error(`Pi could not find native session ${normalizedExtSessionId} in this workspace`);
            }
            resumeDispatched = true;
          } else if (canCreateNewPi) {
            try {
              if (typeof windowMod.withAutoQuickPick === 'function') {
                await windowMod.withAutoQuickPick(
                  (items) => pickPiDirectoryItem(items, cwd),
                  () => executeCommand('piAgent.newSession'),
                );
              } else {
                await executeCommand('piAgent.newSession');
              }
            } catch (err) {
              hostState.rpc.notify('log.output', {
                channel: 'exthost.pi',
                level: 'warn',
                text: `piAgent.newSession warning: ${err && err.message ? err.message : err}`,
              });
            }
          }
          break;
        }
        default:
          throw new Error(`Unsupported engine "${engine}"`);
      }

      if (!antigravityFallbackReason) {
        ready = await waitForWebviewHtml(createdIds, () => capturedWebviewId, timeoutMs);
      }
    } finally {
      unsubCreate();
      hostState.currentExtensionId = prevExtId;
      hostState.pendingTabId = prevTabId;
      hostState.pendingTabOwnerExtId = prevTabOwnerExtId;
      hostState.pendingExternalCodexThread = prevExternalThread;
      hostState.preferredCwd = prevPreferredCwd;
      hostState.suppressNativeSessionReport = prevSuppressReport;
    }

    if (antigravityFallbackReason) {
      for (const id of createdIds) {
        windowMod.handleWebviewDispose(id);
      }
      if (capturedWebviewId) {
        windowMod.handleWebviewDispose(capturedWebviewId);
      }
      return openBuiltinFallbackPanel({
        sessionId,
        hostTabId,
        engineKey,
        canonicalExtId,
        cwd,
        normalizedExtSessionId,
        sessionTitle,
        statusReason: `Antigravity VS Code extension backend is unavailable in standalone host (${antigravityFallbackReason}). Showing live Antigravity session viewer — switch to CLI Terminal anytime to run interactive agy commands.`,
      });
    }

    const webviewId = ready.webviewId || capturedWebviewId;
    if (!webviewId) {
      throw new Error(`Engine "${engine}" (${extRec.id}) activated but did not create a webview`);
    }
    const finalRec = windowMod.webviews.get(webviewId);
    const hasRenderedHtml = Boolean(
      finalRec
      && finalRec.webview
      && typeof finalRec.webview.html === 'string'
      && finalRec.webview.html.trim().length > 0
    );
    if (!hasRenderedHtml) {
      windowMod.handleWebviewDispose(webviewId);
      throw new Error(`Engine "${engine}" (${extRec.id}) webview did not render HTML within ${timeoutMs}ms`);
    }

    if (normalizedExtSessionId && !resumeDispatched) {
      if (engineKey === 'cline' || engineKey === 'kilo') {
        if (typeof windowMod.armPendingSessionResume === 'function') {
          windowMod.armPendingSessionResume(webviewId, engineKey, normalizedExtSessionId);
        }
        resumeDispatched = true;
      }
    }

    if (sessionId) {
      hostState.sessionToWebview.set(sessionId, webviewId);
    }

    if (finalRec && finalRec.lastNativeId) {
      const confirmedNativeId = finalRec.lastNativeId;
      setImmediate(() => {
        if (windowMod.webviews.has(webviewId)) {
          hostState.rpc.notify('webview.nativeSession', { webviewId, nativeId: confirmedNativeId });
        }
      });
    }

    const finalHtmlUrl = finalRec.htmlUrl || ready.htmlUrl || hostState.assetServer.getWebviewHtmlUrl(webviewId);
    return {
      ok: true,
      webviewId,
      extensionId: extRec.id,
      htmlUrl: finalHtmlUrl,
      title: ready.title || sessionTitle,
      resumed: resumeDispatched,
    };
  }

  let previousLaunch = Promise.resolve();
  return {
    openEngineSession(params) {
      const launch = previousLaunch.then(() => openEngineSession(params));
      previousLaunch = launch.catch(() => {});
      return launch;
    },
  };
}

module.exports = {
  createEngineLaunchers,
  loadLocalHistoryMessages,
  loadLocalHistorySnapshot,
  buildBuiltinLauncherHtml,
};
