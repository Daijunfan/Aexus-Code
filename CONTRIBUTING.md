# Contributing to Aexus Code

Thank you for contributing to **Aexus Code**.

For subsystem details and security boundaries, read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`SECURITY.md`](SECURITY.md).

## Working on ADE

Keep [SSH hosts](src/vs/platform/ade/node/adeCloudHostService.ts), worktrees and [standalone chat](extensions/aexus-agents/) usable in both modes.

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
