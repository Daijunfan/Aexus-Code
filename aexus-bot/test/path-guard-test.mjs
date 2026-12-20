import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isInside, resolveSafePath } from '../src/main/fs/path-guard.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-path-guard-'))
const rootA = path.join(tmp, 'ws-a')
const rootB = path.join(tmp, 'ws-b')
const siblingPrefix = path.join(tmp, 'ws-a-evil')
fs.mkdirSync(path.join(rootA, 'sub'), { recursive: true })
fs.mkdirSync(rootB, { recursive: true })
fs.mkdirSync(siblingPrefix, { recursive: true })
fs.writeFileSync(path.join(rootA, 'sub', 'ok.txt'), 'ok')
fs.writeFileSync(path.join(rootB, 'secret.txt'), 'secret')
fs.symlinkSync(rootB, path.join(rootA, 'escape-link'))
fs.symlinkSync(path.join(rootA, 'sub'), path.join(rootA, 'safe-link'))

try {
  // 1. Strict vs allowEqual semantics
  assert.equal(isInside(rootA, rootA), false, 'strict isInside must reject equal path')
  assert.equal(isInside(rootA, rootA, { allowEqual: true }), true, 'allowEqual must accept equal path')
  assert.equal(isInside(rootA, path.join(rootA, 'sub', 'ok.txt')), true)
  assert.equal(isInside(rootA, siblingPrefix), false, 'prefix-collision sibling must be rejected')
  assert.equal(isInside(rootA, path.join(siblingPrefix, 'x.txt')), false)

  // 2. Realpath symlink escape detection
  assert.equal(isInside(rootA, path.join(rootA, 'escape-link'), { realpath: true }), false)
  assert.equal(isInside(rootA, path.join(rootA, 'escape-link', 'secret.txt'), { realpath: true }), false)
  assert.equal(isInside(rootA, path.join(rootA, 'safe-link', 'ok.txt'), { realpath: true }), true)

  // 3. resolveSafePath traversal, NUL, symlink, and non-existent leaf handling
  const canonicalA = fs.realpathSync(rootA)
  assert.equal(resolveSafePath(rootA), canonicalA)
  assert.equal(resolveSafePath(rootA, 'sub/ok.txt'), path.join(canonicalA, 'sub', 'ok.txt'))
  assert.equal(resolveSafePath(rootA, 'sub/future-file.txt'), path.join(canonicalA, 'sub', 'future-file.txt'))
  assert.equal(resolveSafePath(rootA, path.join(rootA, 'sub')), path.join(canonicalA, 'sub'))
  assert.equal(resolveSafePath(rootA, 'safe-link/ok.txt'), path.join(canonicalA, 'sub', 'ok.txt'))

  assert.throws(() => resolveSafePath(rootA, '../ws-b/secret.txt'), /traversal/i)
  assert.throws(() => resolveSafePath(rootA, 'sub/../../ws-b'), /traversal/i)
  assert.throws(() => resolveSafePath(rootA, 'escape-link/secret.txt'), /symlink|boundary/i)
  assert.throws(() => resolveSafePath(rootA, path.join(rootB, 'secret.txt')), /boundary/i)
  assert.throws(() => resolveSafePath(rootA, 'bad\0name'), /NUL/i)

  console.log('PASS path-guard unit tests (strict/equal, prefix collision, symlink escape, traversal, NUL, realpath)')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
