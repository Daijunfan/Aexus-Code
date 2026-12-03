//! Embedded Windows PowerShell remote discovery script covering all 8 engines.

/// PowerShell script that scans remote Windows cloud hosts for ALL 8 engines
/// (Claude, Codex, Pi, Cline sessions+tasks, OpenCode, Kilo, DSH, Antigravity)
/// in a single SSH roundtrip and emits identical `__AEXUS_SESS__:<json>` lines.
pub(crate) fn build_windows_discovery_powershell(project_cwd: Option<&str>) -> String {
    let cwd_escaped = project_cwd.unwrap_or("").replace('\'', "''");
    format!(
        r#"$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$env:PYTHONIOENCODING = 'utf-8'
$PREFIX = '__AEXUS_SESS__:'
$rawCwd = '{cwd_escaped}'
$homeDir = $env:USERPROFILE
$localApp = $env:LOCALAPPDATA
$appData = $env:APPDATA

function NormPath([string]$p) {{
  if ([string]::IsNullOrWhiteSpace($p)) {{ return '' }}
  $s = $p.Trim().Replace('\', '/')
  if ($s -match '^/[A-Za-z]:') {{ $s = $s.Substring(1) }}
  if ($s -eq '~') {{ $s = $homeDir.Replace('\', '/') }}
  elseif ($s.StartsWith('~/')) {{ $s = ($homeDir.Replace('\', '/').TrimEnd('/') + '/' + $s.Substring(2)) }}
  return $s.TrimEnd('/').ToLowerInvariant()
}}

$target = NormPath $rawCwd

function MatchesCwd([string]$cand) {{
  if ([string]::IsNullOrEmpty($target)) {{ return $true }}
  $nc = NormPath $cand
  if ([string]::IsNullOrEmpty($nc)) {{ return $false }}
  return ($nc -eq $target) -or $nc.StartsWith($target + '/')
}}

function EmitSess([string]$eng, [string]$sid, [string]$title, [string]$cwd, [long]$cMs, [long]$uMs, [string]$src) {{
  if ([string]::IsNullOrWhiteSpace($sid)) {{ return }}
  $t = if ([string]::IsNullOrWhiteSpace($title)) {{ "$eng Session" }} else {{ (($title -replace '\s+', ' ').Trim()) }}
  if ($t.Length -gt 100) {{ $cut = if ([char]::IsHighSurrogate($t[99])) {{ 99 }} else {{ 100 }}; $t = $t.Substring(0, $cut) }}
  $obj = [ordered]@{{
    engine = $eng
    id = $sid
    title = $t
    cwd = if ([string]::IsNullOrWhiteSpace($cwd)) {{ $rawCwd }} else {{ $cwd }}
    created_at_ms = $cMs
    updated_at_ms = $uMs
    source_path = $src
  }}
  Write-Output ($PREFIX + ($obj | ConvertTo-Json -Compress))
}}

function ToEpochMs([DateTime]$dt) {{
  return [long]([DateTimeOffset]$dt.ToUniversalTime()).ToUnixTimeMilliseconds()
}}

# 1. Claude Code
$claudeBase = if ($env:CLAUDE_CONFIG_DIR) {{ Join-Path $env:CLAUDE_CONFIG_DIR 'projects' }} else {{ Join-Path $homeDir '.claude\projects' }}
if (Test-Path $claudeBase) {{
  $files = Get-ChildItem -Path $claudeBase -Filter '*.jsonl' -Recurse -File | Where-Object {{ -not $_.Name.StartsWith('agent-') }} | Sort-Object LastWriteTimeUtc -Descending
  $em = 0
  foreach ($f in $files) {{
    if ($em -ge 150) {{ break }}
    $sid = $null; $cwd = ''; $title = $null; $isSide = $false
    $lines = Get-Content -LiteralPath $f.FullName -TotalCount 80 -Encoding UTF8
    foreach ($ln in $lines) {{
      if (-not $ln) {{ continue }}
      try {{ $ev = $ln | ConvertFrom-Json }} catch {{ continue }}
      if ($ev.isSidechain -eq $true) {{ $isSide = $true; break }}
      if (-not $sid -and $ev.sessionId) {{ $sid = [string]$ev.sessionId }}
      if (-not $cwd -and $ev.cwd) {{ $cwd = [string]$ev.cwd }}
      if ($ev.type -eq 'custom-title' -and $ev.customTitle) {{ $title = [string]$ev.customTitle }}
      elseif ($ev.type -eq 'agent-name' -and $ev.agentName -and -not $title) {{ $title = [string]$ev.agentName }}
      elseif ($ev.type -eq 'user' -and -not $title -and -not $ev.isMeta) {{
        $c = $ev.message.content
        $txt = if ($c -is [string]) {{ $c }} elseif ($c -is [System.Collections.IEnumerable]) {{ ($c | ForEach-Object {{ if ($_ -is [string]) {{ $_ }} elseif ($_.text) {{ $_.text }} }} ) -join ' ' }} else {{ '' }}
        $trimTxt = if ($txt) {{ $txt.Trim() }} else {{ '' }}
        if ($trimTxt -and -not $trimTxt.StartsWith('<local-command') -and -not $trimTxt.StartsWith('<command-name>') -and -not $trimTxt.StartsWith('<system-reminder') -and -not $trimTxt.StartsWith('<task-notification') -and -not $trimTxt.StartsWith('[Request interrupted')) {{ $title = $trimTxt }}
      }}
    }}
    if ($isSide) {{ continue }}
    if (-not $sid) {{ $sid = [IO.Path]::GetFileNameWithoutExtension($f.Name) }}
    if (-not (MatchesCwd $cwd)) {{ continue }}
    EmitSess 'claude' $sid $title $cwd (ToEpochMs $f.CreationTimeUtc) (ToEpochMs $f.LastWriteTimeUtc) $f.FullName
    $em++
  }}
}}

# 2. Codex
$codexBase = if ($env:CODEX_HOME) {{ $env:CODEX_HOME }} else {{ Join-Path $homeDir '.codex' }}
$codexSess = Join-Path $codexBase 'sessions'
if (Test-Path $codexSess) {{
  $files = Get-ChildItem -Path $codexSess -Filter '*.jsonl' -Recurse -File | Sort-Object LastWriteTimeUtc -Descending
  $em = 0
  foreach ($f in $files) {{
    if ($em -ge 150) {{ break }}
    $sid = $null; $cwd = ''; $title = $null; $isSub = $false
    $lines = Get-Content -LiteralPath $f.FullName -TotalCount 80 -Encoding UTF8
    foreach ($ln in $lines) {{
      if (-not $ln) {{ continue }}
      try {{ $ev = $ln | ConvertFrom-Json }} catch {{ continue }}
      if ($ev.type -eq 'session_meta' -and $ev.payload) {{
        if ($ev.payload.parent_thread_id -or $ev.payload.source -eq 'subagent' -or ($ev.payload.source -and $ev.payload.source.subagent)) {{ $isSub = $true; break }}
        if (-not $sid -and $ev.payload.id) {{ $sid = [string]$ev.payload.id }}
        if (-not $cwd -and $ev.payload.cwd) {{ $cwd = [string]$ev.payload.cwd }}
        if (-not $title -and $ev.payload.agent_nickname) {{ $title = [string]$ev.payload.agent_nickname }}
      }} elseif ($ev.type -eq 'event_msg' -and $ev.payload -and -not $title) {{
        if ($ev.payload.type -eq 'user_message' -and $ev.payload.message) {{ $title = [string]$ev.payload.message }}
        elseif ($ev.payload.type -eq 'item_completed' -and $ev.payload.item -and ($ev.payload.item.type -eq 'UserMessage' -or $ev.payload.item.type -eq 'userMessage') -and $ev.payload.item.text) {{ $title = [string]$ev.payload.item.text }}
      }} elseif ($ev.type -eq 'response_item' -and $ev.payload -and $ev.payload.role -eq 'user' -and -not $title) {{
        $c = $ev.payload.content
        $txt = if ($c -is [string]) {{ $c }} elseif ($c -is [System.Collections.IEnumerable]) {{ ($c | ForEach-Object {{ if ($_ -is [string]) {{ $_ }} elseif ($_.text) {{ $_.text }} }} ) -join ' ' }} else {{ '' }}
        if ($txt -and -not $txt.StartsWith('# AGENTS.md') -and -not $txt.StartsWith('<environment_context>')) {{ $title = $txt }}
      }}
    }}
    if ($isSub) {{ continue }}
    if (-not $sid) {{
      $stem = [IO.Path]::GetFileNameWithoutExtension($f.Name)
      if ($stem.Length -ge 73 -and $stem[$stem.Length - 37] -eq '_' -and ($stem.Substring($stem.Length - 73, 36) -match '^[0-9a-fA-F-]{{36}}$') -and ($stem.Substring($stem.Length - 36) -match '^[0-9a-fA-F-]{{36}}$')) {{
        $sid = $stem.Substring($stem.Length - 73, 36)
      }} elseif ($stem.Length -ge 36) {{
        $sid = $stem.Substring($stem.Length - 36)
      }} else {{
        $sid = $stem
      }}
    }}
    if (-not (MatchesCwd $cwd)) {{ continue }}
    EmitSess 'codex' $sid $title $cwd (ToEpochMs $f.CreationTimeUtc) (ToEpochMs $f.LastWriteTimeUtc) $f.FullName
    $em++
  }}
}}

# 3. Pi
$piSess = if ($env:PI_CODING_AGENT_SESSION_DIR) {{ $env:PI_CODING_AGENT_SESSION_DIR }} elseif ($env:PI_CODING_AGENT_DIR) {{ Join-Path $env:PI_CODING_AGENT_DIR 'sessions' }} else {{ Join-Path $homeDir '.pi\agent\sessions' }}
if (Test-Path $piSess) {{
  $files = Get-ChildItem -Path $piSess -Filter '*.jsonl' -Recurse -File | Sort-Object LastWriteTimeUtc -Descending
  $em = 0
  foreach ($f in $files) {{
    if ($em -ge 150) {{ break }}
    $sid = $null; $cwd = ''; $title = $null
    $lines = Get-Content -LiteralPath $f.FullName -TotalCount 60 -Encoding UTF8
    foreach ($ln in $lines) {{
      if (-not $ln) {{ continue }}
      try {{ $ev = $ln | ConvertFrom-Json }} catch {{ continue }}
      if ($ev.type -eq 'session') {{
        if ($ev.id) {{ $sid = [string]$ev.id }}
        if ($ev.cwd) {{ $cwd = [string]$ev.cwd }}
      }} elseif ($ev.type -eq 'session_info' -and $ev.name) {{
        $title = [string]$ev.name
      }} elseif ($ev.type -eq 'message' -and -not $title -and $ev.message.role -eq 'user') {{
        $c = $ev.message.content
        if ($c -is [string]) {{ $title = $c }}
      }}
    }}
    if (-not $sid) {{ $sid = [IO.Path]::GetFileNameWithoutExtension($f.Name) }}
    if (-not (MatchesCwd $cwd)) {{ continue }}
    EmitSess 'pi' $sid $title $cwd (ToEpochMs $f.CreationTimeUtc) (ToEpochMs $f.LastWriteTimeUtc) $f.FullName
    $em++
  }}
}}

# 4. Cline (scan BOTH data\sessions AND data\tasks + IDE globalStorage)
$clineBase = if ($env:CLINE_DIR) {{ $env:CLINE_DIR }} else {{ Join-Path $homeDir '.cline' }}
$clineDirs = @()
foreach ($sub in @('data\sessions', 'data\tasks')) {{
  $p = Join-Path $clineBase $sub
  if (Test-Path $p) {{ $clineDirs += Get-ChildItem -Path $p -Directory }}
}}
if (-not $env:CLINE_DIR) {{
  $gsRoots = @( (Join-Path $homeDir '.aexus-code\exthost-storage\global\saoudrizwan.claude-dev\tasks') )
  if ($appData) {{
    foreach ($ideApp in @('Code', 'Code - Insiders', 'Cursor', 'Antigravity', 'Windsurf', 'VSCodium')) {{
      $gsRoots += (Join-Path $appData "$ideApp\User\globalStorage\saoudrizwan.claude-dev\tasks")
    }}
  }}
  foreach ($srvRel in @('.vscode-server', '.cursor-server', '.antigravity-server')) {{
    $gsRoots += (Join-Path $homeDir "$srvRel\data\User\globalStorage\saoudrizwan.claude-dev\tasks")
  }}
  foreach ($gp in $gsRoots) {{
    if (Test-Path $gp) {{ $clineDirs += Get-ChildItem -Path $gp -Directory }}
  }}
}}
$clineDirs = $clineDirs | Sort-Object LastWriteTimeUtc -Descending
$clineSeen = @{{}}
$em = 0
foreach ($d in $clineDirs) {{
  if ($em -ge 150) {{ break }}
  if ($clineSeen.ContainsKey($d.Name)) {{ continue }}
  $hist = Join-Path $d.FullName ($d.Name + '.messages.json')
  if (-not (Test-Path $hist)) {{ $hist = Join-Path $d.FullName 'api_conversation_history.json' }}
  if (-not (Test-Path $hist)) {{ $hist = Join-Path $d.FullName 'ui_messages.json' }}
  if (-not (Test-Path $hist)) {{ continue }}
  $cwd = ''; $title = $null; $isSub = $false
  foreach ($mn in @(($d.Name + '.json'), 'metadata.json', 'task_metadata.json')) {{
    $metaPath = Join-Path $d.FullName $mn
    if (Test-Path $metaPath) {{
      try {{
        $meta = Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($meta.isSubagent -or $meta.is_subagent) {{ $isSub = $true }}
        if ($meta.cwd) {{ $cwd = [string]$meta.cwd }}
        elseif ($meta.workspace_root) {{ $cwd = [string]$meta.workspace_root }}
        elseif ($meta.workspaceRoot) {{ $cwd = [string]$meta.workspaceRoot }}
        elseif ($meta.workspace) {{ $cwd = [string]$meta.workspace }}
        if ($meta.title) {{ $title = [string]$meta.title }}
      }} catch {{}}
      break
    }}
  }}
  if ($isSub) {{ continue }}
  if (-not (MatchesCwd $cwd)) {{ continue }}
  $clineSeen[$d.Name] = $true
  EmitSess 'cline' $d.Name $title $cwd (ToEpochMs $d.CreationTimeUtc) (ToEpochMs $d.LastWriteTimeUtc) $hist
  $em++
}}

# 5 & 6. OpenCode & Kilo (SQLite via python/sqlite3 or kilo CLI)
$pyBin = (Get-Command python3 -ErrorAction SilentlyContinue)
if (-not $pyBin -or ($pyBin.Source -like '*WindowsApps*')) {{ $pyBin = (Get-Command python -ErrorAction SilentlyContinue) }}
if ($pyBin -and ($pyBin.Source -like '*WindowsApps*')) {{ $pyBin = $null }}
foreach ($pair in @(
  @('opencode', @( (Join-Path $localApp 'opencode\opencode.db'), (Join-Path $homeDir '.local\share\opencode\opencode.db') )),
  @('kilo', @( (Join-Path $localApp 'kilo\kilo.db'), (Join-Path $homeDir '.local\share\kilo\kilo.db') ))
)) {{
  $engName = $pair[0]
  $dbFound = $null
  foreach ($cand in $pair[1]) {{ if ($cand -and (Test-Path $cand)) {{ $dbFound = $cand; break }} }}
  if ($dbFound -and $pyBin) {{
    $pyCode = "import json,os,pathlib,sqlite3,sys,urllib.parse; p=sys.argv[1]; q=urllib.parse.quote(p,safe='/:\\'); con=None`ntry: con=sqlite3.connect(pathlib.Path(p).resolve().as_uri()+'?mode=ro',uri=True,timeout=2.0); con.execute('PRAGMA query_only = ON'); con.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()`nexcept Exception:`n  if con is not None:`n    try: con.close()`n    except Exception: pass`n  if os.path.isfile(p+'-wal') and os.path.getsize(p+'-wal')>0: raise`n  con=sqlite3.connect(f'file:{{q}}?mode=ro&immutable=1',uri=True,timeout=2.0); con.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()`ncur=con.cursor(); cur.execute('SELECT id,title,directory,time_created,time_updated FROM session WHERE time_archived IS NULL AND parent_id IS NULL ORDER BY time_updated DESC LIMIT 1000'); sys.stdout.buffer.write(('\n'.join(json.dumps(r,ensure_ascii=False) for r in cur.fetchall())).encode('utf-8'))"
    $rows = & $pyBin.Source -c $pyCode $dbFound 2>$null
    $em = 0
    foreach ($r in $rows) {{
      if ($em -ge 150) {{ break }}
      try {{ $arr = $r | ConvertFrom-Json }} catch {{ continue }}
      if ($arr.Count -lt 5) {{ continue }}
      $dir = [string]$arr[2]
      if (-not (MatchesCwd $dir)) {{ continue }}
      EmitSess $engName ([string]$arr[0]) ([string]$arr[1]) $dir ([long]$arr[3]) ([long]$arr[4]) $dbFound
      $em++
    }}
  }} elseif ($engName -eq 'kilo') {{
    $kiloBin = (Get-Command kilo -ErrorAction SilentlyContinue)
    if ($kiloBin) {{
      try {{
        $rawK = & $kiloBin.Source session list --all --format json 2>$null | Out-String
        $items = $rawK | ConvertFrom-Json
        foreach ($it in $items) {{
          if (-not (MatchesCwd ([string]$it.directory))) {{ continue }}
          EmitSess 'kilo' ([string]$it.id) ([string]$it.title) ([string]$it.directory) ([long]$it.created) ([long]$it.updated) ''
        }}
      }} catch {{}}
    }}
  }}
}}

# 7. DSH (projcache + sessions\*\<id>\*.jsonl.zstd / *.jsonl)
$dshHome = if ($env:DSH_HOME) {{ $env:DSH_HOME }} else {{ Join-Path $homeDir '.dsh' }}
$dshCache = Join-Path $dshHome 'storages\session_projcache\sessions'
if (Test-Path $dshCache) {{
  $dshIdx = @{{}}
  $dshSessRoot = Join-Path $dshHome 'sessions'
  if (Test-Path $dshSessRoot) {{
    foreach ($f in (Get-ChildItem -Path $dshSessRoot -Recurse -File | Where-Object {{ $_.Name.EndsWith('.jsonl.zstd') -or $_.Name.EndsWith('.jsonl') }})) {{
      $sidKey = $f.Directory.Name
      if (-not $dshIdx.ContainsKey($sidKey) -or $f.Name.EndsWith('.jsonl.zstd')) {{ $dshIdx[$sidKey] = $f.FullName }}
    }}
  }}
  $files = Get-ChildItem -Path $dshCache -Filter '*.json' -File | Sort-Object LastWriteTimeUtc -Descending
  $em = 0
  foreach ($f in $files) {{
    if ($em -ge 150) {{ break }}
    try {{ $doc = Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8 | ConvertFrom-Json }} catch {{ continue }}
    $rec = if ($doc.record) {{ $doc.record }} else {{ $doc }}
    if ($rec.identity.origin -eq 'subagent' -or $rec.identity.parentId) {{ continue }}
    $sid = if ($rec.identity.id) {{ [string]$rec.identity.id }} else {{ [IO.Path]::GetFileNameWithoutExtension($f.Name) }}
    $cwd = if ($rec.rows.workingDirectory.val) {{ [string]$rec.rows.workingDirectory.val }} elseif ($rec.identity.cwd) {{ [string]$rec.identity.cwd }} else {{ '' }}
    if (-not (MatchesCwd $cwd)) {{ continue }}
    $title = if ($rec.rows.title.val) {{ [string]$rec.rows.title.val }} else {{ "DSH Session" }}
    $src = if ($dshIdx.ContainsKey($sid)) {{ $dshIdx[$sid] }} else {{ $f.FullName }}
    EmitSess 'dsh' $sid $title $cwd (ToEpochMs $f.CreationTimeUtc) (ToEpochMs $f.LastWriteTimeUtc) $src
    $em++
  }}
}}

function ParseDbMs($v) {{
  if ($null -eq $v) {{ return [long]0 }}
  $s = ([string]$v).Trim()
  if ([string]::IsNullOrEmpty($s) -or $s.StartsWith('0001-01-01') -or $s.StartsWith('0000-')) {{ return [long]0 }}
  $n = [long]0
  if ([long]::TryParse($s, [ref]$n)) {{
    if ($n -le 0) {{ return [long]0 }}
    $ms = if ($n -lt 10000000000) {{ $n * 1000 }} elseif ($n -lt 10000000000000) {{ $n }} elseif ($n -lt 10000000000000000) {{ [long]($n / 1000) }} else {{ [long]($n / 1000000) }}
    if ($ms -le 946684800000) {{ return [long]0 }}
    return $ms
  }}
  $sNorm = $s -replace '\.(\d{{7}})\d+', '.$1'
  $dto = [DateTimeOffset]::MinValue
  if ([DateTimeOffset]::TryParse($sNorm, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$dto)) {{
    $ms = [long]$dto.ToUnixTimeMilliseconds()
    if ($ms -le 946684800000) {{ return [long]0 }}
    return $ms
  }}
  return [long]0
}}

function ExtractWsPaths([string]$wsRaw) {{
  $res = @()
  if ([string]::IsNullOrWhiteSpace($wsRaw)) {{ return $res }}
  $s = $wsRaw.Trim()
  if ($s.StartsWith('[')) {{
    try {{
      $arr = $s | ConvertFrom-Json
      foreach ($it in $arr) {{
        foreach ($subP in (ExtractWsPaths ([string]$it))) {{
          if ($subP -and ($res -notcontains $subP)) {{ $res += $subP }}
        }}
      }}
      if ($res.Count -gt 0) {{ return $res }}
    }} catch {{}}
  }}
  if ($s.StartsWith('file://')) {{
    $rest = $s.Substring(7)
    if ($rest.StartsWith('localhost/')) {{ $rest = $rest.Substring(9) }}
    $rest = ($rest -split '[?#]')[0]
    $dec = [Uri]::UnescapeDataString($rest)
    if ($dec -match '^/[A-Za-z]:') {{ $dec = $dec.Substring(1) }}
    if ($dec) {{ $res += $dec }}
    return $res
  }}
  if ($s -match '^[A-Za-z]:' -or $s.StartsWith('/')) {{ $res += $s }}
  return $res
}}

# 8. Antigravity (conversation_summaries.db + conversations\*.db + brain fallback across all homes)
$agySeen = @{{}}
foreach ($agyRel in @('.gemini\antigravity', '.gemini\antigravity-cli', '.gemini\antigravity-ide', '.gemini\gemini')) {{
  $agyRoot = Join-Path $homeDir $agyRel
  if (-not (Test-Path $agyRoot)) {{ continue }}
  $dbPath = Join-Path $agyRoot 'conversation_summaries.db'
  $gotDb = $false
  if ((Test-Path $dbPath) -and ((Get-Item -LiteralPath $dbPath).Length -gt 0) -and $pyBin) {{
    $dbMtimeMs = ToEpochMs (Get-Item -LiteralPath $dbPath).LastWriteTimeUtc
    $pyAgy = "import json,os,pathlib,sqlite3,sys,urllib.parse; p=sys.argv[1]; q=urllib.parse.quote(p,safe='/:\\'); con=None`ntry: con=sqlite3.connect(pathlib.Path(p).resolve().as_uri()+'?mode=ro',uri=True,timeout=2.0); con.execute('PRAGMA query_only = ON'); con.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()`nexcept Exception:`n  if con is not None:`n    try: con.close()`n    except Exception: pass`n  if os.path.isfile(p+'-wal') and os.path.getsize(p+'-wal')>0: raise`n  con=sqlite3.connect(f'file:{{q}}?mode=ro&immutable=1',uri=True,timeout=2.0); con.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()`ncur=con.cursor(); cids=set()`ntry:`n  pcols=[r[1] for r in cur.execute('PRAGMA table_info(conversation_parents)').fetchall()]`n  cc=next((x for x in ('conversation_id','child_conversation_id','child_id') if x in pcols),None); pc=next((x for x in ('parent_conversation_id','parent_id','root_conversation_id') if x in pcols),None)`n  if cc and pc:`n    for a,b in cur.execute(f'SELECT {{cc}},{{pc}} FROM conversation_parents').fetchall():`n      if a and b and str(b).strip(): cids.add(str(a))`nexcept Exception: pass`ncur.execute(""SELECT conversation_id,title,preview,last_modified_time,workspace_uris,COALESCE(step_count,0) FROM conversation_summaries WHERE parent_conversation_id='' AND killed=0 ORDER BY last_modified_time DESC LIMIT 500""); out=[r for r in cur.fetchall() if r[0] and str(r[0]) not in cids]; sys.stdout.buffer.write(('\n'.join(json.dumps(r,ensure_ascii=False) for r in out)).encode('utf-8'))"
    $rows = & $pyBin.Source -c $pyAgy $dbPath 2>$null
    foreach ($r in $rows) {{
      try {{ $arr = $r | ConvertFrom-Json }} catch {{ continue }}
      if ($arr.Count -lt 5) {{ continue }}
      $cid = [string]$arr[0]
      if (-not $cid -or $agySeen.ContainsKey($cid)) {{ continue }}
      $wsPaths = ExtractWsPaths ([string]$arr[4])
      $stepCnt = if ($arr.Count -ge 6) {{ [int]$arr[5] }} else {{ 0 }}
      $cwd = ''
      if (-not [string]::IsNullOrEmpty($target)) {{
        foreach ($wp in $wsPaths) {{ if (MatchesCwd $wp) {{ $cwd = $wp; break }} }}
        if ([string]::IsNullOrEmpty($cwd)) {{ continue }}
      }} elseif ($wsPaths.Count -gt 0) {{
        $cwd = $wsPaths[0]
      }}
      $trFull = Join-Path $agyRoot ("brain\$cid\.system_generated\logs\transcript_full.jsonl")
      $trComp = Join-Path $agyRoot ("brain\$cid\.system_generated\logs\transcript.jsonl")
      $convDb = Join-Path $agyRoot ("conversations\$cid.db")
      $convPb = Join-Path $agyRoot ("conversations\$cid.pb")
      $arts = @($trFull, $trComp, $convDb, $convPb) | Where-Object {{ Test-Path -LiteralPath $_ }}
      $hasArt = ($arts.Count -gt 0)
      $tr = if ($hasArt) {{ $arts[0] }} else {{ $trComp }}
      $rawTitle = if ($arr[1]) {{ ([string]$arr[1]).Trim() }} elseif ($arr[2]) {{ ([string]$arr[2]).Trim() }} else {{ '' }}
      if ((-not $rawTitle) -and (-not $hasArt) -and ($stepCnt -le 0)) {{ continue }}
      $title = if ($rawTitle) {{ $rawTitle }} else {{ "Antigravity Session" }}
      $tsMs = ParseDbMs $arr[3]
      $artMs = [long]0
      foreach ($ap in $arts) {{
        $mMs = ToEpochMs (Get-Item -LiteralPath $ap).LastWriteTimeUtc
        if ($mMs -gt $artMs) {{ $artMs = $mMs }}
      }}
      if ($tsMs -le 946684800000) {{
        if ($artMs -gt 946684800000) {{ $tsMs = $artMs }}
        elseif (($stepCnt -gt 0) -and ($dbMtimeMs -gt 946684800000)) {{ $tsMs = $dbMtimeMs }}
        else {{ continue }}
      }} elseif ($artMs -gt $tsMs) {{
        $tsMs = $artMs
      }}
      $agySeen[$cid] = $true; $gotDb = $true
      EmitSess 'antigravity' $cid $title $cwd $tsMs $tsMs $tr
    }}
  }}
  if ($gotDb) {{ continue }}
  $brainDir = Join-Path $agyRoot 'brain'
  if (Test-Path $brainDir) {{
    foreach ($d in (Get-ChildItem -Path $brainDir -Directory | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 100)) {{
      if ($agySeen.ContainsKey($d.Name)) {{ continue }}
      $tr = Join-Path $d.FullName '.system_generated\logs\transcript.jsonl'
      $cwd = ''; $title = $null
      $mp = Join-Path $d.FullName 'metadata.json'
      if (Test-Path $mp) {{
        try {{
          $m = Get-Content -LiteralPath $mp -Raw -Encoding UTF8 | ConvertFrom-Json
          if ($m.title) {{ $title = [string]$m.title }}
          if ($m.workspace) {{ $cwd = [string]$m.workspace }} elseif ($m.cwd) {{ $cwd = [string]$m.cwd }}
        }} catch {{}}
      }}
      if (-not (MatchesCwd $cwd)) {{ continue }}
      $agySeen[$d.Name] = $true
      EmitSess 'antigravity' $d.Name $title $cwd (ToEpochMs $d.CreationTimeUtc) (ToEpochMs $d.LastWriteTimeUtc) (if (Test-Path $tr) {{ $tr }} else {{ $d.FullName }})
    }}
  }}
}}

# 9. Gemini CLI (~/.gemini\tmp\*\chats\session-*.json)
$gemTmp = Join-Path (if ($env:GEMINI_CLI_HOME) {{ $env:GEMINI_CLI_HOME }} else {{ Join-Path $homeDir '.gemini' }}) 'tmp'
if (Test-Path $gemTmp) {{
  $gemFiles = Get-ChildItem -Path $gemTmp -Filter 'session-*.json' -Recurse -File | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 100
  foreach ($gf in $gemFiles) {{
    try {{ $gdoc = Get-Content -LiteralPath $gf.FullName -Raw -Encoding UTF8 | ConvertFrom-Json }} catch {{ continue }}
    $gsid = if ($gdoc.sessionId) {{ [string]$gdoc.sessionId }} else {{ [IO.Path]::GetFileNameWithoutExtension($gf.Name) }}
    if (-not $gsid -or $agySeen.ContainsKey($gsid)) {{ continue }}
    $gcwd = if ($gdoc.cwd) {{ [string]$gdoc.cwd }} elseif ($gdoc.projectRoot) {{ [string]$gdoc.projectRoot }} else {{ '' }}
    if (-not $gcwd) {{
      $pdir = if ($gf.Directory.Name -eq 'chats') {{ $gf.Directory.Parent.FullName }} else {{ $gf.Directory.FullName }}
      $prPath = Join-Path $pdir '.project_root'
      if (Test-Path -LiteralPath $prPath) {{ $gcwd = (Get-Content -LiteralPath $prPath -Raw -Encoding UTF8).Trim() }}
    }}
    if (-not (MatchesCwd $gcwd)) {{ continue }}
    $gtitle = if ($gdoc.summary) {{ [string]$gdoc.summary }} elseif ($gdoc.title) {{ [string]$gdoc.title }} else {{ $null }}
    if (-not $gtitle -and $gdoc.messages) {{
      foreach ($gm in $gdoc.messages) {{
        if (($gm.type -eq 'user' -or $gm.role -eq 'user') -and ($gm.content -is [string]) -and $gm.content.Trim()) {{ $gtitle = $gm.content.Trim(); break }}
      }}
    }}
    $agySeen[$gsid] = $true
    EmitSess 'antigravity' $gsid (if ($gtitle) {{ $gtitle }} else {{ "Gemini Session" }}) $gcwd (ToEpochMs $gf.CreationTimeUtc) (ToEpochMs $gf.LastWriteTimeUtc) $gf.FullName
  }}
}}
"#
    )
}
