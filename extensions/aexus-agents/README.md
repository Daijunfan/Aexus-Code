# Aexus Agent Engines

`aexus-agents` connects standalone Aexus Code chat sessions to your installed Coding Agent CLIs while keeping each engine's native authentication, model configuration, permissions, and conversation transcripts intact:

- **Claude Code** (`claude`): streaming JSON CLI protocol + native JSONL resume and cleanup.
- **Codex** (`codex`): stdio app-server protocol + native thread history and cleanup.
- **Kilo Code** (`kilo`) & **OpenCode** (`opencode`): loopback server / SSE session lifecycle.
- **DeepSeek Harness** (`dsh`): ACP (`--profile acp`) + multi-frame Zstandard `.jsonl.zstd` history.
- **Google Antigravity** (`agy`): ACP (`agy acp`) + native conversation lifecycle.
- **Cline** (`cline`): ACP (`cline --acp`) + provider bridging and native history.
- **Pi** (`pi`): RPC mode (`pi --mode rpc`) + JSONL session lifecycle.

Engineering projects use the independent Aether daemon and its native Chat bridge. The standalone extension supports local and SSH-hosted conversations with each installed engine.

See `resources/NOTICE.md` for icon attributions.
