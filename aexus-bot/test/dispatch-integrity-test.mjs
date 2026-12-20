import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { COMMANDS, COMMAND_BY_NAME } from '../src/shared/api-registry.ts'
import { registerDomain } from '../src/main/core/dispatch/registry.ts'

const root = path.resolve(import.meta.dirname, '..')
const domainsDir = path.join(root, 'src/main/domains')
const domainFiles = fs.readdirSync(domainsDir).filter((f) => f.endsWith('.ts') && f !== 'index.ts' && f !== 'shared-helpers.ts')

// 1. Verify O(1) COMMAND_BY_NAME map matches COMMANDS 1-to-1 with zero duplicates
assert.equal(COMMAND_BY_NAME.size, COMMANDS.length, 'COMMAND_BY_NAME must match COMMANDS length without duplicates')
for (const cmd of COMMANDS) {
  assert.strictEqual(COMMAND_BY_NAME.get(cmd.name), cmd, `COMMAND_BY_NAME mismatch for ${cmd.name}`)
}

// 2. Verify domain handler keys across all src/main/domains/*.ts have zero duplicates and every key exists in COMMANDS
const seen = new Map()
for (const file of domainFiles) {
  const src = fs.readFileSync(path.join(domainsDir, file), 'utf8')
  for (const [, cmd] of src.matchAll(/^\s*'([a-z][a-z-]*(?:\.[a-z][a-z-]*)?)'\s*:/gm)) {
    assert.ok(!seen.has(cmd), `Duplicate domain handler "${cmd}" in ${file} and ${seen.get(cmd)}`)
    assert.ok(COMMAND_BY_NAME.has(cmd), `Domain handler "${cmd}" in ${file} is not declared in COMMANDS`)
    seen.set(cmd, file)
  }
}
assert.ok(seen.size >= 180, `Expected >=180 domain-registered handlers, got ${seen.size}`)

// 3. Verify runtime registerDomain strictly rejects duplicate registrations
registerDomain({ name: 'test-a', handlers: { '__test.dup': () => 'a' } })
assert.throws(
  () => registerDomain({ name: 'test-b', handlers: { '__test.dup': () => 'b' } }),
  /Duplicate command handler registration/,
)

// 4. Verify zero dynamic `import('./server')` / `import('../server')` back-edges remain in src/main
const mainDir = path.join(root, 'src/main')
const walk = (d) =>
  fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.ts') ? [path.join(d, e.name)] : [],
  )
for (const file of walk(mainDir)) {
  const text = fs.readFileSync(file, 'utf8')
  assert.doesNotMatch(text, /import\(['"]\.\.?\/server['"]\)/, `Forbidden server back-edge in ${path.relative(root, file)}`)
}

console.log(`PASS dispatch-integrity (${seen.size} domain handlers, ${COMMAND_BY_NAME.size} O(1) registry commands, 0 duplicates, 0 server back-edges)`)
