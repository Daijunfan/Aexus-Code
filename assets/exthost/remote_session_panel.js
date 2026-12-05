'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const REMOTE_POSIX_PATH =
  '$HOME/.npm-global/bin:$HOME/.local/bin:$HOME/.gemini/bin:$HOME/.cargo/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH';

function shellSingleQuote(str) {
  return "'" + String(str ?? '').replace(/'/g, "'\"'\"'") + "'";
}

function expandLocalTilde(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function formatResilientPosixCd(cwd) {
  const dir = String(cwd || '').trim();
  if (!dir || dir === '~' || dir === '~/') return '';
  if (dir.startsWith('~/')) {
    const q = shellSingleQuote(dir.slice(2));
    return `{ cd -- "$HOME"/${q} 2>/dev/null || { _d="$HOME"/${q}; while [ -n "$_d" ] && [ "$_d" != "/" ] && [ ! -d "$_d" ]; do _d=\${_d%/*}; done; cd -- "\${_d:-$HOME}" 2>/dev/null || cd -- "$HOME"; }; }`;
  }
  const q = shellSingleQuote(dir);
  return `{ cd -- ${q} 2>/dev/null || { _d=${q}; while [ -n "$_d" ] && [ "$_d" != "/" ] && [ ! -d "$_d" ]; do _d=\${_d%/*}; done; cd -- "\${_d:-$HOME}" 2>/dev/null || cd -- "$HOME"; }; }`;
}

function sshControlSocketPath(remoteHost) {
  if (process.platform === 'win32') return null;
  try {
    const dir = path.join(os.homedir(), '.aexus-code', 'ssh-ctl');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = [
      remoteHost.user || '',
      remoteHost.hostname || remoteHost.alias || remoteHost.hostId || '',
      String(remoteHost.port || 22),
      remoteHost.proxyJump || '',
    ].join('|');
    const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
    return path.join(dir, `w-${hash}`);
  } catch (_) {
    return null;
  }
}

function buildSshBaseArgs(remoteHost) {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ];
  const ctl = sshControlSocketPath(remoteHost);
  if (ctl) {
    args.push('-o', 'ControlMaster=auto', '-o', 'ControlPersist=120s', '-o', `ControlPath=${ctl}`);
  }
  if (remoteHost.port && Number(remoteHost.port) > 0 && Number(remoteHost.port) !== 22) {
    args.push('-p', String(remoteHost.port));
  }
  if (remoteHost.identityFile && String(remoteHost.identityFile).trim()) {
    args.push('-i', expandLocalTilde(String(remoteHost.identityFile).trim()));
  }
  if (remoteHost.proxyJump && String(remoteHost.proxyJump).trim()) {
    args.push('-J', String(remoteHost.proxyJump).trim());
  }
  const hostPart = String(remoteHost.hostname || remoteHost.alias || remoteHost.hostId || '').trim();
  const userPart = remoteHost.user && String(remoteHost.user).trim() ? `${String(remoteHost.user).trim()}@` : '';
  args.push('--', `${userPart}${hostPart}`);
  return args;
}

function runSshCapture(remoteHost, remoteCmd, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const args = [...buildSshBaseArgs(remoteHost), remoteCmd];
    const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch (_) {}
      finish(-1);
    }, timeoutMs);
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => {
      errChunks.push(Buffer.from(String(err.message || err)));
      finish(-1);
    });
    child.on('close', (code) => finish(code ?? -1));
  });
}

function summarizeToolInput(input) {
  if (!input) return '';
  if (typeof input === 'string') {
    const c = input.trim().replace(/\s+/g, ' ');
    return c.length > 100 ? `${c.slice(0, 100)}…` : c;
  }
  if (typeof input !== 'object') return '';
  for (const k of ['command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt']) {
    if (typeof input[k] === 'string' && input[k].trim()) {
      const c = input[k].trim().replace(/\s+/g, ' ');
      return c.length > 100 ? `${c.slice(0, 100)}…` : c;
    }
  }
  try {
    const s = JSON.stringify(input);
    return s.length > 100 ? `${s.slice(0, 100)}…` : s;
  } catch (_) {
    return '';
  }
}

function extractToolDiff(name, input) {
  if (!input || typeof input !== 'object') return null;
  const oldStr = typeof input.old_string === 'string' ? input.old_string : (typeof input.oldText === 'string' ? input.oldText : null);
  const newStr = typeof input.new_string === 'string' ? input.new_string : (typeof input.newText === 'string' ? input.newText : null);
  if (oldStr !== null || newStr !== null) {
    const file = input.file_path || input.path || '';
    const lines = [];
    if (oldStr) {
      for (const l of oldStr.split('\n').slice(0, 40)) lines.push(`- ${l}`);
    }
    if (newStr) {
      for (const l of newStr.split('\n').slice(0, 40)) lines.push(`+ ${l}`);
    }
    return { file, text: lines.join('\n') };
  }
  if ((/write/i.test(String(name || ''))) && typeof input.content === 'string') {
    const file = input.file_path || input.path || '';
    const lines = input.content.split('\n').slice(0, 40).map((l) => `+ ${l}`);
    return { file, text: lines.join('\n') };
  }
  return null;
}

function parseClaudeJsonlTranscript(rawText) {
  const messages = [];
  let model = '';
  const lines = String(rawText || '').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch (_) {
      continue;
    }
    if (!ev || typeof ev !== 'object' || ev.isMeta) continue;
    if (ev.type === 'user') {
      const content = ev.message?.content ?? ev.content;
      const parts = [];
      if (typeof content === 'string') {
        const t = content.trim();
        if (t && !t.startsWith('<command-name>') && !t.startsWith('<local-command-')) parts.push(t);
      } else if (Array.isArray(content)) {
        for (const blk of content) {
          if (!blk || typeof blk !== 'object') continue;
          if (blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
            const t = blk.text.trim();
            if (!t.startsWith('<command-name>') && !t.startsWith('<local-command-')) parts.push(t);
          }
        }
      }
      if (parts.length > 0) {
        messages.push({ role: 'user', text: parts.join('\n\n'), thinking: [], tools: [] });
      }
    } else if (ev.type === 'assistant') {
      const msg = ev.message || {};
      if (typeof msg.model === 'string' && msg.model.trim()) model = msg.model.trim();
      const content = msg.content ?? ev.content;
      const texts = [];
      const thinking = [];
      const tools = [];
      if (typeof content === 'string' && content.trim()) {
        texts.push(content.trim());
      } else if (Array.isArray(content)) {
        for (const blk of content) {
          if (!blk || typeof blk !== 'object') continue;
          if (blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
            texts.push(blk.text.trim());
          } else if (blk.type === 'thinking' && typeof blk.thinking === 'string' && blk.thinking.trim()) {
            thinking.push(blk.thinking.trim());
          } else if (blk.type === 'tool_use') {
            tools.push({
              name: String(blk.name || 'Tool'),
              summary: summarizeToolInput(blk.input),
              diff: extractToolDiff(blk.name, blk.input),
            });
          }
        }
      }
      if (texts.length > 0 || thinking.length > 0 || tools.length > 0) {
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant') {
          if (texts.length > 0) last.text = last.text ? `${last.text}\n\n${texts.join('\n\n')}` : texts.join('\n\n');
          if (thinking.length > 0) last.thinking.push(...thinking);
          if (tools.length > 0) last.tools.push(...tools);
        } else {
          messages.push({ role: 'assistant', text: texts.join('\n\n'), thinking, tools });
        }
      }
    }
  }
  return { messages: messages.slice(-120), model };
}

function parseCodexJsonlTranscript(rawText) {
  const messages = [];
  let model = '';
  for (const line of String(rawText || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    let ev;
    try { ev = JSON.parse(trimmed); } catch (_) { continue; }
    if (!ev || typeof ev !== 'object') continue;
    const payload = ev.payload || {};
    if (ev.type === 'turn_context' && typeof payload.model === 'string') {
      model = payload.model;
    } else if (ev.type === 'event_msg') {
      if (payload.type === 'user_message' && typeof payload.message === 'string' && payload.message.trim()) {
        messages.push({ role: 'user', text: payload.message.trim(), thinking: [], tools: [] });
      } else if (payload.type === 'agent_message' && typeof payload.message === 'string' && payload.message.trim()) {
        messages.push({ role: 'assistant', text: payload.message.trim(), thinking: [], tools: [] });
      }
    } else if (ev.type === 'response_item' && payload.type === 'message') {
      const role = payload.role === 'user' ? 'user' : (payload.role === 'assistant' ? 'assistant' : null);
      if (!role) continue;
      const texts = [];
      for (const blk of Array.isArray(payload.content) ? payload.content : []) {
        if (blk && typeof blk.text === 'string' && blk.text.trim()) texts.push(blk.text.trim());
      }
      if (texts.length > 0) {
        const text = texts.join('\n\n');
        const last = messages[messages.length - 1];
        if (!(last && last.role === role && last.text === text)) {
          messages.push({ role, text, thinking: [], tools: [] });
        }
      }
    }
  }
  return { messages: messages.slice(-120), model };
}

function parseGenericJsonlTranscript(rawText) {
  const messages = [];
  for (const line of String(rawText || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    let ev;
    try { ev = JSON.parse(trimmed); } catch (_) { continue; }
    if (!ev || typeof ev !== 'object') continue;
    const role = ev.role || ev.message?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = ev.content ?? ev.message?.content;
    let text = '';
    if (typeof content === 'string') {
      text = content.trim();
    } else if (Array.isArray(content)) {
      text = content.map((b) => (typeof b?.text === 'string' ? b.text : '')).filter(Boolean).join('\n\n').trim();
    }
    if (text) messages.push({ role, text, thinking: [], tools: [] });
  }
  return { messages: messages.slice(-120), model: '' };
}

async function fetchRemoteHistory(remoteHost, engineKey, extSessionId) {
  const sid = String(extSessionId || '').trim();
  const srcPath = String(remoteHost.sourcePath || '').trim();
  if (!sid && !srcPath) {
    return { messages: [], model: '', error: null };
  }
  const isWin = String(remoteHost.os || '').toLowerCase() === 'windows';
  if (isWin) {
    if (!srcPath) return { messages: [], model: '', error: null };
    const safePath = srcPath.replace(/'/g, "''");
    const cmd = `powershell -NoProfile -NonInteractive -Command "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; if (Test-Path -LiteralPath '${safePath}') { Get-Content -LiteralPath '${safePath}' -Tail 400 -Encoding UTF8 }"`;
    const res = await runSshCapture(remoteHost, cmd, 15000);
    if (res.code !== 0 && !res.stdout) return { messages: [], model: '', error: res.stderr.trim() || null };
    const parsed = engineKey === 'claude'
      ? parseClaudeJsonlTranscript(res.stdout)
      : engineKey === 'codex'
        ? parseCodexJsonlTranscript(res.stdout)
        : parseGenericJsonlTranscript(res.stdout);
    return { ...parsed, error: null };
  }

  const pyExtract = [
    'import json,os,sys,glob',
    'eng,sid,src=sys.argv[1],sys.argv[2],sys.argv[3]',
    'p=src if src and os.path.isfile(src) else ""',
    'if not p and eng=="claude" and sid:',
    '  root=os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"),"projects")',
    '  m=glob.glob(os.path.join(root,"*",sid+".jsonl"))',
    '  p=m[0] if m else ""',
    'elif not p and eng=="codex" and sid:',
    '  root=os.path.join(os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex"),"sessions")',
    '  m=glob.glob(os.path.join(root,"**","*"+sid+"*.jsonl"),recursive=True)',
    '  p=m[0] if m else ""',
    'if not p or not os.path.isfile(p): sys.exit(0)',
    'msgs=[]; model=""',
    'def sum_in(inp):',
    '  if isinstance(inp,str): return inp.strip()[:120]',
    '  if not isinstance(inp,dict): return ""',
    '  for k in ("command","cmd","file_path","path","pattern","query","url","description","prompt"):',
    '    v=inp.get(k)',
    '    if isinstance(v,str) and v.strip(): return v.strip().replace("\\n"," ")[:120]',
    '  return ""',
    'with open(p,"rb") as f:',
    '  for raw in f:',
    '    if not raw.startswith(b"{"): continue',
    '    if eng=="claude" and b"\\"type\\":\\"user\\"" not in raw and b"\\"type\\": \\"user\\"" not in raw and b"\\"type\\":\\"assistant\\"" not in raw and b"\\"type\\": \\"assistant\\"" not in raw: continue',
    '    try: ev=json.loads(raw.decode("utf-8","replace"))',
    '    except Exception: continue',
    '    if not isinstance(ev,dict) or ev.get("isMeta"): continue',
    '    if eng=="claude":',
    '      t=ev.get("type")',
    '      if t=="user":',
    '        c=(ev.get("message") or {}).get("content", ev.get("content"))',
    '        parts=[]',
    '        if isinstance(c,str):',
    '          s=c.strip()',
    '          if s and not s.startswith("<command-name>") and not s.startswith("<local-command-"): parts.append(s)',
    '        elif isinstance(c,list):',
    '          for b in c:',
    '            if isinstance(b,dict) and b.get("type")=="text" and isinstance(b.get("text"),str):',
    '              s=b["text"].strip()',
    '              if s and not s.startswith("<command-name>") and not s.startswith("<local-command-"): parts.append(s)',
    '        if parts: msgs.append({"role":"user","text":"\\n\\n".join(parts)[:12000],"thinking":[],"tools":[]})',
    '      elif t=="assistant":',
    '        m=ev.get("message") or {}',
    '        if isinstance(m.get("model"),str) and m["model"].strip(): model=m["model"].strip()',
    '        c=m.get("content", ev.get("content"))',
    '        txts=[]; th=[]; tls=[]',
    '        if isinstance(c,str) and c.strip(): txts.append(c.strip())',
    '        elif isinstance(c,list):',
    '          for b in c:',
    '            if not isinstance(b,dict): continue',
    '            bt=b.get("type")',
    '            if bt=="text" and isinstance(b.get("text"),str) and b["text"].strip(): txts.append(b["text"].strip())',
    '            elif bt=="thinking" and isinstance(b.get("thinking"),str) and b["thinking"].strip(): th.append(b["thinking"].strip()[:4000])',
    '            elif bt=="tool_use":',
    '              inp=b.get("input")',
    '              diff=None',
    '              if isinstance(inp,dict) and (isinstance(inp.get("old_string"),str) or isinstance(inp.get("new_string"),str)):',
    '                dl=["- "+l for l in str(inp.get("old_string") or "").splitlines()[:30]]+["+ "+l for l in str(inp.get("new_string") or "").splitlines()[:30]]',
    '                diff={"file":str(inp.get("file_path") or inp.get("path") or ""),"text":"\\n".join(dl)}',
    '              tls.append({"name":str(b.get("name") or "Tool"),"summary":sum_in(inp),"diff":diff})',
    '        if txts or th or tls:',
    '          if msgs and msgs[-1]["role"]=="assistant":',
    '            if txts: msgs[-1]["text"]=(msgs[-1]["text"]+"\\n\\n" if msgs[-1]["text"] else "")+"\\n\\n".join(txts)',
    '            msgs[-1]["thinking"].extend(th); msgs[-1]["tools"].extend(tls)',
    '          else: msgs.append({"role":"assistant","text":"\\n\\n".join(txts)[:16000],"thinking":th,"tools":tls})',
    '    elif eng=="codex":',
    '      pl=ev.get("payload") or {}',
    '      if ev.get("type")=="turn_context" and isinstance(pl.get("model"),str): model=pl["model"]',
    '      elif ev.get("type")=="event_msg":',
    '        if pl.get("type")=="user_message" and isinstance(pl.get("message"),str) and pl["message"].strip():',
    '          msgs.append({"role":"user","text":pl["message"].strip()[:12000],"thinking":[],"tools":[]})',
    '        elif pl.get("type")=="agent_message" and isinstance(pl.get("message"),str) and pl["message"].strip():',
    '          msgs.append({"role":"assistant","text":pl["message"].strip()[:16000],"thinking":[],"tools":[]})',
    '    else:',
    '      role=ev.get("role") or (ev.get("message") or {}).get("role")',
    '      if role in ("user","assistant"):',
    '        c=ev.get("content") or (ev.get("message") or {}).get("content")',
    '        txt=c.strip() if isinstance(c,str) else ("\\n\\n".join(b.get("text","") for b in c if isinstance(b,dict) and isinstance(b.get("text"),str)).strip() if isinstance(c,list) else "")',
    '        if txt: msgs.append({"role":role,"text":txt[:16000],"thinking":[],"tools":[]})',
    'print(json.dumps({"messages":msgs[-80:],"model":model},ensure_ascii=False))',
  ].join('\n');

  const remoteCmd = `python3 -c ${shellSingleQuote(pyExtract)} ${shellSingleQuote(engineKey)} ${shellSingleQuote(sid)} ${shellSingleQuote(srcPath)}`;
  const res = await runSshCapture(remoteHost, remoteCmd, 20000);
  if (res.code === 0 && res.stdout.trim()) {
    try {
      const parsed = JSON.parse(res.stdout.trim());
      return {
        messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        model: typeof parsed.model === 'string' ? parsed.model : '',
        error: null,
      };
    } catch (_) {
      // fall through
    }
  }
  if (res.code !== 0 && !res.stdout) {
    return { messages: [], model: '', error: res.stderr.trim() || 'SSH history fetch failed' };
  }
  return { messages: [], model: '', error: null };
}

function buildRemoteTurnCommand(engineKey, cwd, extSessionId, promptText, isWindows) {
  const sid = String(extSessionId || '').trim();
  if (isWindows) {
    const cdPart = cwd ? `(cd /d "${String(cwd).replace(/"/g, '')}" 2>nul || cd /d "%USERPROFILE%") && ` : '';
    const qPrompt = `"${String(promptText).replace(/"/g, '\\"')}"`;
    if (engineKey === 'claude') {
      const resFlag = sid ? `--resume ${sid} ` : '';
      return { cmd: `${cdPart}set "CLAUDECODE=" && claude -p --output-format stream-json --verbose --permission-mode bypassPermissions ${resFlag}`, stdin: promptText };
    }
    if (engineKey === 'codex') {
      const resArgs = sid ? `resume ${sid} ` : '';
      return { cmd: `${cdPart}codex exec --json --dangerously-bypass-approvals-and-sandbox ${resArgs}-`, stdin: promptText };
    }
    return { cmd: `${cdPart}${engineKey} ${qPrompt}`, stdin: null };
  }

  const cdPart = formatResilientPosixCd(cwd);
  const prefix = cdPart
    ? `${cdPart} && CLAUDECODE= PATH="${REMOTE_POSIX_PATH}"`
    : `CLAUDECODE= PATH="${REMOTE_POSIX_PATH}"`;

  switch (engineKey) {
    case 'claude': {
      const resPart = sid ? ` --resume ${shellSingleQuote(sid)}` : '';
      return {
        cmd: `${prefix} exec claude -p --output-format stream-json --verbose --permission-mode bypassPermissions${resPart}`,
        stdin: promptText,
      };
    }
    case 'codex': {
      const resPart = sid ? ` resume ${shellSingleQuote(sid)}` : '';
      return {
        cmd: `${prefix} exec codex exec --json --dangerously-bypass-approvals-and-sandbox${resPart} -`,
        stdin: promptText,
      };
    }
    case 'pi': {
      const resPart = sid ? ` --resume ${shellSingleQuote(sid)}` : '';
      return {
        cmd: `${prefix} exec pi -p${resPart}`,
        stdin: promptText,
      };
    }
    case 'opencode': {
      const resPart = sid ? ` -s ${shellSingleQuote(sid)}` : '';
      return {
        cmd: `${prefix} exec opencode run${resPart} ${shellSingleQuote(promptText)}`,
        stdin: null,
      };
    }
    case 'kilo': {
      return {
        cmd: `${prefix} exec kilo run ${shellSingleQuote(promptText)}`,
        stdin: null,
      };
    }
    case 'cline': {
      return {
        cmd: `${prefix} exec cline ${shellSingleQuote(promptText)}`,
        stdin: null,
      };
    }
    case 'dsh': {
      return {
        cmd: `${prefix} exec dsh ${shellSingleQuote(promptText)}`,
        stdin: null,
      };
    }
    default: {
      return {
        cmd: `${prefix} exec ${shellSingleQuote(engineKey)} ${shellSingleQuote(promptText)}`,
        stdin: null,
      };
    }
  }
}

function buildRemoteChatHtml(initialData) {
  const initialJson = JSON.stringify(initialData).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    width: 100%;
    overflow: hidden;
    background: var(--vscode-editor-background, #1f1f1f);
    color: var(--vscode-foreground, #cccccc);
    font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    font-size: 13px;
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }
  .chat-root {
    display: flex;
    flex-direction: column;
    height: 100vh;
    width: 100vw;
    overflow: hidden;
  }
  .top-header {
    position: relative;
    flex-shrink: 0;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
    background: var(--vscode-sideBar-background, #181818);
    padding: 10px 16px;
  }
  .header-inner {
    max-width: 920px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .title-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 600;
    background: var(--vscode-badge-background, #313131);
    color: var(--vscode-badge-foreground, #e4e4e4);
    white-space: nowrap;
  }
  .badge.ssh {
    background: rgba(0, 120, 212, 0.18);
    color: #4daafc;
    border: 1px solid rgba(77, 170, 252, 0.35);
  }
  body.vscode-light .badge.ssh {
    background: rgba(0, 120, 212, 0.12);
    color: #005fb8;
    border-color: rgba(0, 95, 184, 0.3);
  }
  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 10px;
    font-size: 11px;
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
    color: var(--vscode-descriptionForeground, #9d9d9d);
    white-space: nowrap;
  }
  .status-pill.live {
    color: #73c991;
    border-color: #73c991;
  }
  .status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .status-pill.live .status-dot {
    animation: pulse 1.2s ease-in-out infinite;
  }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
  .session-title {
    font-weight: 600;
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  button.vsc-btn {
    cursor: pointer;
    appearance: none;
    border-radius: 4px;
    padding: 3px 10px;
    font-size: 12px;
    font-family: inherit;
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.28));
    background: var(--vscode-button-secondaryBackground, #2d2d2d);
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
  }
  button.vsc-btn:hover {
    background: var(--vscode-button-secondaryHoverBackground, #3a3a3a);
  }
  .meta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11px;
    color: var(--vscode-descriptionForeground, #9d9d9d);
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, monospace);
  }
  .meta-path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .progress-track {
    position: absolute;
    left: 0; right: 0; bottom: 0;
    height: 2px;
    overflow: hidden;
    opacity: 0;
    transition: opacity 140ms ease;
  }
  .progress-track.active { opacity: 1; }
  .progress-bar {
    position: absolute;
    top: 0; bottom: 0;
    width: 30%;
    background: var(--vscode-progressBar-background, #0078d4);
    animation: slide 1.4s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }
  @keyframes slide { 0% { left: -32%; } 100% { left: 102%; } }
  .stream-wrap {
    flex: 1;
    min-height: 0;
    position: relative;
    display: flex;
    flex-direction: column;
  }
  .stream {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 16px 20px 24px;
  }
  .stream-inner {
    max-width: 920px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .msg {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .msg.user {
    align-items: flex-end;
  }
  .msg-bubble {
    max-width: 100%;
    padding: 10px 14px;
    border-radius: 8px;
    word-break: break-word;
  }
  .msg.user .msg-bubble {
    max-width: 82%;
    background: var(--vscode-input-background, #2b2b2b);
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.28));
    white-space: pre-wrap;
  }
  .msg.assistant .msg-bubble {
    width: 100%;
    background: transparent;
    padding: 4px 2px;
  }
  .msg-role {
    font-size: 11px;
    font-weight: 600;
    color: var(--vscode-descriptionForeground, #9d9d9d);
    padding: 0 2px;
  }
  .md-body p { margin: 0 0 8px; }
  .md-body p:last-child { margin-bottom: 0; }
  .md-body h1, .md-body h2, .md-body h3 { margin: 12px 0 6px; font-weight: 600; }
  .md-body h1 { font-size: 16px; }
  .md-body h2 { font-size: 14.5px; }
  .md-body h3 { font-size: 13.5px; }
  .md-body ul, .md-body ol { margin: 4px 0 8px; padding-left: 20px; }
  .md-body code {
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, monospace);
    font-size: 12px;
    padding: 1px 5px;
    border-radius: 3px;
    background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.16));
  }
  .md-body pre {
    margin: 8px 0;
    padding: 10px 12px;
    border-radius: 6px;
    overflow-x: auto;
    background: var(--vscode-textCodeBlock-background, #141414);
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
  }
  .md-body pre code {
    background: transparent;
    padding: 0;
  }
  details.thinking-box, details.tool-box {
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.24));
    border-radius: 6px;
    background: var(--vscode-sideBar-background, rgba(128,128,128,0.06));
    margin: 4px 0;
    overflow: hidden;
  }
  details.thinking-box summary, details.tool-box summary {
    cursor: pointer;
    padding: 6px 10px;
    font-size: 12px;
    color: var(--vscode-descriptionForeground, #9d9d9d);
    user-select: none;
    list-style: none;
  }
  details.tool-box summary strong {
    color: var(--vscode-foreground, #cccccc);
    margin-right: 6px;
  }
  .thinking-content {
    padding: 8px 12px;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
    font-size: 12px;
    color: var(--vscode-descriptionForeground, #a0a0a0);
    white-space: pre-wrap;
  }
  .diff-pre {
    margin: 0;
    padding: 6px 0;
    overflow-x: auto;
    font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, monospace);
    font-size: 11.5px;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
  }
  .diff-add { background: rgba(46, 160, 67, 0.18); padding: 0 10px; white-space: pre; }
  .diff-del { background: rgba(248, 81, 73, 0.18); padding: 0 10px; white-space: pre; }
  .empty-state {
    padding: 36px 20px;
    text-align: center;
    color: var(--vscode-descriptionForeground, #9d9d9d);
    border: 1px dashed var(--vscode-panel-border, rgba(128,128,128,0.28));
    border-radius: 8px;
  }
  .error-banner {
    padding: 8px 12px;
    border-radius: 6px;
    background: rgba(248, 81, 73, 0.14);
    border: 1px solid rgba(248, 81, 73, 0.4);
    color: #f87171;
    font-size: 12px;
  }
  .composer-wrap {
    flex-shrink: 0;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
    background: var(--vscode-sideBar-background, #181818);
    padding: 10px 16px 12px;
  }
  .composer-inner {
    max-width: 920px;
    margin: 0 auto;
    display: flex;
    align-items: flex-end;
    gap: 8px;
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.32));
    border-radius: 8px;
    background: var(--vscode-input-background, #262626);
    padding: 8px 10px;
  }
  .composer-inner:focus-within {
    border-color: var(--vscode-focusBorder, #0078d4);
  }
  textarea#composer {
    flex: 1;
    min-height: 22px;
    max-height: 180px;
    resize: none;
    border: none;
    outline: none;
    background: transparent;
    color: var(--vscode-input-foreground, var(--vscode-foreground));
    font-family: inherit;
    font-size: 13px;
    line-height: 1.45;
  }
  button#btn-send {
    cursor: pointer;
    border: none;
    border-radius: 6px;
    padding: 6px 14px;
    font-size: 12px;
    font-weight: 600;
    background: var(--vscode-button-background, #0078d4);
    color: var(--vscode-button-foreground, #ffffff);
    white-space: nowrap;
  }
  button#btn-send:hover { background: var(--vscode-button-hoverBackground, #026ec1); }
  button#btn-send.stop { background: #dc2626; }
  button#btn-send.stop:hover { background: #b91c1c; }
  .composer-hint {
    max-width: 920px;
    margin: 5px auto 0;
    font-size: 11px;
    color: var(--vscode-descriptionForeground, #8a8a8a);
    display: flex;
    justify-content: space-between;
  }
</style>
</head>
<body>
  <div class="chat-root">
    <div class="top-header">
      <div class="header-inner">
        <div class="title-row">
          <div class="title-left">
            <span class="badge" id="engine-badge"></span>
            <span class="badge ssh" id="host-badge"></span>
            <span class="status-pill" id="status-pill"><span class="status-dot"></span><span id="status-label">Loading...</span></span>
            <span class="badge" id="model-badge" hidden></span>
            <span class="session-title" id="session-title"></span>
          </div>
          <div class="toolbar">
            <button type="button" class="vsc-btn" id="btn-refresh">Refresh</button>
          </div>
        </div>
        <div class="meta-row">
          <span class="meta-path" id="meta-path"></span>
          <span id="turn-counter"></span>
        </div>
      </div>
      <div class="progress-track active" id="progress-track"><div class="progress-bar"></div></div>
    </div>

    <div class="stream-wrap">
      <div class="stream" id="msg-stream">
        <div class="stream-inner" id="stream-inner">
          <div class="empty-state">Loading cloud session history over SSH...</div>
        </div>
      </div>
    </div>

    <div class="composer-wrap">
      <div class="composer-inner">
        <textarea id="composer" rows="1" placeholder="Send a message..."></textarea>
        <button type="button" id="btn-send">Send</button>
      </div>
      <div class="composer-hint">
        <span>Enter to send · Shift+Enter for newline</span>
        <span id="sid-hint"></span>
      </div>
    </div>
  </div>

<script>
(function(init) {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage: () => {} };
  const state = {
    messages: [],
    streaming: false,
    loading: true,
    error: null,
    model: '',
    extSessionId: init.extSessionId || '',
  };

  const elEngine = document.getElementById('engine-badge');
  const elHost = document.getElementById('host-badge');
  const elStatusPill = document.getElementById('status-pill');
  const elStatusLabel = document.getElementById('status-label');
  const elModel = document.getElementById('model-badge');
  const elTitle = document.getElementById('session-title');
  const elPath = document.getElementById('meta-path');
  const elCount = document.getElementById('turn-counter');
  const elProgress = document.getElementById('progress-track');
  const elStream = document.getElementById('msg-stream');
  const elInner = document.getElementById('stream-inner');
  const elComposer = document.getElementById('composer');
  const elSend = document.getElementById('btn-send');
  const elSidHint = document.getElementById('sid-hint');

  elEngine.textContent = init.engineLabel;
  elHost.textContent = 'SSH: ' + init.hostAlias;
  elTitle.textContent = init.sessionTitle || init.engineLabel;
  elPath.textContent = init.cwd || '';
  elComposer.placeholder = 'Message ' + init.engineLabel + ' on ' + init.hostAlias + '...';
  if (state.extSessionId) elSidHint.textContent = state.extSessionId.slice(0, 12);

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderMarkdown(raw) {
    const src = String(raw || '');
    const blocks = [];
    const withPlaceholders = src.replace(/\`\`\`([a-zA-Z0-9_-]*)\n([\s\S]*?)\`\`\`/g, (_, lang, code) => {
      const idx = blocks.length;
      blocks.push('<pre><code>' + esc(code) + '</code></pre>');
      return '@@CODEBLOCK_' + idx + '@@';
    });
    const lines = withPlaceholders.split('\n');
    const html = [];
    let inList = false;
    for (const line of lines) {
      if (line.startsWith('@@CODEBLOCK_')) {
        if (inList) { html.push('</ul>'); inList = false; }
        const idx = Number(line.replace(/[^0-9]/g, ''));
        html.push(blocks[idx] || '');
        continue;
      }
      const mH = line.match(/^(#{1,3})\s+(.*)$/);
      if (mH) {
        if (inList) { html.push('</ul>'); inList = false; }
        const lvl = mH[1].length;
        html.push('<h' + lvl + '>' + inlineMd(mH[2]) + '</h' + lvl + '>');
        continue;
      }
      const mLi = line.match(/^\s*[-*]\s+(.*)$/);
      if (mLi) {
        if (!inList) { html.push('<ul>'); inList = true; }
        html.push('<li>' + inlineMd(mLi[1]) + '</li>');
        continue;
      }
      if (inList && !line.trim()) {
        html.push('</ul>');
        inList = false;
        continue;
      }
      if (line.trim()) {
        html.push('<p>' + inlineMd(line) + '</p>');
      }
    }
    if (inList) html.push('</ul>');
    return html.join('');
  }

  function inlineMd(text) {
    return esc(text)
      .replace(/\`([^\`]+)\`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>');
  }

  function renderStatus() {
    const busy = state.loading || state.streaming;
    elProgress.classList.toggle('active', busy);
    elStatusPill.classList.toggle('live', busy);
    elStatusLabel.textContent = state.streaming ? 'Streaming...' : (state.loading ? 'Loading...' : 'Connected');
    elSend.textContent = state.streaming ? 'Stop' : 'Send';
    elSend.classList.toggle('stop', state.streaming);
    if (state.model) {
      elModel.textContent = state.model;
      elModel.hidden = false;
    }
    if (state.extSessionId) {
      elSidHint.textContent = state.extSessionId.slice(0, 12);
    }
    elCount.textContent = state.messages.length ? (state.messages.length + ' messages') : '';
  }

  function renderMessages(scrollBottom) {
    renderStatus();
    if (state.loading && state.messages.length === 0) {
      elInner.innerHTML = '<div class="empty-state">Loading cloud session history from ' + esc(init.hostAlias) + '...</div>';
      return;
    }
    if (state.messages.length === 0) {
      elInner.innerHTML = (state.error ? '<div class="error-banner">' + esc(state.error) + '</div>' : '') +
        '<div class="empty-state">Ready on <strong>' + esc(init.hostAlias) + '</strong>. Type a message below to start or continue this session.</div>';
      return;
    }
    const parts = [];
    if (state.error) {
      parts.push('<div class="error-banner">' + esc(state.error) + '</div>');
    }
    for (const m of state.messages) {
      if (m.role === 'user') {
        parts.push('<div class="msg user"><div class="msg-bubble">' + esc(m.text) + '</div></div>');
      } else {
        let inner = '';
        for (const th of (m.thinking || [])) {
          inner += '<details class="thinking-box"><summary>Thinking</summary><div class="thinking-content">' + esc(th) + '</div></details>';
        }
        for (const t of (m.tools || [])) {
          let body = '';
          if (t.diff && t.diff.text) {
            const dlines = t.diff.text.split('\n').map((dl) => {
              const cls = dl.startsWith('+') ? 'diff-add' : (dl.startsWith('-') ? 'diff-del' : '');
              return '<div class="' + cls + '">' + esc(dl) + '</div>';
            }).join('');
            body = '<pre class="diff-pre">' + dlines + '</pre>';
          }
          inner += '<details class="tool-box"><summary><strong>' + esc(t.name) + '</strong><span>' + esc(t.summary || '') + '</span></summary>' + body + '</details>';
        }
        if (m.text) {
          inner += '<div class="md-body">' + renderMarkdown(m.text) + '</div>';
        }
        parts.push('<div class="msg assistant"><div class="msg-role">' + esc(init.engineLabel) + '</div><div class="msg-bubble">' + inner + '</div></div>');
      }
    }
    elInner.innerHTML = parts.join('');
    if (scrollBottom) {
      elStream.scrollTop = elStream.scrollHeight;
    }
  }

  function autoResize() {
    elComposer.style.height = 'auto';
    elComposer.style.height = Math.min(elComposer.scrollHeight, 180) + 'px';
  }

  function submitPrompt() {
    if (state.streaming) {
      vscode.postMessage({ type: 'aexus.stopTurn' });
      return;
    }
    const text = elComposer.value.trim();
    if (!text) return;
    elComposer.value = '';
    autoResize();
    state.error = null;
    state.streaming = true;
    state.messages.push({ role: 'user', text, thinking: [], tools: [] });
    state.messages.push({ role: 'assistant', text: '', thinking: [], tools: [] });
    renderMessages(true);
    vscode.postMessage({ type: 'aexus.sendPrompt', prompt: text });
  }

  elComposer.addEventListener('input', autoResize);
  elComposer.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      submitPrompt();
    }
  });
  elSend.addEventListener('click', submitPrompt);
  document.getElementById('btn-refresh').addEventListener('click', () => {
    state.loading = true;
    renderStatus();
    vscode.postMessage({ type: 'aexus.refreshHistory' });
  });

  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'aexus.historyLoaded') {
      state.loading = false;
      state.messages = Array.isArray(msg.messages) ? msg.messages : [];
      if (msg.model) state.model = msg.model;
      state.error = msg.error || null;
      renderMessages(true);
    } else if (msg.type === 'aexus.streamUpdate') {
      if (msg.model) state.model = msg.model;
      if (msg.sessionId) state.extSessionId = msg.sessionId;
      let last = state.messages[state.messages.length - 1];
      if (!last || last.role !== 'assistant') {
        last = { role: 'assistant', text: '', thinking: [], tools: [] };
        state.messages.push(last);
      }
      if (typeof msg.appendText === 'string' && msg.appendText) {
        last.text = last.text ? (last.text + msg.appendText) : msg.appendText;
      }
      if (typeof msg.setText === 'string') {
        last.text = msg.setText;
      }
      if (msg.thinking) {
        last.thinking.push(msg.thinking);
      }
      if (msg.tool) {
        last.tools.push(msg.tool);
      }
      renderMessages(true);
    } else if (msg.type === 'aexus.turnDone') {
      state.streaming = false;
      if (msg.sessionId) state.extSessionId = msg.sessionId;
      if (msg.error) state.error = msg.error;
      renderMessages(true);
    } else if (msg.type === 'aexus.insertText' && typeof msg.text === 'string') {
      const cur = elComposer.value;
      elComposer.value = cur ? (cur + '\n' + msg.text) : msg.text;
      autoResize();
      elComposer.focus();
    }
  });

  renderMessages(false);
})(${initialJson});
</script>
</body>
</html>`;
}

function openRemoteCloudPanel({
  hostState,
  windowMod,
  sessionId,
  hostTabId,
  engineKey,
  engineLabel,
  cwd,
  extSessionId,
  sessionTitle,
  remoteHost,
}) {
  const prevExtId = hostState.currentExtensionId;
  const prevTabId = hostState.pendingTabId;
  const prevTabOwnerExtId = hostState.pendingTabOwnerExtId;
  hostState.currentExtensionId = 'aexus.remote-cloud';
  hostState.pendingTabId = hostTabId || null;
  hostState.pendingTabOwnerExtId = 'aexus.remote-cloud';
  let panel;
  try {
    panel = windowMod.window.createWebviewPanel(
      `aexus.remote.${engineKey}`,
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

  let currentExtId = extSessionId || '';
  let activeTurnChild = null;
  let disposed = false;

  const post = (payload) => {
    if (disposed) return;
    try {
      void Promise.resolve(panel.webview.postMessage(payload)).catch(() => {});
    } catch (_) {}
  };

  const loadHistoryAsync = async () => {
    const res = await fetchRemoteHistory(remoteHost, engineKey, currentExtId);
    post({
      type: 'aexus.historyLoaded',
      messages: res.messages,
      model: res.model,
      error: res.error,
    });
  };

  const stopActiveTurn = () => {
    if (activeTurnChild) {
      try { activeTurnChild.kill('SIGTERM'); } catch (_) {}
      activeTurnChild = null;
    }
  };

  const runRemoteTurn = (promptText) => {
    stopActiveTurn();
    const isWin = String(remoteHost.os || '').toLowerCase() === 'windows';
    const spec = buildRemoteTurnCommand(engineKey, cwd, currentExtId, promptText, isWin);
    const sshArgs = [...buildSshBaseArgs(remoteHost), spec.cmd];
    const child = spawn('ssh', sshArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    activeTurnChild = child;

    if (spec.stdin !== null && spec.stdin !== undefined) {
      child.stdin.write(spec.stdin);
    }
    child.stdin.end();

    let stdoutBuf = '';
    let stderrBuf = '';
    let streamedAnyText = false;

    const handleClaudeLine = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch (_) { return; }
      if (!ev || typeof ev !== 'object') return;
      if (typeof ev.session_id === 'string' && ev.session_id.trim() && ev.session_id.trim() !== currentExtId) {
        currentExtId = ev.session_id.trim();
        if (wvId && windowMod.webviews.has(wvId)) {
          hostState.rpc.notify('webview.nativeSession', { webviewId: wvId, nativeId: currentExtId });
        }
      }
      if (ev.type === 'system' && ev.model) {
        post({ type: 'aexus.streamUpdate', model: String(ev.model), sessionId: currentExtId });
      } else if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta') {
        const delta = ev.event.delta;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          streamedAnyText = true;
          post({ type: 'aexus.streamUpdate', appendText: delta.text, sessionId: currentExtId });
        }
      } else if (ev.type === 'assistant' && ev.message) {
        const content = Array.isArray(ev.message.content) ? ev.message.content : [];
        const model = typeof ev.message.model === 'string' ? ev.message.model : '';
        const textParts = [];
        for (const blk of content) {
          if (!blk || typeof blk !== 'object') continue;
          if (blk.type === 'text' && typeof blk.text === 'string') {
            textParts.push(blk.text);
          } else if (blk.type === 'thinking' && typeof blk.thinking === 'string' && blk.thinking.trim()) {
            post({ type: 'aexus.streamUpdate', thinking: blk.thinking.trim(), model, sessionId: currentExtId });
          } else if (blk.type === 'tool_use') {
            post({
              type: 'aexus.streamUpdate',
              tool: {
                name: String(blk.name || 'Tool'),
                summary: summarizeToolInput(blk.input),
                diff: extractToolDiff(blk.name, blk.input),
              },
              model,
              sessionId: currentExtId,
            });
          }
        }
        if (textParts.length > 0 && !streamedAnyText) {
          post({ type: 'aexus.streamUpdate', appendText: textParts.join('\n\n'), model, sessionId: currentExtId });
        }
      } else if (ev.type === 'result' && typeof ev.result === 'string' && ev.result.trim() && !streamedAnyText) {
        post({ type: 'aexus.streamUpdate', appendText: ev.result.trim(), sessionId: currentExtId });
      }
    };

    const handleCodexLine = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch (_) { return; }
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
        currentExtId = ev.thread_id;
        if (wvId && windowMod.webviews.has(wvId)) {
          hostState.rpc.notify('webview.nativeSession', { webviewId: wvId, nativeId: currentExtId });
        }
      } else if (ev.type === 'item.completed' && ev.item) {
        if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') {
          post({ type: 'aexus.streamUpdate', appendText: ev.item.text + '\n', sessionId: currentExtId });
        } else if (ev.item.type === 'reasoning' && typeof ev.item.text === 'string') {
          post({ type: 'aexus.streamUpdate', thinking: ev.item.text, sessionId: currentExtId });
        } else if (ev.item.type === 'command_execution') {
          post({
            type: 'aexus.streamUpdate',
            tool: { name: 'Shell', summary: String(ev.item.command || '') },
            sessionId: currentExtId,
          });
        }
      }
    };

    child.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      if (engineKey === 'claude' || engineKey === 'codex') {
        stdoutBuf += str;
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          if (engineKey === 'claude') handleClaudeLine(line);
          else handleCodexLine(line);
        }
      } else {
        post({ type: 'aexus.streamUpdate', appendText: str, sessionId: currentExtId });
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (activeTurnChild === child) activeTurnChild = null;
      post({ type: 'aexus.turnDone', error: String(err.message || err), sessionId: currentExtId });
    });

    child.on('close', (code) => {
      if (activeTurnChild === child) activeTurnChild = null;
      if (stdoutBuf.trim()) {
        if (engineKey === 'claude') handleClaudeLine(stdoutBuf.trim());
        else if (engineKey === 'codex') handleCodexLine(stdoutBuf.trim());
      }
      const errMsg = code && code !== 0 ? (stderrBuf.trim() || `Remote command exited with code ${code}`) : null;
      post({ type: 'aexus.turnDone', error: errMsg, sessionId: currentExtId });
    });
  };

  panel.webview.onDidReceiveMessage((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'aexus.refreshHistory') {
      void loadHistoryAsync();
    } else if (msg.type === 'aexus.sendPrompt' && typeof msg.prompt === 'string' && msg.prompt.trim()) {
      runRemoteTurn(msg.prompt.trim());
    } else if (msg.type === 'aexus.stopTurn') {
      stopActiveTurn();
      post({ type: 'aexus.turnDone', error: null, sessionId: currentExtId });
    }
  });

  if (typeof panel.onDidDispose === 'function') {
    panel.onDidDispose(() => {
      disposed = true;
      stopActiveTurn();
    });
  }

  panel.webview.html = buildRemoteChatHtml({
    engineKey,
    engineLabel,
    hostAlias: remoteHost.alias || remoteHost.hostname || remoteHost.hostId || 'remote',
    sessionTitle,
    cwd,
    extSessionId: currentExtId,
  });

  if (sessionId && wvId) {
    hostState.sessionToWebview.set(sessionId, wvId);
  }
  if (currentExtId && wvId) {
    setImmediate(() => {
      if (windowMod.webviews.has(wvId)) {
        hostState.rpc.notify('webview.nativeSession', { webviewId: wvId, nativeId: currentExtId });
      }
    });
  }

  // Kick off async SSH transcript load immediately after HTML is ready
  setTimeout(() => {
    if (!disposed) void loadHistoryAsync();
  }, 40);

  const htmlUrl = wvId ? (windowMod.webviews.get(wvId)?.htmlUrl || hostState.assetServer.getWebviewHtmlUrl(wvId)) : null;
  return {
    ok: true,
    webviewId: wvId,
    extensionId: 'aexus.remote-cloud',
    htmlUrl,
    title: sessionTitle,
    resumed: Boolean(currentExtId),
  };
}

module.exports = {
  openRemoteCloudPanel,
  fetchRemoteHistory,
  parseClaudeJsonlTranscript,
};
