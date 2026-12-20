"""Run one Coding Agent CLI over the existing SSH policy, with raw stdio and no PTY."""
import sys
# Runtime imports must not change a signed application bundle.
sys.dont_write_bytecode = True
import base64
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import zlib

# Embedded Python / isolated mode does not add the script directory to sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import transport


def command(config, engine, args):
    if engine not in ("codex", "claude"):
        raise ValueError("Unknown remote Coding Agent")
    if not isinstance(args, list) or any(not isinstance(arg, str) or "\0" in arg for arg in args):
        raise ValueError("Invalid remote CLI arguments")
    directory = config["directory"]
    cli_bin = config.get("cli_bin")
    if config["os"] == "windows":
        quote = lambda value: "'" + value.replace("'", "''") + "'"
        script = (
            ("$env:PATH=" + quote(cli_bin) + "+';'+$env:PATH;" if cli_bin else "")
            + "$ErrorActionPreference='Stop';"
            + "[Console]::OutputEncoding=[Text.UTF8Encoding]::new();"
            + "$OutputEncoding=[Console]::OutputEncoding;"
            + '<# $HOME\\.local\\bin;$env:APPDATA\\npm #>$env:PATH=$env:PATH+";"+$HOME+"\\.local\\bin;"+$env:APPDATA+"\\npm";'
            + f"Set-Location -LiteralPath {quote(directory)};"
            + f"& {engine} {' '.join(quote(arg) for arg in args)}; exit $LASTEXITCODE"
        )
        encoded = base64.b64encode(script.encode("utf-16le")).decode()
        return "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encoded
    setup = (
        'export PATH="$PATH:$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:'
        '$HOME/.local/node-current/bin:/opt/homebrew/bin:/usr/local/bin";'
        'if [ -f "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh" >/dev/null 1>&2;'
        ' nvm use --silent default >/dev/null 1>&2 || true; fi;'
    )
    if cli_bin:
        setup += "export PATH=" + shlex.quote(cli_bin) + ':"$PATH";'
    script = setup + f"cd {shlex.quote(directory)} || exit 98; exec {shlex.join([engine, *args])}"
    return shlex.join(["bash", "-c", script])


DELETE_CLAUDE_SESSION = """
import json,os,pathlib,re,shutil,sys
session=sys.argv[1]
if not re.fullmatch(r'[0-9a-fA-F-]{36}',session): raise ValueError('Invalid session ID')
root=pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR') or pathlib.Path.home()/'.claude')
count=0
projects=root/'projects'
if projects.is_dir():
 for project in projects.iterdir():
  if not project.is_dir() or project.is_symlink(): continue
  file=project/(session+'.jsonl')
  if file.exists() or file.is_symlink(): file.unlink();count+=1
  children=project/session
  if children.is_dir() and not children.is_symlink(): shutil.rmtree(children);count+=1
  index=project/'sessions-index.json'
  if index.is_file() and not index.is_symlink():
   value=json.loads(index.read_text(encoding='utf-8'))
   entries=value.get('entries')
   if isinstance(entries,list):
    kept=[entry for entry in entries if entry.get('sessionId')!=session]
    if len(kept)!=len(entries):
     value['entries']=kept;temp=index.with_name(index.name+'.aexus-bot-tmp')
     temp.write_text(json.dumps(value,indent=2)+'\\n');os.replace(temp,index);count+=1
history=root/'history.jsonl'
if history.is_file() and not history.is_symlink():
 lines=history.read_text(encoding='utf-8').splitlines(keepends=True)
 def keep(line):
  try:return json.loads(line).get('sessionId')!=session
  except ValueError:return True
 remaining=[line for line in lines if keep(line)]
 if len(remaining)!=len(lines):
  temp=history.with_name(history.name+'.aexus-bot-tmp')
  temp.write_text(''.join(remaining),encoding='utf-8');os.replace(temp,history);count+=1
print(json.dumps({'deleted':count}))
"""

READ_CLAUDE_SESSION = """
import json,os,pathlib,re,sys
session=sys.argv[1]
if not re.fullmatch(r'[0-9a-fA-F-]{36}',session): raise ValueError('Invalid session ID')
root=pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR') or pathlib.Path.home()/'.claude')/'projects'
files=list(root.glob('*/'+session+'.jsonl')) if root.is_dir() else []
if len(files)!=1 or files[0].is_symlink(): raise FileNotFoundError('Claude session not found or ambiguous')
file=files[0]
if file.stat().st_size>4000000: raise ValueError('Claude session exceeds 4 MB history limit')
cwd=None;items=[]
for line in file.read_text(encoding='utf-8').splitlines():
 try: event=json.loads(line)
 except ValueError: continue
 cwd=cwd or event.get('cwd')
 role=event.get('type')
 if role not in ('user','assistant'): continue
 content=(event.get('message') or {}).get('content')
 text=content if isinstance(content,str) else '\\n'.join(part.get('text','') for part in content or [] if isinstance(part,dict) and part.get('type')=='text')
 if text:items.append({'role':role,'text':text})
print(json.dumps({'sessionId':session,'cwd':cwd,'items':items}))
"""

LIST_CLAUDE_SESSIONS = """
import json,os,pathlib,re
root=pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR') or pathlib.Path.home()/'.claude')/'projects'
sessions=[]
for file in root.glob('*/*.jsonl') if root.is_dir() else []:
 if not re.fullmatch(r'[0-9a-fA-F-]{36}',file.stem) or file.is_symlink():continue
 cwd=None;preview=''
 try:
  with file.open(encoding='utf-8') as source:
   for line in source:
    event=json.loads(line);cwd=cwd or event.get('cwd')
    if event.get('type')=='user':
     content=(event.get('message') or {}).get('content')
     if isinstance(content,str):preview=content[:120]
     elif isinstance(content,list):preview=' '.join(part.get('text','') for part in content if isinstance(part,dict) and part.get('type')=='text')[:120]
     break
 except (ValueError,OSError):continue
 sessions.append({'id':file.stem,'cwd':cwd,'preview':preview,'updatedAt':file.stat().st_mtime})
sessions.sort(key=lambda item:item['updatedAt'],reverse=True)
print(json.dumps({'sessions':sessions[:100]}))
"""


def session_command(config, session, operation):
    if operation != "list" and not re.fullmatch(r"[0-9a-fA-F-]{36}", session):
        raise ValueError("Invalid session ID")
    source = base64.b64encode((DELETE_CLAUDE_SESSION if operation == "delete" else READ_CLAUDE_SESSION if operation == "read" else LIST_CLAUDE_SESSIONS).encode()).decode()
    code = f"import base64;exec(base64.b64decode({source!r}))"
    args = [code] + ([] if operation == "list" else [session])
    python_bin = config.get("python") or ("python" if config["os"] == "windows" else "python3")
    if config["os"] == "windows":
        quote = lambda value: "'" + value.replace("'", "''") + "'"
        script = f"& {quote(python_bin)} -c " + " ".join(quote(value) for value in args) + "; exit $LASTEXITCODE"
        return "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " + base64.b64encode(script.encode("utf-16le")).decode()
    return shlex.join([python_bin, "-c", *args])


ACCESS_BOOTSTRAP = r"""
import json,os,pathlib,sys,uuid
request=json.load(sys.stdin)
root=pathlib.Path(request['target']['directory']).resolve()
def _write_atomic(file,text,mode):
 if file.is_symlink():raise ValueError('Documentation symlinks cannot be replaced')
 file.parent.mkdir(parents=True,exist_ok=True)
 file.parent.resolve().relative_to(root)
 file.resolve().relative_to(root)
 if file.is_symlink():raise ValueError('Documentation symlinks cannot be replaced')
 tmp=file.parent/('.'+file.name+'.'+uuid.uuid4().hex+'.aexus-tmp')
 fd=os.open(str(tmp),os.O_WRONLY|os.O_CREAT|os.O_EXCL,mode)
 try:
  data=text.encode('utf-8')
  view=memoryview(data)
  while view:
   written=os.write(fd,view)
   view=view[written:]
  os.fsync(fd)
 except BaseException:
  try: os.close(fd)
  except OSError: pass
  try: tmp.unlink()
  except OSError: pass
  raise
 os.close(fd)
 if os.name!='nt': os.chmod(str(tmp),mode)
 os.replace(str(tmp),str(file))
for item in request['files']:
 _write_atomic(pathlib.Path(item['path']),item['content'],int(item.get('mode',0o600)))
# Only remove previously generated root-level sections; handbooks now live in the hidden employee folder.
for name in ('AGENTS.md','CLAUDE.md'):
 file=root/name;file.resolve().relative_to(root)
 if not file.exists():continue
 if file.is_symlink():raise ValueError('Documentation symlinks cannot be replaced')
 existing_mode=file.lstat().st_mode&0o777 or 0o600
 content=file.read_text(encoding='utf-8')
 begin='<!-- agents-control:'+request['employeeId']+' -->';end='<!-- /agents-control:'+request['employeeId']+' -->'
 a,b=content.find(begin),content.find(end)
 if a>=0 and b>=a:
  content=content[:a]+content[b+len(end):]
  if content.strip():_write_atomic(file,content,existing_mode)
  else:file.unlink()
print(json.dumps({'ready':True}))
"""

UUIDV4_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$")
ENCODED_CWD_RE = re.compile(r"^[A-Za-z0-9_-]{1,255}$")
CODEX_REL_PATH_RE = re.compile(
    r"^\d{4}/\d{2}/\d{2}/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})\.jsonl$"
)
MAX_SEED_BYTES = 4_000_000


def validate_seed_payload(operation, payload):
    if not isinstance(payload, dict):
        raise ValueError("Invalid seed payload")
    if operation in ("seed-claude", "delete-seeded-claude"):
        session_id = payload.get("sessionId")
        encoded_cwd = payload.get("encodedCwd")
        if not isinstance(session_id, str) or not UUIDV4_RE.fullmatch(session_id):
            raise ValueError("Invalid Claude seed session ID")
        if not isinstance(encoded_cwd, str) or not ENCODED_CWD_RE.fullmatch(encoded_cwd):
            raise ValueError("Invalid Claude encoded project directory")
        if operation == "seed-claude":
            content = payload.get("content")
            if not isinstance(content, str) or not content.strip():
                raise ValueError("Empty Claude seed content")
            if len(content.encode("utf-8")) > MAX_SEED_BYTES:
                raise ValueError("Claude seed content exceeds 4 MB limit")
    elif operation in ("seed-codex", "delete-seeded-codex"):
        rel_path = payload.get("relativeSessionPath")
        if not isinstance(rel_path, str):
            raise ValueError("Invalid Codex relative session path")
        match = CODEX_REL_PATH_RE.fullmatch(rel_path)
        if not match:
            raise ValueError("Invalid Codex relative session path format")
        if operation == "seed-codex":
            session_id = payload.get("sessionId")
            if not isinstance(session_id, str) or not UUIDV4_RE.fullmatch(session_id):
                raise ValueError("Invalid Codex seed session ID")
            if match.group(1).lower() != session_id.lower():
                raise ValueError("Codex relative session path does not match session ID")
            content = payload.get("content")
            if not isinstance(content, str) or not content.strip():
                raise ValueError("Empty Codex seed content")
            if len(content.encode("utf-8")) > MAX_SEED_BYTES:
                raise ValueError("Codex seed content exceeds 4 MB limit")
    else:
        raise ValueError("Unknown seed operation")


SEED_CLAUDE_SESSION = r"""
import json,os,pathlib,re,sys,uuid
request=json.load(sys.stdin)
session=request['sessionId']
encoded=request['encodedCwd']
content=request['content']
if not re.fullmatch(r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}',session):
 raise ValueError('Invalid Claude seed session ID')
if not re.fullmatch(r'[A-Za-z0-9_-]{1,255}',encoded):
 raise ValueError('Invalid Claude encoded project directory')
if not isinstance(content,str) or len(content.encode('utf-8'))>4000000:
 raise ValueError('Invalid Claude seed content')
root=pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR') or pathlib.Path.home()/'.claude')
projects=root/'projects'
projects.mkdir(parents=True,exist_ok=True)
projects_real=projects.resolve()
proj_dir=projects/encoded
if proj_dir.is_symlink(): raise ValueError('Refusing symlink project directory')
proj_dir.mkdir(parents=True,exist_ok=True)
proj_real=proj_dir.resolve()
if proj_real.parent!=projects_real: raise ValueError('Project directory escaped projects root')
target=proj_real/(session+'.jsonl')
if target.is_symlink(): raise ValueError('Refusing symlink session file')
tmp=proj_real/('.'+session+'.'+uuid.uuid4().hex+'.aexus-seed-tmp')
fd=os.open(str(tmp),os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
try:
 with os.fdopen(fd,'w',encoding='utf-8',newline='\n') as handle:
  handle.write(content)
except Exception:
 try: tmp.unlink()
 except OSError: pass
 raise
try: os.chmod(str(tmp),0o600)
except OSError: pass
os.replace(str(tmp),str(target))
print(json.dumps({'seeded':True,'sessionId':session,'path':str(target)}))
"""

DELETE_SEEDED_CLAUDE_SESSION = r"""
import json,os,pathlib,re,sys
request=json.load(sys.stdin)
session=request['sessionId']
encoded=request['encodedCwd']
if not re.fullmatch(r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}',session):
 raise ValueError('Invalid Claude seed session ID')
if not re.fullmatch(r'[A-Za-z0-9_-]{1,255}',encoded):
 raise ValueError('Invalid Claude encoded project directory')
root=pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR') or pathlib.Path.home()/'.claude')
projects=root/'projects'
deleted=0
if projects.is_dir():
 projects_real=projects.resolve()
 proj_dir=projects/encoded
 if proj_dir.is_dir() and not proj_dir.is_symlink():
  proj_real=proj_dir.resolve()
  if proj_real.parent==projects_real:
   target=proj_real/(session+'.jsonl')
   if target.exists() and not target.is_symlink():
    target.unlink()
    deleted=1
print(json.dumps({'deleted':deleted}))
"""

SEED_CODEX_SESSION = r"""
import json,os,pathlib,re,sys,uuid
request=json.load(sys.stdin)
session=request['sessionId']
rel=request['relativeSessionPath']
content=request['content']
m=re.fullmatch(r'(\d{4})/(\d{2})/(\d{2})/(rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})\.jsonl)',rel)
if not m or m.group(5).lower()!=session.lower():
 raise ValueError('Invalid Codex relative session path')
if not isinstance(content,str) or len(content.encode('utf-8'))>4000000:
 raise ValueError('Invalid Codex seed content')
root=pathlib.Path(os.environ.get('CODEX_HOME') or pathlib.Path.home()/'.codex')
sessions=root/'sessions'
sessions.mkdir(parents=True,exist_ok=True)
sessions_real=sessions.resolve()
cur=sessions
for part in (m.group(1),m.group(2),m.group(3)):
 cur=cur/part
 if cur.is_symlink(): raise ValueError('Refusing symlink sessions subdirectory')
 cur.mkdir(parents=True,exist_ok=True)
dir_real=cur.resolve()
dir_real.relative_to(sessions_real)
target=dir_real/m.group(4)
if target.is_symlink(): raise ValueError('Refusing symlink rollout file')
tmp=dir_real/('.'+m.group(4)+'.'+uuid.uuid4().hex+'.aexus-seed-tmp')
fd=os.open(str(tmp),os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
try:
 with os.fdopen(fd,'w',encoding='utf-8',newline='\n') as handle:
  handle.write(content)
except Exception:
 try: tmp.unlink()
 except OSError: pass
 raise
try: os.chmod(str(tmp),0o600)
except OSError: pass
os.replace(str(tmp),str(target))
print(json.dumps({'seeded':True,'sessionId':session,'path':str(target)}))
"""

DELETE_SEEDED_CODEX_SESSION = r"""
import json,os,pathlib,re,sys
request=json.load(sys.stdin)
rel=request['relativeSessionPath']
m=re.fullmatch(r'(\d{4})/(\d{2})/(\d{2})/(rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}\.jsonl)',rel)
if not m:
 raise ValueError('Invalid Codex relative session path')
root=pathlib.Path(os.environ.get('CODEX_HOME') or pathlib.Path.home()/'.codex')
sessions=root/'sessions'
deleted=0
if sessions.is_dir():
 sessions_real=sessions.resolve()
 dir_path=sessions/m.group(1)/m.group(2)/m.group(3)
 if dir_path.is_dir() and not dir_path.is_symlink():
  dir_real=dir_path.resolve()
  dir_real.relative_to(sessions_real)
  target=dir_real/m.group(4)
  if target.exists() and not target.is_symlink():
   target.unlink()
   deleted=1
print(json.dumps({'deleted':deleted}))
"""

SEED_SCRIPTS = {
    "seed-claude": SEED_CLAUDE_SESSION,
    "delete-seeded-claude": DELETE_SEEDED_CLAUDE_SESSION,
    "seed-codex": SEED_CODEX_SESSION,
    "delete-seeded-codex": DELETE_SEEDED_CODEX_SESSION,
}


def _reconfigure_utf8():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace" if stream is sys.stderr else "strict")
            except Exception:
                pass


def _exec_ssh(argv, env):
    if sys.platform == "win32":
        import signal
        proc = subprocess.Popen(argv, env=env)
        try:
            signal.signal(signal.SIGTERM, lambda *_: proc.terminate())
        except (OSError, ValueError):
            pass
        try:
            sys.exit(proc.wait())
        except KeyboardInterrupt:
            proc.terminate()
            sys.exit(proc.wait())
    os.execvpe(argv[0], argv, env)


def main():
    if sys.argv[1] in SEED_SCRIPTS:
        _reconfigure_utf8()
        payload = json.load(sys.stdin)
        config = payload["target"]
        validate_seed_payload(sys.argv[1], payload)
        source = base64.b64encode(zlib.compress(SEED_SCRIPTS[sys.argv[1]].encode("utf-8"))).decode() + "\n" + json.dumps(payload)
        result = subprocess.run(transport.server_command(config), input=source, text=True, encoding="utf-8", errors="replace", capture_output=True, timeout=30, env=transport.ssh_env(config))
        if result.returncode:
            sys.stderr.write(result.stderr)
            sys.exit(result.returncode)
        sys.stdout.write(result.stdout)
        sys.exit(0)
    if sys.argv[1] == "access-bootstrap":
        _reconfigure_utf8()
        payload = json.load(sys.stdin)
        config = payload["target"]
        source = base64.b64encode(zlib.compress(ACCESS_BOOTSTRAP.encode())).decode() + "\n" + json.dumps(payload)
        result = subprocess.run(transport.server_command(config), input=source, text=True, encoding="utf-8", errors="replace", capture_output=True, timeout=18, env=transport.ssh_env(config))
        if result.returncode:
            sys.stderr.write(result.stderr)
        sys.exit(result.returncode)
    if sys.argv[1] == "gateway":
        payload = json.loads(base64.urlsafe_b64decode(sys.argv[2] + "=="))
        config = payload["target"]
        args = transport.ssh_args(config)
        argv = args[:-1] + ["-N", "-o", "ExitOnForwardFailure=yes", "-R", "0:127.0.0.1:" + str(payload["port"]), args[-1]]
        _exec_ssh(argv, transport.ssh_env(config))
    operation = sys.argv[1] if sys.argv[1] in ("delete", "read", "list") else "run"
    payload = json.loads(base64.urlsafe_b64decode(sys.argv[2 if operation != "run" else 1] + "=="))
    config = payload["target"]
    remote = session_command(config, payload.get("sessionId"), operation) if operation != "run" else command(config, payload["engine"], payload["args"])
    argv = transport.ssh_args(config) + [remote]
    _exec_ssh(argv, transport.ssh_env(config))


if __name__ == "__main__":
    main()
