# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License. See License.txt in the project root for license information.
# Installs the packaged Windows Aexus Code build (`..\VSCode-win32-x64` or `..\VSCode-win32-arm64`)
# into `%LOCALAPPDATA%\Programs\Aexus Code` cleanly in the background without launching any window,
# works safely across different Windows drive volumes (e.g. D:\ -> C:\), and removes duplicate build outputs.

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$parentDir = Split-Path -Parent $repoRoot
$rawArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$arch = if ($rawArch -eq 'ARM64') { 'arm64' } else { 'x64' }
$builtDir = Join-Path $parentDir "VSCode-win32-$arch"
$electronDevDir = Join-Path $repoRoot '.build\electron'

function Assert-IdeBinDirIntegrity {
	param(
		[Parameter(Mandatory = $true)][string]$AppRootDir,
		[Parameter(Mandatory = $true)][string]$StageLabel
	)
	foreach ($relativePath in @('Aexus Code.exe', 'bin\\aexus-code.cmd')) {
		$required = Join-Path $AppRootDir $relativePath
		if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
			throw "Verification failed [$StageLabel]: missing $required"
		}
	}
}

if (-not (Test-Path -LiteralPath (Join-Path $builtDir 'Aexus Code.exe'))) {
	throw "Packaged build not found at $builtDir\Aexus Code.exe. Run 'pnpm run gulp vscode-win32-$arch' first."
}

# Pre-flight source package integrity check BEFORE terminating running app processes or mirroring via robocopy /MIR
Assert-IdeBinDirIntegrity -AppRootDir $builtDir -StageLabel 'source pre-flight'

$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
$targetParent = Join-Path $localAppData 'Programs'
$targetDir = Join-Path $targetParent 'Aexus Code'
$legacyStagingDir = Join-Path $targetParent '.Aexus-Code-staging'

$matchPrefixes = @($targetDir, $builtDir, $electronDevDir) | Where-Object { $_ } | ForEach-Object {
	$full = [System.IO.Path]::GetFullPath($_).TrimEnd('\', '/')
	"$full\"
}

function Get-LockingAexusProcessIds {
	$ids = New-Object 'System.Collections.Generic.HashSet[int]'
	foreach ($cp in @(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue)) {
		$procId = [int]$cp.ProcessId
		if ($procId -le 0 -or $procId -eq $PID) {
			continue
		}
		$exePath = [string]$cp.ExecutablePath
		if ($exePath) {
			$normExe = $exePath.Replace('/', '\')
			foreach ($prefix in $matchPrefixes) {
				if ($normExe.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
					[void]$ids.Add($procId)
					break
				}
			}
		}
		$cimName = [string]$cp.Name
		if ($cimName -ieq 'Aexus Code.exe' -or $cimName -ieq 'aexus-code-tunnel.exe') {
			[void]$ids.Add($procId)
		}
	}
	foreach ($gp in @(Get-Process -ErrorAction SilentlyContinue)) {
		$procId = [int]$gp.Id
		if ($procId -le 0 -or $procId -eq $PID) {
			continue
		}
		$gpPath = $null
		try { $gpPath = [string]$gp.Path } catch { $gpPath = $null }
		if ($gpPath) {
			$normGp = $gpPath.Replace('/', '\')
			foreach ($prefix in $matchPrefixes) {
				if ($normGp.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
					[void]$ids.Add($procId)
					break
				}
			}
		}
		$gpName = [string]$gp.ProcessName
		if ($gpName -ieq 'Aexus Code' -or $gpName -ieq 'aexus-code-tunnel') {
			[void]$ids.Add($procId)
		}
	}
	return @($ids)
}

$lockingIds = Get-LockingAexusProcessIds
if ($lockingIds.Count -gt 0) {
	Stop-Process -Id $lockingIds -Force -ErrorAction SilentlyContinue
	$waitDeadline = (Get-Date).AddSeconds(10)
	while ((Get-Date) -lt $waitDeadline) {
		$remainingIds = Get-LockingAexusProcessIds
		if ($remainingIds.Count -eq 0) {
			break
		}
		Stop-Process -Id $remainingIds -Force -ErrorAction SilentlyContinue
		Start-Sleep -Milliseconds 250
	}
}

New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
if (Test-Path -LiteralPath $legacyStagingDir) {
	Remove-Item -LiteralPath $legacyStagingDir -Recurse -Force -ErrorAction SilentlyContinue
}

# Mirror packaged build directly into target directory (robocopy /MIR is the Windows equivalent of rsync -a --delete; exit codes 0-7 indicate success).
& robocopy $builtDir $targetDir /MIR /NFL /NDL /NJH /NJS /NC /NS /NP /MT:8 /R:5 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) {
	throw "robocopy /MIR failed with exit code $LASTEXITCODE"
}

Assert-IdeBinDirIntegrity -AppRootDir $targetDir -StageLabel 'target post-install'

Remove-Item -LiteralPath $builtDir -Recurse -Force -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $electronDevDir) {
	Remove-Item -LiteralPath $electronDevDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "Installed Aexus Code cleanly to $targetDir (single copy verified)."
