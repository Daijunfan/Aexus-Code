<p align="center">
  <img src="docs/assets/aexus-logo.png" width="88" alt="Aexus Code Monochrome Logo" />
</p>

<h1 align="center">Aexus Code</h1>

<p align="center">
  <strong>Open-Source Cross-Host Multi-Agent Workbench &amp; Mirror-Symmetric IDE</strong><br/>
</p>

<p align="center">
  <a href="https://github.com/Daijunfan/Aexus-Code/actions/workflows/aexus-ci.yml"><img src="https://github.com/Daijunfan/Aexus-Code/actions/workflows/aexus-ci.yml/badge.svg" alt="Aexus Code CI" /></a>
  <a href="https://github.com/Daijunfan/Aexus-Code/releases"><img src="https://img.shields.io/badge/Release-v1.1.0%20%C2%B7%20macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-0284c7?style=flat-square" alt="Releases v1.1.0" /></a>
  <a href="LICENSE.txt"><img src="https://img.shields.io/badge/License-MIT-0f172a?style=flat-square" alt="MIT License" /></a>
  <a href="https://open-vsx.org/"><img src="https://img.shields.io/badge/Extensions-Open%20VSX-6366f1?style=flat-square" alt="Open VSX Registry" /></a>
  <img src="https://img.shields.io/badge/Modes-ADE%20%E2%87%84%20IDE%20Symmetry-2563eb?style=flat-square" alt="ADE IDE Mirror Symmetry" />
  <img src="https://img.shields.io/badge/Native%20Engines-8%20BYO--CLI%20Agents-059669?style=flat-square" alt="8 Native Coding Agent Engines" />
</p>

<p align="center">
  <strong>English</strong> · <a href="docs/README.zh-CN.md">简体中文</a> · <a href="docs/ARCHITECTURE.md">Architecture</a> · <a href="docs/gallery.md">Visual Gallery</a> · <a href="SECURITY.md">Security</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="CONTRIBUTING.md">Contributing</a> · <a href="CODE_OF_CONDUCT.md">Code of Conduct</a>
</p>

<p align="center">
  <img src="docs/promo/aexus-01-flagship-command-center-dark.png" width="100%" alt="Aexus Code ADE Command Center" />
</p>

## Engineering on main

Open a project’s Engineering page in the desktop sidebar. Aexus Code connects to an independent Aether process. Desktop and browser share the same worktrees, topology, fact DAG and boards. Selecting an employee opens the native Chat sidebar with streaming thoughts, tools, file diffs and in-turn messages. The IDE continues to provide SSH host management, standalone chat and workbench mode switching.

For a source checkout, build the sibling Aexus-Aether repository and place its `target/release/aether` on PATH or set `AETHER_EXECUTABLE`. The previous desktop protocol, command reference and release screenshots are available in the `legacy-electron-v1.1.0` tag.

## Quick Start: Download or Build from Source

### Option A — Prebuilt Binary Release (`v1.1.0`)

Download prebuilt archives from **[GitHub Releases](https://github.com/Daijunfan/Aexus-Code/releases)** ([Open VSX](https://open-vsx.org/) pre-configured):
- **macOS (`arm64` / `x64`)**: `Aexus-Code-v1.1.0-darwin-*.dmg` or `.zip` *(for ad-hoc signed builds, run `xattr -dr com.apple.quarantine "/Applications/Aexus Code.app"` on first launch)*.
- **Linux (`x64`)**: `Aexus-Code-v1.1.0-linux-x64.tar.gz`
- **Windows (`x64`)**: `Aexus-Code-v1.1.0-win32-x64.zip`

### Option B — Build from Source

Requires **Node.js `24.x`** (see [`.nvmrc`](.nvmrc)), **`pnpm@12.16.0`**, Python 3, Git, OpenSSH, and platform C++ build tools:

```bash
# 1. Install dependencies & fast-transpile core + extensions/aexus-agents
./scripts/aexus-env.sh pnpm install
./scripts/aexus-env.sh pnpm run build-fast

# 2. Compile & test the standalone IDE chat extension
(cd extensions/aexus-agents && ./../../scripts/aexus-env.sh npm run compile && ./../../scripts/aexus-env.sh npm test)

# 3. Launch from source
./scripts/aexus-env.sh ./scripts/code.sh

# 4. Package for macOS / Linux
ARCH=$(uname -m | sed 's/x86_64/x64/')
./scripts/aexus-env.sh pnpm run gulp "vscode-darwin-${ARCH}"
```

Windows PowerShell:

```powershell
.\scripts\aexus-env.ps1 pnpm install
.\scripts\aexus-env.ps1 pnpm run build-fast
.\scripts\aexus-env.ps1 .\scripts\code.bat
.\scripts\aexus-env.ps1 pnpm run gulp vscode-win32-x64
```

## Documentation & License

- **Architecture, Gallery & Security**: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/gallery.md`](docs/gallery.md) · [`SECURITY.md`](SECURITY.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`CHANGELOG.md`](CHANGELOG.md).
- **License**: Derived from Microsoft [`Code - OSS`](https://github.com/microsoft/vscode) under the **[MIT License](LICENSE.txt)** with all upstream copyright notices preserved.
