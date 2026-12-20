# Aexus Code architecture

The [workspace catalog](../src/vs/workbench/contrib/ade/browser/adeProjectsService.ts) stores folder order and selection in workbench storage. The [sessions panel](../src/vs/workbench/contrib/ade/browser/adeActiveSessionsView.ts) discovers local and remote sessions through the native session service.

## Responsibility by component

| Component | Responsibility |
| --- | --- |
| Desktop workbench | Project selection, IDE switching, native Chat, repository-aware Diff, terminals and SSH host configuration |
| Standalone IDE chat extension | Independent editor chat with configured coding engines |
