# Contributing to Aexus Code

Thank you for contributing to **Aexus Code** — the open-source lightweight cross-host multi-agent orchestrator (`ADE`) & mirror-symmetric `Code - OSS` IDE (`IDE`).

For subsystem details and security boundaries, read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`SECURITY.md`](SECURITY.md).

## Working on Engineering

In the Aexus-Aether checkout, run `cargo test --workspace` and `cargo build --workspace --release`. The Aether repository owns orchestration, persistent employee sessions, whiteboards, the web client and SSH worktree execution. Its `integrations/aexus-code-bridge` package supplies the desktop bridge and has its own build and tests.

The desktop implementation lives in [the workbench contribution](src/vs/workbench/contrib/ade/browser/aetherEngineeringPane.ts) and [the process launcher](src/vs/platform/ade/node/aetherdLauncher.ts). Keep [SSH host management](src/vs/platform/ade/node/adeCloudHostService.ts), file review, the mode switch and [independent IDE chat](extensions/aexus-agents/) usable on their own. For maintenance of the previous desktop release, see the contributor guide at tag `legacy-electron-v1.1.0`.

## Full Workbench Verification Commands

```bash
# 1. Architecture layers & full client TypeScript check
./scripts/aexus-env.sh npm run valid-layers-check
./scripts/aexus-env.sh npm run typecheck-client

# 2. Extension compile & unit tests
(cd extensions/aexus-agents && ./../../scripts/aexus-env.sh npm run compile && ./../../scripts/aexus-env.sh npm test)

# 3. ESLint zero-warning gate
./scripts/aexus-env.sh npx eslint --max-warnings=0 "src/vs/platform/ade/**/*.ts" "src/vs/workbench/contrib/ade/**/*.ts" "extensions/aexus-agents/src/**/*.ts"

# 4. ADE Node unit tests
./scripts/aexus-env.sh node test/unit/node/index.js --runGlob "vs/platform/ade/test/node/*.test.js"
```
