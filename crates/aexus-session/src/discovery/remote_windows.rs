//! Embedded Windows PowerShell remote discovery script covering all 8 engines.

/// PowerShell script that scans remote Windows cloud hosts for ALL 8 engines
/// (Claude, Codex, Pi, Cline sessions+tasks, OpenCode, Kilo, DSH, Antigravity)
/// in a single SSH roundtrip and emits identical `__AEXUS_SESS__:<json>` lines.
pub(crate) fn build_windows_discovery_powershell(project_cwd: Option<&str>) -> String {
    let cwd_escaped = project_cwd.unwrap_or("").replace('\'', "''");
    format!(
        r#"$ErrorActionPreference = 'SilentlyContinue'
$PREFIX = '__AEXUS_SESS__:'
$rawCwd = '{cwd_escaped}'
$homeDir = $env:USERPROFILE
$localApp = $env:LOCALAPPDATA

function NormPath([string]$p) {{
  if ([string]::IsNullOrWhiteSpace($p)) {{ return '' }}
  $s = $p.Trim().Replace('\', '/')
  if ($s -match '^/[A-Za-z]:/') {{ $s = $s.Substring(1) }}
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
    $sid = $null; $cwd = ''; $title = $null
    $lines = Get-Content -LiteralPath $f.FullName -TotalCount 80 -Encoding UTF8
    foreach ($ln in $lines) {{
      if (-not $ln) {{ continue }}
      try {{ $ev = $ln | ConvertFrom-Json }} catch {{ continue }}
      if (-not $sid -and $ev.sessionId) {{ $sid = [string]$ev.sessionId }}
      if (-not $cwd -and $ev.cwd) {{ $cwd = [string]$ev.cwd }}
      if ($ev.type -eq 'custom-title' -and $ev.customTitle) {{ $title = [string]$ev.customTitle }}
      elseif ($ev.type -eq 'user' -and -not $title -and -not $ev.isMeta) {{
        $c = $ev.message.content
        $txt = if ($c -is [string]) {{ $c }} elseif ($c -is [System.Collections.IEnumerable]) {{ ($c | ForEach-Object {{ if ($_ -is [string]) {{ $_ }} elseif ($_.text) {{ $_.text }} }} ) -join ' ' }} else {{ '' }}
        if ($txt -and -not $txt.StartsWith('<local-command') -and -not $txt.StartsWith('<system-reminder')) {{ $title = $txt }}
      }}
    }}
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
    $sid = $null; $cwd = ''; $title = $null
    $lines = Get-Content -LiteralPath $f.FullName -TotalCount 80 -Encoding UTF8
    foreach ($ln in $lines) {{
      if (-not $ln) {{ continue }}
      try {{ $ev = $ln | ConvertFrom-Json }} catch {{ continue }}
      if ($ev.type -eq 'session_meta' -and $ev.payload) {{
        if (-not $sid -and $ev.payload.id) {{ $sid = [string]$ev.payload.id }}
        if (-not $cwd -and $ev.payload.cwd) {{ $cwd = [string]$ev.payload.cwd }}
      }} elseif ($ev.type -eq 'event_msg' -and $ev.payload -and $ev.payload.type -eq 'user_message' -and -not $title) {{
        if ($ev.payload.message) {{ $title = [string]$ev.payload.message }}
      }}
    }}
    if (-not $sid) {{ $sid = [IO.Path]::GetFileNameWithoutExtension($f.Name) }}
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

# 4. Cline (scan BOTH data\sessions AND data\tasks)
$clineBase = if ($env:CLINE_DIR) {{ $env:CLINE_DIR }} else {{ Join-Path $homeDir '.cline' }}
$clineDirs = @()
foreach ($sub in @('data\sessions', 'data\tasks')) {{
  $p = Join-Path $clineBase $sub
  if (Test-Path $p) {{ $clineDirs += Get-ChildItem -Path $p -Directory }}
}}
$extCline = Join-Path $homeDir '.aexus-code\exthost-storage\global\saoudrizwan.claude-dev\tasks'
if ((-not $env:CLINE_DIR) -and (Test-Path $extCline)) {{ $clineDirs += Get-ChildItem -Path $extCline -Directory }}
$clineDirs = $clineDirs | Sort-Object LastWriteTimeUtc -Descending
$em = 0
foreach ($d in $clineDirs) {{
  if ($em -ge 150) {{ break }}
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
  EmitSess 'cline' $d.Name $title $cwd (ToEpochMs $d.CreationTimeUtc) (ToEpochMs $d.LastWriteTimeUtc) $hist
  $em++
}}

# 5 & 6. OpenCode & Kilo (SQLite via python/sqlite3 or kilo CLI)
$pyBin = (Get-Command python3 -ErrorAction SilentlyContinue)
if (-not $pyBin) {{ $pyBin = (Get-Command python -ErrorAction SilentlyContinue) }}
foreach ($pair in @(
  @('opencode', @( (Join-Path $localApp 'opencode\opencode.db'), (Join-Path $homeDir '.local\share\opencode\opencode.db') )),
  @('kilo', @( (Join-Path $localApp 'kilo\kilo.db'), (Join-Path $homeDir '.local\share\kilo\kilo.db') ))
)) {{
  $engName = $pair[0]
  $dbFound = $null
  foreach ($cand in $pair[1]) {{ if ($cand -and (Test-Path $cand)) {{ $dbFound = $cand; break }} }}
  if ($dbFound -and $pyBin) {{
    $pyCode = "import json,sqlite3,sys; con=sqlite3.connect(sys.argv[1],timeout=2.0); con.execute('PRAGMA query_only = ON'); cur=con.cursor(); cur.execute('SELECT id,title,directory,time_created,time_updated FROM session WHERE time_archived IS NULL AND parent_id IS NULL ORDER BY time_updated DESC LIMIT 1000'); print('\n'.join(json.dumps(r) for r in cur.fetchall()))"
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
  $n = [long]0
  if ([long]::TryParse([string]$v, [ref]$n) -and $n -gt 0) {{
    if ($n -lt 10000000000) {{ return $n * 1000 }}
    if ($n -gt 10000000000000) {{ return [long]($n / 1000) }}
    return $n
  }}
  $dto = [DateTimeOffset]::MinValue
  if ([DateTimeOffset]::TryParse([string]$v, [ref]$dto)) {{ return [long]$dto.ToUnixTimeMilliseconds() }}
  return [long]0
}}

# 8. Antigravity (conversation_summaries.db + brain fallback across all homes)
$agySeen = @{{}}
foreach ($agyRel in @('.gemini\antigravity', '.gemini\antigravity-cli', '.gemini\antigravity-ide')) {{
  $agyRoot = Join-Path $homeDir $agyRel
  if (-not (Test-Path $agyRoot)) {{ continue }}
  $dbPath = Join-Path $agyRoot 'conversation_summaries.db'
  $gotDb = $false
  if ((Test-Path $dbPath) -and $pyBin) {{
    $pyAgy = "import json,sqlite3,sys; con=sqlite3.connect(sys.argv[1],timeout=2.0); con.execute('PRAGMA query_only = ON'); cur=con.cursor(); cur.execute(""SELECT conversation_id,title,preview,last_modified_time,workspace_uris FROM conversation_summaries WHERE parent_conversation_id='' AND killed=0 ORDER BY last_modified_time DESC LIMIT 500""); print('\n'.join(json.dumps(r) for r in cur.fetchall()))"
    $rows = & $pyBin.Source -c $pyAgy $dbPath 2>$null
    foreach ($r in $rows) {{
      try {{ $arr = $r | ConvertFrom-Json }} catch {{ continue }}
      if ($arr.Count -lt 5) {{ continue }}
      $cid = [string]$arr[0]
      if (-not $cid -or $agySeen.ContainsKey($cid)) {{ continue }}
      $wsRaw = [string]$arr[4]
      $cwd = ''
      if ($wsRaw -match 'file:///([^"\]?#]+)') {{ $cwd = [Uri]::UnescapeDataString($Matches[1]) }}
      if (-not (MatchesCwd $cwd)) {{ continue }}
      $title = if ($arr[1]) {{ [string]$arr[1] }} elseif ($arr[2]) {{ [string]$arr[2] }} else {{ "Antigravity Session" }}
      $tsMs = ParseDbMs $arr[3]
      $trFull = Join-Path $agyRoot ("brain\$cid\.system_generated\logs\transcript_full.jsonl")
      $tr = if (Test-Path $trFull) {{ $trFull }} else {{ Join-Path $agyRoot ("brain\$cid\.system_generated\logs\transcript.jsonl") }}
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
"#
    )
}
