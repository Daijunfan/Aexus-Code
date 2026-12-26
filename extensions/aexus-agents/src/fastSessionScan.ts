/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'node:child_process';
import { CloudHostTarget, encodePowerShellCommand, runSshCommand } from './cloudTransport';

export interface LiveProcessMatch {
	readonly engine: string;
	readonly pid: number;
	readonly sessionId?: string;
}

export interface DiscoveredRemoteSessionItem {
	readonly engine: string;
	readonly id: string;
	readonly cwd: string;
	readonly label: string;
	readonly created: number;
	readonly updated: number;
	readonly file?: string;
}

/**
 * Race a promise against a bounded timeout while always clearing the timer in `finally`
 * so zero pending timers leak across scans.
 */
export async function withCleanTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race<T>([
			promise,
			new Promise<T>(resolve => {
				timer = setTimeout(() => resolve(fallback), timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}

/**
 * Shared top-N projection per engine: keeps all live/opened sessions plus up to `maxPerEngine`
 * most recently updated sessions per engine bucket.
 */
export function projectTopSessionsByEngine<TRec extends { readonly engine: string; readonly updated: number }, TOut>(
	records: Iterable<TRec>,
	predicate: (rec: TRec) => boolean,
	isLive: (rec: TRec) => boolean,
	maxPerEngine: number,
	describe: (rec: TRec) => TOut,
): TOut[] {
	const byEngine = new Map<string, TRec[]>();
	for (const rec of records) {
		if (!predicate(rec)) {
			continue;
		}
		let bucket = byEngine.get(rec.engine);
		if (!bucket) {
			bucket = [];
			byEngine.set(rec.engine, bucket);
		}
		bucket.push(rec);
	}
	const out: TOut[] = [];
	for (const bucket of byEngine.values()) {
		bucket.sort((a, b) => b.updated - a.updated);
		let taken = 0;
		for (const rec of bucket) {
			const live = isLive(rec);
			if (live || taken < maxPerEngine) {
				out.push(describe(rec));
				if (!live) {
					taken++;
				}
			}
		}
	}
	return out;
}

function extractFirstTwoArgvTokens(commandLine: string): [string, string] {
	const tokens: string[] = [];
	let i = 0;
	const n = commandLine.length;
	while (i < n && tokens.length < 2) {
		while (i < n && /\s/.test(commandLine[i])) {
			i++;
		}
		if (i >= n) {
			break;
		}
		let quote: '"' | '\'' | undefined;
		let token = '';
		while (i < n) {
			const ch = commandLine[i];
			if (quote) {
				if (ch === quote) {
					quote = undefined;
				} else {
					token += ch;
				}
				i++;
				continue;
			}
			if (ch === '"' || ch === '\'') {
				quote = ch;
				i++;
				continue;
			}
			if (/\s/.test(ch)) {
				break;
			}
			token += ch;
			i++;
		}
		if (token) {
			tokens.push(token);
		}
	}
	return [tokens[0] ?? '', tokens[1] ?? ''];
}

function classifyAgentProcessArgs(args: string): string | undefined {
	if (args.includes('grep') || args.includes('aexus-exthost')) {
		return undefined;
	}
	// Match only the executable token (first token, or second token when launched via node/bun/deno/python/env/npx),
	// preserving quoted paths with spaces on Windows/macOS (e.g. `"C:\Program Files\nodejs\node.exe" "..."`).
	const [firstToken, secondToken] = extractFirstTwoArgvTokens(args);
	const firstBase = firstToken.split(/[/\\]/).pop()?.toLowerCase() ?? '';
	const isWrapper = /^(?:node|nodejs|bun|deno|python3?|env|npx|pnpm|yarn)(?:\.exe)?$/i.test(firstBase);
	const targetToken = isWrapper ? secondToken : firstToken;
	const targetBase = targetToken.split(/[/\\]/).pop()?.toLowerCase() ?? '';
	if (/^claude(?:\.exe|\.cmd|\.js)?$/.test(targetBase) && !args.includes('claude-dev')) {
		return 'aexus-claude';
	}
	if (/^codex(?:\.exe|\.cmd|\.js)?$/.test(targetBase)) {
		return 'aexus-codex';
	}
	if (/^opencode(?:\.exe|\.cmd|\.js)?$/.test(targetBase)) {
		return 'aexus-opencode';
	}
	if (/^pi(?:\.exe|\.cmd|\.js)?$/.test(targetBase) && (args.includes('--resume') || args.includes('pi-coding-agent') || args.includes('--mode rpc') || args.includes(' -p'))) {
		return 'aexus-pi';
	}
	if (/^kilo(?:code)?(?:\.exe|\.cmd|\.js)?$/.test(targetBase)) {
		return 'aexus-kilo';
	}
	if (/^cline(?:\.exe|\.cmd|\.js)?$/.test(targetBase)) {
		return 'aexus-cline';
	}
	if (/^dsh(?:\.exe|\.cmd|\.js)?$/.test(targetBase)) {
		return 'aexus-dsh';
	}
	if (/^agy(?:\.exe|\.cmd|\.js)?$/.test(targetBase) || /^language_server_(?:macos|linux|windows)/.test(firstBase)) {
		return 'aexus-antigravity';
	}
	return undefined;
}

let lastWinProcessProbeAt = 0;
let lastWinProcessMatches: LiveProcessMatch[] = [];
let winProcessProbeInflight: Promise<LiveProcessMatch[]> | undefined;

/**
 * Best-effort local OS process probe for externally launched agent CLI sessions.
 * Works on macOS, Linux, and Windows without throwing.
 */
export async function probeLiveAgentProcesses(): Promise<LiveProcessMatch[]> {
	const liveProcesses: LiveProcessMatch[] = [];
	try {
		if (process.platform === 'win32') {
			// Cold powershell.exe + Get-CimInstance is heavy (~1-2s); cache for 20s and coalesce concurrent cold probes
			if (lastWinProcessProbeAt > 0 && Date.now() - lastWinProcessProbeAt < 20_000) {
				return [...lastWinProcessMatches];
			}
			if (winProcessProbeInflight) {
				return [...(await winProcessProbeInflight)];
			}
			winProcessProbeInflight = (async () => {
				const found: LiveProcessMatch[] = [];
				const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`;
				const stdout = await new Promise<string>(resolve => {
					execFile(
						'powershell.exe',
						['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps],
						{ timeout: 4000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
						(_err, out) => resolve(typeof out === 'string' ? out : ''),
					);
				});
				for (const line of stdout.split(/\r?\n/)) {
					parseProcessLine(line, found);
				}
				lastWinProcessMatches = [...found];
				lastWinProcessProbeAt = Date.now();
				return found;
			})().finally(() => {
				winProcessProbeInflight = undefined;
			});
			return [...(await winProcessProbeInflight)];
		}
		const stdout = await new Promise<string>(resolve => {
			execFile('ps', ['-eo', 'pid=,args='], { timeout: 1500, maxBuffer: 2 * 1024 * 1024 }, (_err, out) => {
				resolve(typeof out === 'string' ? out : '');
			});
		});
		for (const line of stdout.split('\n')) {
			parseProcessLine(line, liveProcesses);
		}
	} catch {
		// Best-effort process probe
	}
	return liveProcesses;
}

function parseProcessLine(line: string, out: LiveProcessMatch[]): void {
	const trimmed = line.trim();
	if (!trimmed) {
		return;
	}
	const sp = trimmed.indexOf(' ');
	if (sp <= 0) {
		return;
	}
	const pid = Number.parseInt(trimmed.slice(0, sp), 10);
	if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) {
		return;
	}
	const args = trimmed.slice(sp + 1);
	const engine = classifyAgentProcessArgs(args);
	if (!engine) {
		return;
	}
	const sidMatch = /(?:--resume|-r|resume|-s)\s+([0-9a-fA-F-]{8,64})/.exec(args);
	out.push({
		engine,
		pid,
		...(sidMatch?.[1] ? { sessionId: sidMatch[1] } : {}),
	});
}

export function buildRemoteFastScanPythonScript(maxPerEngine: number): string {
	return `
import os, sys, json, sqlite3, urllib.parse
try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass
MAX_N = ${maxPerEngine}
HOME = os.path.expanduser('~')
XDG_DATA = os.environ.get('XDG_DATA_HOME') or os.path.join(HOME, '.local', 'share')
LOCAL_APP = os.environ.get('LOCALAPPDATA') or ''
ENGINE_DISPLAY = {
    'claude': 'Claude',
    'codex': 'Codex',
    'pi': 'Pi',
    'opencode': 'OpenCode',
    'kilo': 'Kilo',
    'antigravity': 'Antigravity',
    'dsh': 'DSH',
    'cline': 'Cline',
}

def emit(eng, sid, cwd, label, created, updated, fpath=''):
    if not sid or not cwd: return
    display_eng = ENGINE_DISPLAY.get(eng, eng.capitalize())
    lbl = (label or '').replace('\\r', ' ').replace('\\n', ' ').strip()[:100] or f'{display_eng} Session {sid[:8]}'
    print('__S__:' + json.dumps({'engine': eng, 'id': sid, 'cwd': cwd, 'label': lbl, 'created': int(created), 'updated': int(updated), 'file': fpath}, ensure_ascii=False))

def head_tail_lines(path, head_b=48*1024, tail_b=24*1024):
    try:
        sz = os.path.getsize(path)
        with open(path, 'rb') as f:
            if sz <= head_b + tail_b:
                return f.read().decode('utf-8', 'ignore').splitlines()
            h = f.read(head_b).decode('utf-8', 'ignore').splitlines()
            if tail_b > 0:
                f.seek(max(0, sz - tail_b))
                t = f.read(tail_b).decode('utf-8', 'ignore').splitlines()[1:]
                return h + t
            return h
    except Exception:
        return []

def clean_text(val):
    def _clean_str(raw):
        s = raw.strip()
        if not s:
            return ''
        if s.startswith('<local-command-caveat>') or s.startswith('<system-reminder>') or s.startswith('<task-notification>') or s.startswith('<command-name>') or s.startswith('<environment_context>'):
            return ''
        if s.startswith('<') and '>' in s[:40]:
            return ''
        return s
    if isinstance(val, str):
        return _clean_str(val)
    if isinstance(val, list):
        for b in val:
            if isinstance(b, dict) and b.get('type') == 'text' and isinstance(b.get('text'), str):
                s = _clean_str(b['text'])
                if s:
                    return s
    return ''

# 1. Claude
cl_files = []
cl_root = os.path.join(os.environ.get('CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude'), 'projects')
if os.path.isdir(cl_root):
    for d in os.listdir(cl_root):
        dp = os.path.join(cl_root, d)
        if not os.path.isdir(dp): continue
        for name in os.listdir(dp):
            if name.endswith('.jsonl'):
                fp = os.path.join(dp, name)
                try:
                    st = os.stat(fp)
                    cl_files.append((st.st_mtime, st.st_ctime, fp))
                except Exception: pass
cl_files.sort(key=lambda x: x[0], reverse=True)
for mt, ct, fp in cl_files[:MAX_N]:
    sid = cwd = custom = agent = ulabel = None
    for idx, ln in enumerate(head_tail_lines(fp)):
        if not ln: continue
        is_t = ('"custom-title"' in ln or '"agent-name"' in ln)
        if not is_t and idx > 70 and sid and cwd and ulabel: continue
        try: ev = json.loads(ln)
        except Exception: continue
        if not sid and ev.get('sessionId'): sid = ev['sessionId']
        if not cwd and ev.get('cwd'): cwd = ev['cwd']
        tp = ev.get('type')
        if tp == 'custom-title' and ev.get('customTitle'): custom = str(ev['customTitle']).strip()
        elif tp == 'agent-name' and ev.get('agentName'): agent = str(ev['agentName']).strip()
        elif not ulabel and tp == 'user' and not ev.get('isMeta'):
            msg = ev.get('message') or {}
            t = clean_text(msg.get('content'))
            if t: ulabel = t
    sid = sid or os.path.splitext(os.path.basename(fp))[0]
    emit('claude', sid, cwd, custom or agent or ulabel, ct * 1000, mt * 1000, fp)

# 2. Codex (reads state_5.sqlite FIRST + session_index.jsonl custom titles, skips subagents, falls back to rollout JSONL)
cx_home = os.environ.get('CODEX_HOME') or os.path.join(HOME, '.codex')
cx_titles = {}
cx_idx = os.path.join(cx_home, 'session_index.jsonl')
if os.path.isfile(cx_idx):
    try:
        with open(cx_idx, 'r', encoding='utf-8', errors='ignore') as f:
            for ln in f:
                if not ln.strip(): continue
                try:
                    ev = json.loads(ln)
                    tid = ev.get('id') or ev.get('session_id')
                    ttl = ev.get('thread_name') or ev.get('title')
                    if isinstance(tid, str) and isinstance(ttl, str) and ttl.strip():
                        cx_titles[tid] = ttl.strip()[:120]
                except Exception: pass
    except Exception: pass

def _norm_ts_ms(val, fallback):
    try:
        n = float(val)
        if n <= 0: return fallback
        return int(n * 1000) if n < 1e12 else int(n)
    except Exception:
        return fallback

def _extract_codex_text_parts(parts):
    if not isinstance(parts, list): return ''
    for part in parts:
        if isinstance(part, dict) and str(part.get('type') or '').lower() in ('text', 'input_text'):
            t = clean_text(part.get('text'))
            if t and not t.startswith('#'):
                return t.splitlines()[0][:100]
    return ''

cx_seen_ids = set()
cx_seen_files = set()
cx_emitted = 0
cx_db = os.path.join(cx_home, 'state_5.sqlite')
if os.path.isfile(cx_db):
    try:
        uri = 'file:' + urllib.parse.quote(cx_db.replace('\\\\', '/')) + '?mode=ro'
        con = sqlite3.connect(uri, uri=True, timeout=2.5)
        try:
            cur = con.cursor()
            cols = {row[1] for row in cur.execute('PRAGMA table_info(threads)').fetchall()}
            if 'id' in cols and 'cwd' in cols:
                has_edges = bool(cur.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_spawn_edges'").fetchone())
                select_cols = [
                    'threads.id',
                    'threads.cwd',
                    'threads.rollout_path' if 'rollout_path' in cols else "''",
                    'threads.name' if 'name' in cols else "''",
                    'threads.title' if 'title' in cols else "''",
                    'threads.agent_nickname' if 'agent_nickname' in cols else "''",
                    'threads.first_user_message' if 'first_user_message' in cols else "''",
                    'threads.created_at' if 'created_at' in cols else '0',
                    'threads.updated_at' if 'updated_at' in cols else '0',
                    'threads.updated_at_ms' if 'updated_at_ms' in cols else '0',
                    'threads.source' if 'source' in cols else "''",
                    'threads.attached_thread_parent_id' if 'attached_thread_parent_id' in cols else "''",
                    'thread_spawn_edges.parent_thread_id' if has_edges else "''",
                ]
                join_sql = ' LEFT JOIN thread_spawn_edges ON thread_spawn_edges.child_thread_id = threads.id' if has_edges else ''
                where_sql = ' WHERE COALESCE(threads.archived, 0) <> 1' if 'archived' in cols else ''
                order_sql = ' ORDER BY threads.updated_at DESC' if 'updated_at' in cols else ''
                sql = f"SELECT {', '.join(select_cols)} FROM threads{join_sql}{where_sql}{order_sql} LIMIT ?"
                for row in cur.execute(sql, (MAX_N * 3,)).fetchall():
                    if cx_emitted >= MAX_N: break
                    sid = str(row[0] or '').strip()
                    cwd = str(row[1] or '').strip()
                    if not sid or not cwd or sid in cx_seen_ids: continue
                    rpath = str(row[2] or '').strip()
                    rname = str(row[3] or '').strip()
                    rtitle = str(row[4] or '').strip()
                    rnick = str(row[5] or '').strip()
                    rfirst = str(row[6] or '').strip()
                    rcreated = row[7]
                    rupdated = row[8]
                    rupdated_ms = row[9]
                    rsource = str(row[10] or '')
                    rattached_parent = str(row[11] or '').strip()
                    redge_parent = str(row[12] or '').strip()
                    if redge_parent or rattached_parent or 'subagent' in rsource.lower():
                        continue
                    best_name = rname if (rname and rname != sid) else ''
                    best_first = clean_text(rfirst).splitlines()[0][:100] if clean_text(rfirst) else ''
                    label = cx_titles.get(sid) or best_name or rtitle or rnick or best_first
                    created_ms = _norm_ts_ms(rcreated, 0)
                    updated_ms = _norm_ts_ms(rupdated_ms, 0) or _norm_ts_ms(rupdated, created_ms)
                    if rpath and os.path.isfile(rpath):
                        try:
                            st = os.stat(rpath)
                            if not created_ms: created_ms = int(st.st_ctime * 1000)
                            updated_ms = max(updated_ms, int(st.st_mtime * 1000))
                        except Exception: pass
                    cx_seen_ids.add(sid)
                    if rpath: cx_seen_files.add(os.path.normpath(rpath))
                    cx_emitted += 1
                    emit('codex', sid, cwd, label, created_ms or updated_ms, updated_ms or created_ms, rpath)
        finally:
            con.close()
    except Exception:
        pass

if cx_emitted < MAX_N:
    cx_files = []
    cx_root = os.path.join(cx_home, 'sessions')
    if os.path.isdir(cx_root):
        for root, _, files in os.walk(cx_root):
            for name in files:
                if name.endswith('.jsonl'):
                    fp = os.path.join(root, name)
                    if os.path.normpath(fp) in cx_seen_files: continue
                    try:
                        st = os.stat(fp)
                        cx_files.append((st.st_mtime, st.st_ctime, fp))
                    except Exception: pass
    cx_files.sort(key=lambda x: x[0], reverse=True)
    for mt, ct, fp in cx_files[:MAX_N]:
        if cx_emitted >= MAX_N: break
        sid = cwd = ulabel = nick = None
        is_subagent = False
        for ln in head_tail_lines(fp, 128*1024, 0)[:80]:
            if not ln: continue
            try: ev = json.loads(ln)
            except Exception: continue
            tp = ev.get('type')
            pl = ev.get('payload') or {}
            if not isinstance(pl, dict): continue
            if tp == 'session_meta':
                sid = sid or pl.get('id') or pl.get('session_id')
                cwd = cwd or pl.get('cwd')
                src = pl.get('source')
                sub = src.get('subagent') if isinstance(src, dict) else None
                ts = sub.get('thread_spawn') if isinstance(sub, dict) else None
                nick = nick or pl.get('agent_nickname') or (ts.get('agent_nickname') if isinstance(ts, dict) else None)
                if pl.get('parent_thread_id') or (isinstance(src, dict) and (src.get('subagent') or src.get('parent_thread_id'))):
                    is_subagent = True
                    break
            elif not ulabel and tp == 'event_msg':
                pt = pl.get('type')
                if pt == 'user_message':
                    t = clean_text(pl.get('message'))
                    if t: ulabel = t.splitlines()[0][:100]
                elif pt == 'item_completed':
                    item = pl.get('item')
                    if isinstance(item, dict) and item.get('type') == 'UserMessage':
                        t = _extract_codex_text_parts(item.get('content'))
                        if t: ulabel = t
            elif not ulabel and tp == 'response_item' and pl.get('role') == 'user':
                t = _extract_codex_text_parts(pl.get('content'))
                if t: ulabel = t
            if sid and cwd and (cx_titles.get(sid) or ulabel): break
        if not is_subagent and sid and cwd and sid not in cx_seen_ids:
            cx_seen_ids.add(sid)
            cx_emitted += 1
            emit('codex', sid, cwd, cx_titles.get(sid) or nick or ulabel, ct * 1000, mt * 1000, fp)

# 3. Pi
pi_files = []
pi_root = os.path.join(os.environ.get('PI_CODING_AGENT_DIR') or os.path.join(HOME, '.pi', 'agent'), 'sessions')
if os.path.isdir(pi_root):
    for root, _, files in os.walk(pi_root):
        for name in files:
            if name.endswith('.jsonl'):
                fp = os.path.join(root, name)
                try:
                    st = os.stat(fp)
                    pi_files.append((st.st_mtime, st.st_ctime, fp))
                except Exception: pass
pi_files.sort(key=lambda x: x[0], reverse=True)
for mt, ct, fp in pi_files[:MAX_N]:
    sid = cwd = ulabel = name = None
    for ln in head_tail_lines(fp):
        if not ln or (sid and cwd and ulabel and '"session_info"' not in ln): continue
        try: ev = json.loads(ln)
        except Exception: continue
        tp = ev.get('type')
        if tp == 'session':
            sid = sid or ev.get('id')
            cwd = cwd or ev.get('cwd')
        elif tp == 'session_info':
            name = str(ev.get('name') or '').strip()
        elif not ulabel and tp == 'message':
            msg = ev.get('message') or {}
            if msg.get('role') == 'user':
                t = clean_text(msg.get('content'))
                if t: ulabel = t
    emit('pi', sid, cwd, name or ulabel, ct * 1000, mt * 1000, fp)

# 4. OpenCode & Kilo SQLite (respects XDG_DATA_HOME and Windows LOCALAPPDATA, URL-encoded URI)
db_candidates = [
    ('opencode', os.path.join(XDG_DATA, 'opencode', 'opencode.db')),
    ('kilo', os.path.join(XDG_DATA, 'kilo', 'kilo.db')),
]
if LOCAL_APP:
    db_candidates.extend([
        ('opencode', os.path.join(LOCAL_APP, 'opencode', 'opencode.db')),
        ('kilo', os.path.join(LOCAL_APP, 'kilo', 'kilo.db')),
    ])
seen_dbs = set()
for eng, dbp in db_candidates:
    norm = os.path.normcase(os.path.abspath(dbp))
    if norm in seen_dbs or not os.path.isfile(dbp): continue
    seen_dbs.add(norm)
    try:
        uri_path = urllib.parse.quote(dbp.replace('\\\\', '/'), safe='/:')
        if not uri_path.startswith('/'): uri_path = '/' + uri_path
        con = sqlite3.connect(f'file://{uri_path}?mode=ro', uri=True, timeout=1.0)
        try:
            for row in con.execute('SELECT id, directory, title, time_created, time_updated FROM session WHERE time_archived IS NULL AND parent_id IS NULL ORDER BY time_updated DESC LIMIT ?', (MAX_N,)):
                emit(eng, row[0], row[1], row[2], row[3] or 0, row[4] or 0)
        finally:
            con.close()
    except Exception: pass

# 5. Dsh (aligned with DSH_HOME/storages/session_projcache/sessions/*.json nested record schema)
dsh_home = os.environ.get('DSH_HOME') or os.path.join(HOME, '.dsh')
dsh_cache = os.path.join(dsh_home, 'storages', 'session_projcache', 'sessions')
if os.path.isdir(dsh_cache):
    dsh_files = []
    for name in os.listdir(dsh_cache):
        if name.endswith('.json'):
            fp = os.path.join(dsh_cache, name)
            try:
                st = os.stat(fp)
                dsh_files.append((st.st_mtime, st.st_ctime, fp))
            except Exception: pass
    dsh_files.sort(key=lambda x: x[0], reverse=True)
    for mt, ct, fp in dsh_files[:MAX_N]:
        try:
            with open(fp, 'r', encoding='utf-8', errors='ignore') as f:
                ev = json.load(f)
            if isinstance(ev, dict):
                rec = ev.get('record') if isinstance(ev.get('record'), dict) else ev
                ident = rec.get('identity') if isinstance(rec.get('identity'), dict) else {}
                rows = rec.get('rows') if isinstance(rec.get('rows'), dict) else {}
                sub_val = (rows.get('subagent') or {}).get('val') if isinstance(rows.get('subagent'), dict) else None
                meta_val = (rows.get('sessionListMetadata') or {}).get('val') if isinstance(rows.get('sessionListMetadata'), dict) else None
                if (ident.get('parentSessionId') or ident.get('parentId') or rec.get('parentSessionId') or rec.get('parentId')
                    or (isinstance(sub_val, dict) and (sub_val.get('parentSessionId') or sub_val.get('parentId')))
                    or (isinstance(meta_val, dict) and (meta_val.get('parentSessionId') or meta_val.get('parentId')))):
                    continue
                sid = ev.get('session_id') or ev.get('sessionId') or ev.get('id') or os.path.splitext(os.path.basename(fp))[0]
                wd_row = rows.get('workingDirectory') if isinstance(rows.get('workingDirectory'), dict) else {}
                wd_val = wd_row.get('val')
                cwd = (wd_val.get('cwd') if isinstance(wd_val, dict) else (wd_val if isinstance(wd_val, str) else None)) or ident.get('cwd') or rec.get('cwd') or ev.get('cwd') or ev.get('workspace')
                t_row = rows.get('title') if isinstance(rows.get('title'), dict) else {}
                t_val = t_row.get('val')
                ulabel = (t_val.get('title') if isinstance(t_val, dict) else (t_val if isinstance(t_val, str) else None)) or rec.get('title') or ev.get('title') or ev.get('summary')
                if sid and cwd:
                    # Emit empty file so DshRuntime resolves actual .jsonl/.jsonl.zstd transcript rather than projcache json
                    emit('dsh', sid, cwd, ulabel, ct * 1000, mt * 1000, '')
        except Exception: pass

# 6. Cline (aligned with CLINE_DIR/data/sessions/<sid>/<sid>.messages.json)
cline_home = os.environ.get('CLINE_DIR') or os.path.join(HOME, '.cline')
cline_root = os.path.join(cline_home, 'data', 'sessions')
if os.path.isdir(cline_root):
    cln_dirs = []
    for name in os.listdir(cline_root):
        dp = os.path.join(cline_root, name)
        if os.path.isdir(dp):
            msg_fp = os.path.join(dp, f'{name}.messages.json')
            if os.path.isfile(msg_fp):
                try:
                    st = os.stat(msg_fp)
                    cln_dirs.append((st.st_mtime, st.st_ctime, name, msg_fp))
                except Exception: pass
    cln_dirs.sort(key=lambda x: x[0], reverse=True)
    for mt, ct, sid, msg_fp in cln_dirs[:MAX_N]:
        cwd = None
        ulabel = None
        meta_p = os.path.join(os.path.dirname(msg_fp), 'metadata.json')
        if os.path.isfile(meta_p):
            try:
                with open(meta_p, 'r', encoding='utf-8', errors='ignore') as f:
                    md = json.load(f)
                if isinstance(md, dict):
                    cwd = md.get('cwd') or md.get('workspacePath') or md.get('workingDirectory')
                    ulabel = md.get('title') or md.get('task')
            except Exception: pass
        if sid and cwd:
            emit('cline', sid, cwd, ulabel, ct * 1000, mt * 1000, msg_fp)

# 7. Antigravity (conversation_summaries.db)
def agy_uri_to_path(raw):
    if not isinstance(raw, str) or not raw: return ''
    if raw.startswith('file://'):
        p = urllib.parse.unquote(urllib.parse.urlparse(raw).path)
        if len(p) >= 3 and p[0] == '/' and p[2] == ':': p = p[1:]
        return p
    return raw

agy_seen = set()
agy_home = os.path.join(HOME, '.gemini', 'antigravity')
agy_db = os.path.join(agy_home, 'conversation_summaries.db')
if os.path.isfile(agy_db):
    try:
        uri_path = urllib.parse.quote(agy_db.replace('\\\\', '/'), safe='/:')
        if not uri_path.startswith('/'): uri_path = '/' + uri_path
        con = sqlite3.connect(f'file://{uri_path}?mode=ro', uri=True, timeout=1.0)
        try:
            for cid, title, preview, lmt, wuris, luit in con.execute("SELECT conversation_id, title, preview, last_modified_time, workspace_uris, last_user_input_time FROM conversation_summaries WHERE COALESCE(parent_conversation_id, '') = '' AND COALESCE(killed, 0) = 0 AND COALESCE(step_count, 1) > 0 AND COALESCE(source, '') != 'CORTEX_TRAJECTORY_SOURCE_CLI' AND (COALESCE(project_id, '') != 'default-cli-project' OR COALESCE(title, '') != '') ORDER BY last_modified_time DESC LIMIT ?", (MAX_N,)):
                if not cid or cid in agy_seen: continue
                agy_seen.add(cid)
                cwd = ''
                try:
                    arr = json.loads(wuris or '[]')
                    if isinstance(arr, list):
                        paths = [p for p in (agy_uri_to_path(u) for u in arr) if p]
                        for p in paths:
                            np = os.path.normpath(p).rstrip('/')
                            if np not in (os.path.normpath(HOME).rstrip('/'), '/tmp', '/private/tmp'):
                                cwd = p
                                break
                        if not cwd and paths:
                            cwd = paths[0]
                except Exception: pass
                if not cwd: cwd = HOME
                ts_ms = 0
                for raw_ts in (lmt, luit):
                    if isinstance(raw_ts, (int, float)) and raw_ts > 0:
                        ts_ms = int(raw_ts * 1000) if raw_ts < 1e12 else int(raw_ts)
                        break
                    if isinstance(raw_ts, str) and raw_ts.strip():
                        try:
                            from datetime import datetime
                            ts = int(datetime.fromisoformat(raw_ts.replace('Z', '+00:00')).timestamp() * 1000)
                            if ts > 946684800000:
                                ts_ms = ts
                                break
                        except Exception: pass
                lbl = (title or preview or '').strip().split('\\n')[0][:100]
                emit('antigravity', str(cid), cwd, lbl, ts_ms, ts_ms, '')
        finally:
            con.close()
    except Exception: pass
`;
}

function buildWindowsFastScanPowerShellScript(maxPerEngine: number): string {
	return [
		`$ErrorActionPreference='SilentlyContinue'`,
		`$utf8=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=$utf8; $OutputEncoding=$utf8`,
		`$max=${maxPerEngine}`,
		`function Emit($eng,$id,$cwd,$lbl,$cr,$up,$fp){ if(-not $id -or -not $cwd){return}; $o=@{engine=$eng;id=$id;cwd=$cwd;label=$lbl;created=[long]$cr;updated=[long]$up;file=$fp}|ConvertTo-Json -Compress; Write-Output ("__S__:"+$o) }`,
		`function Read-Head($path,$n){ $out=@(); $fs=$null; $sr=$null; try{ $fs=[System.IO.FileStream]::new($path,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::ReadWrite); $sr=[System.IO.StreamReader]::new($fs,[System.Text.Encoding]::UTF8,$true); while($out.Count -lt $n -and -not $sr.EndOfStream){ $out+=$sr.ReadLine() } }finally{ if($sr){ $sr.Dispose() }; if($fs){ $fs.Dispose() } }; return $out }`,
		`$clDir=if($env:CLAUDE_CONFIG_DIR){ Join-Path $env:CLAUDE_CONFIG_DIR 'projects' }else{ Join-Path $env:USERPROFILE '.claude\\projects' }`,
		`if(Test-Path $clDir){ Get-ChildItem -Path $clDir -Directory | ForEach-Object { Get-ChildItem -Path $_.FullName -Filter '*.jsonl' -File } | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First $max | ForEach-Object { $f=$_; $id=$null;$cwd=$null;$lbl=$null; foreach($ln in (@(Read-Head $f.FullName 60) + @(Get-Content -LiteralPath $f.FullName -Tail 30 -Encoding UTF8 | Where-Object { $_.Contains('"custom-title"') }))){ if(-not $ln){continue}; try{$j=$ln|ConvertFrom-Json}catch{continue}; if(-not $id -and $j.sessionId){$id=$j.sessionId}; if(-not $cwd -and $j.cwd){$cwd=$j.cwd}; if($j.type -eq 'custom-title' -and $j.customTitle){$lbl=$j.customTitle}; if(-not $lbl -and $j.type -eq 'user' -and -not $j.isMeta -and $j.message -and $j.message.content){ $c=$j.message.content; if($c -is [string]){ $s=$c.Trim(); if($s -and -not $s.StartsWith('<')){$lbl=$s.Substring(0,[Math]::Min(80,$s.Length))} } } }; if(-not $id){$id=[System.IO.Path]::GetFileNameWithoutExtension($f.Name)}; if(-not $lbl){$lbl='Claude Session '+$id.Substring(0,[Math]::Min(8,$id.Length))}; $up=[DateTimeOffset]::new($f.LastWriteTimeUtc).ToUnixTimeMilliseconds(); $cr=[DateTimeOffset]::new($f.CreationTimeUtc).ToUnixTimeMilliseconds(); Emit 'claude' $id $cwd $lbl $cr $up $f.FullName } }`,
		`$cxDir=Join-Path $env:USERPROFILE '.codex\\sessions'`,
		`if(Test-Path $cxDir){ Get-ChildItem -Path $cxDir -Filter '*.jsonl' -Recurse -File | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First $max | ForEach-Object { $f=$_; $id=$null;$cwd=$null;$lbl=$null; foreach($ln in (Read-Head $f.FullName 40)){ if(-not $ln){continue}; try{$j=$ln|ConvertFrom-Json}catch{continue}; if($j.type -eq 'session_meta' -and $j.payload){ if(-not $id){$id=$j.payload.id}; if(-not $cwd){$cwd=$j.payload.cwd} }; if(-not $lbl -and $j.type -eq 'event_msg' -and $j.payload -and $j.payload.type -eq 'user_message' -and $j.payload.message){ $s=([string]$j.payload.message).Trim(); if($s -and -not $s.StartsWith('<')){$lbl=$s.Substring(0,[Math]::Min(80,$s.Length))} }; if($id -and $cwd -and $lbl){break} }; if($id -and $cwd){ if(-not $lbl){$lbl='Codex Session '+$id.Substring(0,[Math]::Min(8,$id.Length))}; $up=[DateTimeOffset]::new($f.LastWriteTimeUtc).ToUnixTimeMilliseconds(); $cr=[DateTimeOffset]::new($f.CreationTimeUtc).ToUnixTimeMilliseconds(); Emit 'codex' $id $cwd $lbl $cr $up $f.FullName } } }`,
		`$piDir=if($env:PI_CODING_AGENT_DIR){ Join-Path $env:PI_CODING_AGENT_DIR 'sessions' }else{ Join-Path $env:USERPROFILE '.pi\\agent\\sessions' }`,
		`if(Test-Path $piDir){ Get-ChildItem -Path $piDir -Filter '*.jsonl' -Recurse -File | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First $max | ForEach-Object { $f=$_; $id=$null;$cwd=$null;$lbl=$null; $name=$null; foreach($ln in (@(Read-Head $f.FullName 40) + @(Get-Content -LiteralPath $f.FullName -Tail 30 -Encoding UTF8 | Where-Object { $_.Contains('"session_info"') }))){ if(-not $ln){continue}; try{$j=$ln|ConvertFrom-Json}catch{continue}; if($j.type -eq 'session_info'){ $name=([string]$j.name).Trim() }; if($j.type -eq 'session'){ if(-not $id){$id=$j.id}; if(-not $cwd){$cwd=$j.cwd} }; if(-not $lbl -and $j.type -eq 'message' -and $j.message -and $j.message.role -eq 'user' -and $j.message.content){ $c=$j.message.content; if($c -is [string]){ $s=$c.Trim(); if($s -and -not $s.StartsWith('<')){$lbl=$s.Substring(0,[Math]::Min(80,$s.Length))} } } }; if($id -and $cwd){ if($name){$lbl=$name}; if(-not $lbl){$lbl='Pi Session '+$id.Substring(0,[Math]::Min(8,$id.Length))}; $up=[DateTimeOffset]::new($f.LastWriteTimeUtc).ToUnixTimeMilliseconds(); $cr=[DateTimeOffset]::new($f.CreationTimeUtc).ToUnixTimeMilliseconds(); Emit 'pi' $id $cwd $lbl $cr $up $f.FullName } } }`,
	].join('; ');
}

export async function scanRemoteHostSessionsFast(
	target: CloudHostTarget,
	options: { readonly maxPerEngine: number; readonly timeoutMs: number },
): Promise<{ readonly ok: boolean; readonly items: DiscoveredRemoteSessionItem[] }> {
	const pyScript = buildRemoteFastScanPythonScript(options.maxPerEngine);
	let stdoutText = '';
	let scanOk = false;

	if (target.os === 'windows') {
		const pyRes = await runSshCommand(target, 'python -', { stdin: pyScript, timeoutMs: options.timeoutMs, useMux: true }).catch(() => undefined);
		if (pyRes && pyRes.code === 0) {
			scanOk = true;
			stdoutText = pyRes.stdout.toString('utf8');
		} else {
			const psScript = buildWindowsFastScanPowerShellScript(options.maxPerEngine);
			const cmd = `powershell -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellCommand(psScript)}`;
			const res = await runSshCommand(target, cmd, { timeoutMs: options.timeoutMs, useMux: true }).catch(() => undefined);
			if (res && res.code === 0) {
				scanOk = true;
				stdoutText = res.stdout.toString('utf8');
			}
		}
	} else {
		const cmd = `sh -c 'PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"; export PATH; if command -v python3 >/dev/null 2>&1; then exec python3 -; elif command -v python >/dev/null 2>&1; then exec python -; else exit 127; fi'`;
		const res = await runSshCommand(target, cmd, { stdin: pyScript, timeoutMs: options.timeoutMs, useMux: true }).catch(() => undefined);
		if (res && res.code === 0) {
			scanOk = true;
			stdoutText = res.stdout.toString('utf8');
		}
	}

	const items: DiscoveredRemoteSessionItem[] = [];
	if (scanOk && stdoutText) {
		for (const line of stdoutText.split(/\r?\n/)) {
			if (!line.startsWith('__S__:')) {
				continue;
			}
			try {
				const raw = JSON.parse(line.slice(6)) as {
					readonly engine?: string;
					readonly id?: string;
					readonly cwd?: string;
					readonly label?: string;
					readonly created?: number;
					readonly updated?: number;
					readonly file?: string;
				};
				if (!raw.engine || !raw.id || !raw.cwd) {
					continue;
				}
				const now = Date.now();
				const engineLower = raw.engine.toLowerCase();
				const fallbackEngineNames: Readonly<Record<string, string>> = {
					claude: 'Claude',
					codex: 'Codex',
					pi: 'Pi',
					opencode: 'OpenCode',
					kilo: 'Kilo',
					antigravity: 'Antigravity',
					dsh: 'DSH',
					cline: 'Cline',
				};
				const displayEngine = fallbackEngineNames[engineLower] ?? raw.engine;
				items.push({
					engine: engineLower,
					id: raw.id,
					cwd: raw.cwd,
					label: raw.label || `${displayEngine} Session ${raw.id.slice(0, 8)}`,
					created: raw.created || raw.updated || now,
					updated: raw.updated || raw.created || now,
					file: raw.file || undefined,
				});
			} catch {
				// Skip malformed line
			}
		}
	}
	return { ok: scanOk, items };
}
