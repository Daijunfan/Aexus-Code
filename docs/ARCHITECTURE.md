# Aexus Code architecture

Engineering is a client of the standalone Aether daemon. The desktop [engineering pane](../src/vs/workbench/contrib/ade/browser/aetherEngineeringPane.ts) embeds the same web bundle served to Chrome. The [desktop integration](../src/vs/workbench/contrib/ade/browser/aetherWorkbench.ts) connects the web view to native files, terminals and Chat. The [main-process launcher](../src/vs/platform/ade/node/aetherdLauncher.ts) owns process startup and connection reuse.

## Responsibility by component

| Component | Responsibility |
| --- | --- |
| Aether daemon | Program revisions, agent dispatch, persistent sessions, worktrees, Git collaboration and board files |
| Web client | Worktree and summit navigation, two-way program edits, topology, fact DAG and board views |
| Desktop workbench | Project selection, IDE switching, native Chat, repository-aware Diff, terminals and SSH host configuration |
| Standalone IDE chat extension | Independent editor chat with configured coding engines |

The companion Aexus-Aether repository contains the current architecture and API specifications in its `docs/` directory. Use `git show legacy-electron-v1.1.0:docs/ARCHITECTURE.md` for the earlier desktop architecture. The release gallery documents that version.
