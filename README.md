<p align="center">
  <img src="docs/assets/aexus-logo.png" width="88" alt="Aexus Code Monochrome Logo" />
</p>

<h1 align="center">Aexus Code</h1>

<p align="center">
  <strong>Open-source multi-agent IDE · Code · Nexus · Insight</strong><br/>
</p>

<p align="center">
  <a href="https://github.com/Daijunfan/Aexus-Code/releases"><img src="https://img.shields.io/badge/Release-v1.3.32%20%C2%B7%20macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-0284c7?style=flat-square" alt="Releases v1.3.32" /></a>
  <a href="LICENSE.txt"><img src="https://img.shields.io/badge/License-MIT-0f172a?style=flat-square" alt="MIT License" /></a>
  <a href="https://open-vsx.org/"><img src="https://img.shields.io/badge/Extensions-Open%20VSX-6366f1?style=flat-square" alt="Open VSX Registry" /></a>
  <img src="https://img.shields.io/badge/Views-Code%20%7C%20Nexus%20%7C%20Insight-2563eb?style=flat-square" alt="Code | Nexus | Insight" />
  <img src="https://img.shields.io/badge/Native%20Engines-8%20BYO--CLI%20Agents-059669?style=flat-square" alt="8 Native Coding Agent Engines" />
</p>

<p align="center">
  <strong>English</strong> · <a href="docs/README.zh-CN.md">简体中文</a> · <a href="docs/ARCHITECTURE.md">Architecture</a> · <a href="docs/ADE.md">Build &amp; CLI Guide</a> · <a href="docs/gallery.md">Visual Gallery</a> · <a href="SECURITY.md">Security</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="CONTRIBUTING.md">Contributing</a> · <a href="CODE_OF_CONDUCT.md">Code of Conduct</a>
</p>

<p align="center">
  <img src="docs/screenshots/build-workspace-dark.png" width="100%" alt="Aexus Code Build Mode — Multi-Engine Coding Agent IDE with Nested Left Sidebar and Cross-Page Sessions" />
</p>

## Code, Nexus and Insight

Choose **Code**, **Nexus** or **Insight** from the title bar. Use `Ctrl+Alt+W` / `⌃⌘W` to switch between Code and Nexus. Shortcuts and saved views from Build, Work and Explore still work.

### `Code` — Multi-Engine Coding Agent IDE

- **8 Native BYO-CLI Coding Engines**: First-class adapters for **Google Antigravity**, **Claude Code**, **Codex**, **OpenCode**, **Kilo Code**, **Pi**, **Cline**, and **DeepSeek Harness (DSH)** — preserving each engine's native auth, configs, quota telemetry, and conversation history.
- **Local & SSH Remote Hosts**: Treat every local repository or `aexus-ssh://` remote folder as a unified project with zero-server SSH terminals, remote file editing, and repository-aware Git diffs.
- **Agent-Driven No-Chevron Nested Session Tree**: Switch any project folder in the left `Projects` sidebar between **Show Files** and **Show Sessions** to display clean, chevron-free nested team hierarchies managed by agents and the **`Build` Secretary** — never cluttered by manual drag-and-drop.
- **Zero-Reload Cross-Page Session Management**: Organize workspace pages (`page new / switch / move / project`), monitor live `All` / `Running` / `Idle` sessions in the right `Sessions` sidebar, and coordinate across projects via `aexus-code ade` CLI (`ade.cjs`) and the **`Build` Secretary** in the Sessions sidebar.

### Nexus

Nexus displays the same website as the browser. Start the independent service with `nexus serve --web`. Aexus Code discovers it locally and signs in automatically. A browser can use `http://127.0.0.1:5151` and the token from `nexus web token`.

The CLI, Nexus view and browser share conversations, channels and agent status. Closing the IDE leaves the service running. To use a separate site, set `AEXUS_WORK_URL` to an HTTPS origin and sign in there.

<p align="center">
  <img src="docs/screenshots/work-nexus.png" width="100%" alt="Nexus agent conversations in Aexus Code" />
</p>

See the **[Visual Gallery](docs/gallery.md)** for nested team topology and Light/Dark theme captures, and the **[Build & CLI Guide](docs/ADE.md)** for the full `aexus-code ade` command reference.

## Quick Start: Download or Build from Source

### Option A — Prebuilt Binary Release (`v1.3.32`)

Download prebuilt archives from **[GitHub Releases](https://github.com/Daijunfan/Aexus-Code/releases)** ([Open VSX](https://open-vsx.org/) pre-configured):
- **macOS (`arm64` / `x64`)**: `Aexus-Code-v1.3.32-darwin-*.dmg` or `.zip` *(for ad-hoc signed builds, run `xattr -dr com.apple.quarantine "/Applications/Aexus Code.app"` on first launch)*.
- **Linux (`x64`)**: `Aexus-Code-v1.3.32-linux-x64.tar.gz`
- **Windows (`x64`)**: `Aexus-Code-v1.3.32-win32-x64.zip`

### Option B — Build from Source

Requires **Node.js `24.x`** (see [`.nvmrc`](.nvmrc)), **`pnpm@12.16.0`**, Python 3, Git, OpenSSH, and platform C++ build tools:

```bash
# 1. Install dependencies & fast-transpile core + extensions/aexus-agents
./scripts/aexus-env.sh pnpm install
./scripts/aexus-env.sh pnpm run transpile-client
./scripts/aexus-env.sh node extensions/aexus-agents/esbuild.mts

# 2. Run ADE & extension tests
./scripts/aexus-env.sh node --test --experimental-strip-types extensions/aexus-agents/test/*.test.*

# 3. Launch from source
./scripts/aexus-env.sh ./scripts/code.sh

# 4. Package for macOS / Linux (or hot-update /Applications/Aexus Code.app on macOS)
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

- **Guides & Community**: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/ADE.md`](docs/ADE.md) · [`docs/gallery.md`](docs/gallery.md) · [`SECURITY.md`](SECURITY.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) · [`CHANGELOG.md`](CHANGELOG.md).
- **License**: Derived from Microsoft [`Code - OSS`](https://github.com/microsoft/vscode) under the **[MIT License](LICENSE.txt)** with all upstream copyright notices preserved.
