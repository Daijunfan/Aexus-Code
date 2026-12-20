// Commercial-grade 120Hz Smoothness Benchmark & Hard-Gate E2E Suite
// Covers:
// 1. Static source & CSS architecture hard gates (spellcheck: false, non-blocking before-input-event,
//    grok-native.js 120Hz unlock, zero scroll/canvas Skia blur readbacks, zero rest-state .mn-node
//    will-change: transform, zero fixed-trapping isolation/contain on active views).
// 2. Main-process real-scale (~8.9MB rich transcript + 240-employee directory state cache) throughput,
//    5-step incremental saveTranscript < 40ms main-thread budget, synchronous read-after-write parity,
//    immediate deleteTranscript pending-write cancellation (zero zombie files), and explicit flush durability.
// 3. Headless Electron + CDP Performance.getMetrics 120Hz view-switch round-trip (Bots -> Library -> Mission -> Bots,
//    each leg < 35ms main-thread Layout+RecalcStyle+Script with preserved LayoutTree) & prewarmed Cmd/Ctrl+K latency.
// Strictly runs hidden (AEXUS_BOT_HIDDEN=1) with all temporary state isolated under /tmp and removed in finally.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { _electron as electron, expect } from '@playwright/test'
import { buildSync } from 'esbuild'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import { fixtureCore } from './fixtures/headless-core.mjs'

process.env.AEXUS_BOT_HIDDEN = '1'
process.env.AEXUS_BOT_FORCE_HIDDEN = '1'
if (fs.existsSync('/tmp')) {
  process.env.TMPDIR = '/tmp'
}

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'

// Strictly create all temporary directories under /tmp and clean up in finally
fs.mkdirSync('/tmp', { recursive: true })
const scratch = fs.realpathSync(fs.mkdtempSync('/tmp/aexus-120hz-smoothness-'))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(scratch, 'node_modules'), 'dir')

const checks = []
const pageErrors = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [${checks.length}]: ${label}`)
}

const roundMs = (val) => Number(Number(val).toFixed(3))
const median = (arr) => {
  if (!arr.length) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? roundMs((sorted[mid - 1] + sorted[mid]) / 2) : roundMs(sorted[mid])
}

/**
 * Strip JS/TS single-line and block comments while preserving string/template literals and line breaks.
 */
function stripJsComments(source) {
  let out = ''
  let i = 0
  const len = source.length
  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < len) {
        const c = source[i]
        out += c
        if (c === '\\' && i + 1 < len) {
          out += source[i + 1]
          i += 2
          continue
        }
        i++
        if (c === quote) break
      }
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < len && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Strip CSS block comments while preserving strings and line numbers.
 */
function stripCssComments(css) {
  let out = ''
  let i = 0
  const len = css.length
  while (i < len) {
    const ch = css[i]
    if (ch === "'" || ch === '"') {
      const q = ch
      out += ch
      i++
      while (i < len) {
        const c = css[i]
        out += c
        if (c === '\\' && i + 1 < len) {
          out += css[i + 1]
          i += 2
          continue
        }
        i++
        if (c === q) break
      }
      continue
    }
    if (ch === '/' && css[i + 1] === '*') {
      i += 2
      while (i < len && !(css[i] === '*' && css[i + 1] === '/')) {
        out += css[i] === '\n' ? '\n' : ' '
        i++
      }
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

function splitTopLevel(input, delimiter) {
  const parts = []
  let cur = ''
  let paren = 0
  let bracket = 0
  let quote = ''
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && i + 1 < input.length) {
        cur += input[++i]
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '(') paren++
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket++
    else if (ch === ']') bracket = Math.max(0, bracket - 1)

    if (ch === delimiter && paren === 0 && bracket === 0) {
      if (cur.trim()) parts.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

function extractSubjectCompoundSelector(selector) {
  let lastCombinatorIdx = -1
  let paren = 0
  let bracket = 0
  let quote = ''
  const s = selector.trim()
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '(') paren++
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket++
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (
      paren === 0 &&
      bracket === 0 &&
      (ch === ' ' || ch === '\t' || ch === '\n' || ch === '>' || ch === '+' || ch === '~')
    ) {
      lastCombinatorIdx = i
    }
  }
  return s.slice(lastCombinatorIdx + 1).trim()
}

/**
 * Recursively parse CSS style rules (descending into @media/@supports/@layer/@container and & nesting, skipping @keyframes).
 */
function parseCssRules(rawCss, fileRel) {
  const clean = stripCssComments(rawCss)
  const rules = []

  function walkBlock(text, parentSelectors = null) {
    let i = 0
    const n = text.length
    const looseDecls = []

    while (i < n) {
      while (i < n && /\s/.test(text[i])) i++
      if (i >= n) break

      const headerStart = i
      let paren = 0
      let bracket = 0
      let quote = ''
      while (i < n) {
        const ch = text[i]
        if (quote) {
          if (ch === '\\') i++
          else if (ch === quote) quote = ''
          i++
          continue
        }
        if (ch === "'" || ch === '"') {
          quote = ch
          i++
          continue
        }
        if (ch === '(') paren++
        else if (ch === ')') paren = Math.max(0, paren - 1)
        else if (ch === '[') bracket++
        else if (ch === ']') bracket = Math.max(0, bracket - 1)
        else if (paren === 0 && bracket === 0 && (ch === '{' || ch === ';')) {
          break
        }
        i++
      }

      if (i >= n) {
        const tail = text.slice(headerStart).trim()
        if (parentSelectors && tail.includes(':')) looseDecls.push(tail)
        break
      }

      if (text[i] === ';') {
        const stmt = text.slice(headerStart, i).trim()
        if (parentSelectors && stmt && !stmt.startsWith('@') && stmt.includes(':')) {
          looseDecls.push(stmt)
        }
        i++
        continue
      }

      const header = text.slice(headerStart, i).trim()
      i++ // skip '{'
      const bodyStart = i
      let depth = 1
      quote = ''
      while (i < n && depth > 0) {
        const ch = text[i]
        if (quote) {
          if (ch === '\\') i++
          else if (ch === quote) quote = ''
          i++
          continue
        }
        if (ch === "'" || ch === '"') {
          quote = ch
          i++
          continue
        }
        if (ch === '{') depth++
        else if (ch === '}') depth--
        i++
      }
      const body = text.slice(bodyStart, Math.max(bodyStart, i - 1))

      if (/^@(?:-webkit-)?keyframes\b/i.test(header) || /^@(?:font-face|property|page)\b/i.test(header)) {
        continue
      }
      if (/^@(?:media|supports|layer|container|scope)\b/i.test(header)) {
        walkBlock(body, parentSelectors)
        continue
      }
      if (header.startsWith('@')) {
        continue
      }

      const rawSelectors = splitTopLevel(header, ',')
      const resolvedSelectors = parentSelectors
        ? parentSelectors.flatMap((p) =>
            rawSelectors.map((r) => (r.includes('&') ? r.replace(/&/g, p) : `${p} ${r}`)),
          )
        : rawSelectors

      walkBlock(body, resolvedSelectors)
    }

    if (parentSelectors && looseDecls.length > 0) {
      const declarations = []
      for (const rawDecl of looseDecls) {
        const colonIdx = rawDecl.indexOf(':')
        if (colonIdx <= 0) continue
        const prop = rawDecl.slice(0, colonIdx).trim().toLowerCase()
        const value = rawDecl
          .slice(colonIdx + 1)
          .replace(/!important\s*$/i, '')
          .trim()
        declarations.push({ prop, value })
      }
      if (declarations.length > 0) {
        rules.push({ file: fileRel, selectors: parentSelectors, declarations })
      }
    }
  }

  walkBlock(clean, null)
  return rules
}

function collectCssFiles(dir) {
  const out = []
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...collectCssFiles(full))
    else if (ent.isFile() && ent.name.endsWith('.css')) out.push(full)
  }
  return out.sort()
}

let app = null
let cdp = null
let f = null
let page = null

async function stopApp() {
  if (cdp) {
    await cdp.detach().catch(() => {})
    cdp = null
  }
  if (!app) return
  const proc = app.process?.()
  await app
    .evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows()) {
        w.webContents.forcefullyCrashRenderer()
      }
    })
    .catch(() => {})
  await Promise.race([
    app.close().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ])
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill('SIGKILL')
    } catch {}
  }
  app = null
}

const report = {
  suite: 'commercial-120hz-smoothness-e2e',
  passed: false,
  hiddenWindowsVerified: false,
  paidModelCalls: 0,
  productionDataUsed: false,
  totalChecks: 0,
  staticGates: {},
  mainProcessBenchmark: {},
  renderer120HzBenchmark: {},
}

try {
  // ===========================================================================
  // 1. Source & Build Configuration Hard-Gate Assertions
  // ===========================================================================
  {
    // 1a. src/main/index.ts: explicit spellcheck: false & zero dual blocking before-input-event listeners
    const mainIndexPath = path.join(root, 'src/main/index.ts')
    const mainIndexRaw = fs.readFileSync(mainIndexPath, 'utf8')
    const mainIndexClean = stripJsComments(mainIndexRaw)

    assert.match(
      mainIndexClean,
      /\bspellcheck\s*:\s*false\b/,
      'src/main/index.ts must explicitly set spellcheck: false in webPreferences',
    )

    const beforeInputMatches = [...mainIndexClean.matchAll(/['"`]before-input-event['"`]/g)]
    assert.ok(
      beforeInputMatches.length <= 1,
      `src/main/index.ts must not register dual before-input-event listeners; found ${beforeInputMatches.length}`,
    )

    let beforeInputNonBlocking = true
    if (beforeInputMatches.length === 1) {
      const idx = beforeInputMatches[0].index ?? 0
      const handlerWindow = mainIndexClean.slice(idx, idx + 1800)
      if (/\b(?:readFileSync|writeFileSync|statSync|execSync|spawnSync|execFileSync)\s*\(/.test(handlerWindow)) {
        beforeInputNonBlocking = false
      }
      assert.equal(
        beforeInputNonBlocking,
        true,
        'Single before-input-event listener in src/main/index.ts must never invoke synchronous I/O on keystrokes',
      )
    }

    // 1b. src/renderer/src/assets/bots/grok-native.js: frame rate cap unlocked to 120Hz
    const grokNativePath = path.join(root, 'src/renderer/src/assets/bots/grok-native.js')
    const grokRaw = fs.readFileSync(grokNativePath, 'utf8')
    const grokClean = stripJsComments(grokRaw)

    assert.match(
      grokClean,
      /\b120\b/,
      'src/renderer/src/assets/bots/grok-native.js must unlock frame rate cap to 120',
    )
    assert.equal(
      /\b(?:max_?fps|target_?fps|fps_?cap|fps_?limit)\s*[:=]\s*(?:24|30|60)\b/i.test(grokClean),
      false,
      'grok-native.js must not retain a 24/30/60 FPS cap assignment',
    )
    const grokMatchedLine =
      grokClean
        .split('\n')
        .map((l) => l.trim())
        .find((l) => /\b120\b/.test(l)) ?? '120'

    // 1c. src/renderer/src/styles/: zero Skia offscreen blur readbacks on scroll/canvas floating chrome,
    //     zero rest-state will-change: transform on .mn-node, and zero isolation: isolate or active-state
    //     contain: layout/paint/strict/content on .library-view / .mission-view / .message-view
    const stylesDir = path.join(root, 'src/renderer/src/styles')
    const cssFiles = collectCssFiles(stylesDir)
    assert.ok(cssFiles.length > 0, 'Expected CSS files under src/renderer/src/styles/')

    const allRules = cssFiles.flatMap((file) => parseCssRules(fs.readFileSync(file, 'utf8'), path.relative(root, file)))

    const scrollCanvasFloatingSelectorRe =
      /\.(?:mn-(?:node|canvas|minimap|toolbar|controls|zoom|hud|floating|pill)|nsp-(?:toolbar|floating|margin-note-pill|zoom)|mission-graph-(?:node|controls|toolbar|hud|minimap)|(?:message|group|channel)-(?:scroll-date|date-pill|jump|floating)|scroll-(?:date|to-bottom|jump))\b/i
    const backdropBlurViolations = []
    const mnNodeWillChangeViolations = []
    const activeViewTrapViolations = []

    const inactiveQualifierRe =
      /\[hidden\]|\[inert\]|data-view-frozen|aria-hidden\s*=\s*["']?true|\.is-hidden\b|\.hidden\b|\.is-inactive\b|\.inactive\b|data-active\s*=\s*["']?false|:not\(/i
    const transientDragQualifierRe = /:active\b|:hover\b|:focus|drag|panning|grabbing|moving|animat/i

    for (const rule of allRules) {
      const hasBackdropBlur = rule.declarations.some(
        (d) =>
          (d.prop === 'backdrop-filter' || d.prop === '-webkit-backdrop-filter') &&
          /\bblur\s*\(/i.test(d.value) &&
          d.value.toLowerCase() !== 'none',
      )
      const hasWillChangeTransform = rule.declarations.some(
        (d) => d.prop === 'will-change' && /\btransform\b/i.test(d.value),
      )
      const hasIsolationIsolate = rule.declarations.some(
        (d) => d.prop === 'isolation' && /\bisolate\b/i.test(d.value),
      )
      const trappingContainDecl = rule.declarations.find(
        (d) => d.prop === 'contain' && /\b(?:layout|paint|strict|content)\b/i.test(d.value),
      )

      for (const sel of rule.selectors) {
        const subject = extractSubjectCompoundSelector(sel)

        if (hasBackdropBlur && scrollCanvasFloatingSelectorRe.test(subject)) {
          backdropBlurViolations.push(`${rule.file} -> ${sel}`)
        }

        if (hasWillChangeTransform && /\.mn-node\b/.test(subject) && !transientDragQualifierRe.test(sel)) {
          mnNodeWillChangeViolations.push(`${rule.file} -> ${sel}`)
        }

        if (
          (hasIsolationIsolate || trappingContainDecl) &&
          /\.(?:library-view|mission-view|message-view)\b/.test(subject) &&
          !inactiveQualifierRe.test(sel)
        ) {
          const reason = hasIsolationIsolate ? 'isolation: isolate' : `contain: ${trappingContainDecl.value}`
          activeViewTrapViolations.push(`${rule.file} -> ${sel} (${reason})`)
        }
      }
    }

    assert.deepEqual(
      backdropBlurViolations,
      [],
      `Scroll/canvas floating styles must not use backdrop-filter: blur (Skia readback): ${backdropBlurViolations.join('; ')}`,
    )
    assert.deepEqual(
      mnNodeWillChangeViolations,
      [],
      `.mn-node must not carry rest-state will-change: transform: ${mnNodeWillChangeViolations.join('; ')}`,
    )
    assert.deepEqual(
      activeViewTrapViolations,
      [],
      `Active .library-view / .mission-view / .message-view must not set fixed-trapping isolation/contain: ${activeViewTrapViolations.join('; ')}`,
    )

    report.staticGates = {
      mainSpellcheckFalse: true,
      mainBeforeInputEventListeners: beforeInputMatches.length,
      mainBeforeInputNonBlocking: beforeInputNonBlocking,
      grokNative120HzUnlocked: true,
      grokNativeMatchedLine: grokMatchedLine.slice(0, 140),
      outMainBuilt: fs.existsSync(path.join(root, 'out/main/index.js')),
      cssFilesScanned: cssFiles.length,
      cssRulesInspected: allRules.length,
      cssBackdropBlurViolations: backdropBlurViolations.length,
      mnNodeRestWillChangeTransformViolations: mnNodeWillChangeViolations.length,
      activeViewContainmentOrIsolationViolations: activeViewTrapViolations.length,
    }
    pass(
      `Static hard gates verified (spellcheck:false, before-input-event=${beforeInputMatches.length}, grok-native 120Hz, ${cssFiles.length} CSS files clean)`,
    )
  }

  // ===========================================================================
  // 2. Main-Process Real-Scale (~8.9MB Transcript + Directory Cache) Benchmark
  // ===========================================================================
  {
    const mainBenchBundle = path.join(scratch, 'main-120hz-bench.cjs')
    buildSync({
      stdin: {
        contents: `
          import * as transcriptsNamespace from './src/main/transcripts';
          export { transcriptsNamespace };
          export { readStore, readStoreReadOnly, storePath } from './src/main/store';
          export { visibleEmployees, operatorContext, withCaller } from './src/main/authorization';
          export { handleRequest } from './src/main/server';
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: mainBenchBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      external: ['electron'],
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    const benchHome = path.join(scratch, 'main-bench-home')
    const benchWork = path.join(scratch, 'main-bench-work')
    const benchShared = path.join(scratch, 'main-bench-shared')
    const benchProjects = path.join(scratch, 'main-bench-projects')
    fs.mkdirSync(path.join(benchHome, 'transcripts'), { recursive: true })
    fs.mkdirSync(benchWork, { recursive: true })
    fs.mkdirSync(benchShared, { recursive: true })
    fs.mkdirSync(benchProjects, { recursive: true })

    const benchRunnerPath = path.join(scratch, 'run-main-120hz-bench.cjs')
    fs.writeFileSync(
      benchRunnerPath,
      `
      'use strict';
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { performance } = require('node:perf_hooks');

      const home = ${JSON.stringify(benchHome)};
      const workDir = ${JSON.stringify(benchWork)};
      const mod = require(${JSON.stringify(mainBenchBundle)});
      const tx = mod.transcriptsNamespace;
      const { readStoreReadOnly, storePath, visibleEmployees, operatorContext, withCaller, handleRequest } = mod;

      function swallowIfPromise(val) {
        if (val && typeof val.catch === 'function') val.catch(() => {});
        return val;
      }

      function resolveFlushFn() {
        const preferred = [
          'flushTranscripts',
          'flushAllTranscripts',
          'flushPendingTranscripts',
          'flushTranscriptWrites',
          'flushPendingWrites',
          'flushPending',
          'drainTranscripts',
          'drainTranscriptWrites',
          'drainPendingWrites',
          'closeTranscripts',
          'shutdownTranscripts',
          'flushAll',
          'flush',
          'drain',
        ];
        for (const name of preferred) {
          if (typeof tx[name] === 'function') return { name, fn: () => tx[name]() };
        }
        const regexHit = Object.keys(tx).find(
          (k) => typeof tx[k] === 'function' && /^(?:flush|drain|close|shutdown|waitFor|settle)/i.test(k),
        );
        if (regexHit) {
          return {
            name: regexHit,
            fn: async (cardId, sessionId) => {
              if (tx[regexHit].length >= 1 && cardId) {
                await tx[regexHit](cardId);
                if (sessionId) await tx[regexHit](sessionId);
              } else {
                await tx[regexHit]();
              }
            },
          };
        }
        return null;
      }

      (async () => {
        // Seed 240-employee directory store in isolated HOME
        const primaryCardId = 'bench_card_89mb';
        const deleteCardId = 'bench_card_delete_race';
        const sessions = Array.from({ length: 240 }, (_, i) => {
          const id = i === 0 ? primaryCardId : i === 1 ? deleteCardId : 'emp_' + i;
          const cwd = path.join(workDir, id);
          if (i < 6) fs.mkdirSync(cwd, { recursive: true });
          return {
            id,
            title: 'Specialist ' + String(i).padStart(3, '0'),
            engine: i % 2 === 0 ? 'codex' : 'claude',
            kind: 'worker',
            workspaceMode: 'local',
            cwd,
            managementRole: i === 2 ? 'secretary' : i % 20 === 0 ? 'manager' : 'employee',
            initialization: { status: 'ready' },
            createdAt: 1700000000000 + i,
          };
        });
        fs.writeFileSync(
          storePath(),
          JSON.stringify({
            revision: 1,
            fullAccessDefaultApplied: true,
            access: { version: 2, revision: 1, globalManagerIds: [], relations: [] },
            sessions,
            preferences: { theme: 'black', language: 'zh-CN' },
          }),
        );

        // Construct deterministic ~8.5-9.0MB (~8.94MB decimal / ~8.53MiB binary) multi-turn rich code transcript
        const codeBlock = [
          '\`\`\`typescript',
          'export interface FrameBudget120Hz {',
          '  readonly frameIntervalMs: 8.333;',
          '  readonly compositorOnly: true;',
          '  samples: Float64Array;',
          '}',
          'export function evaluateSpring(position: number, velocity: number, dt: number): [number, number] {',
          '  const stiffness = 420, damping = 32;',
          '  const force = -stiffness * position - damping * velocity;',
          '  const nextVel = velocity + force * dt;',
          '  return [position + nextVel * dt, nextVel];',
          '}',
          '\`\`\`',
        ].join('\\n');
        const richProse =
          '120Hz commercial smoothness requires non-blocking async transcript persistence, O(1) directory state snapshots, and compositor-only view transitions. '.repeat(
            26,
          );
        const toolDump =
          '[bench] verified frame budget 8.33ms | Layout=0.00ms | RecalcStyle=0.42ms | Composite=0.31ms\\n'.repeat(48);
        const mdTable =
          '| Metric | Pre-Refactor | Target |\\n| --- | --- | --- |\\n| 5x Save Transcript | 187.7ms | < 40ms |\\n| View Switch | 54~228.1ms | < 35ms |\\n';

        const initialItems = [];
        let turnIdx = 0;
        const targetMinBytes = Math.ceil(8.52 * 1024 * 1024); // ~8,933,868 bytes (8.93 MB / 8.52 MiB)
        let currentApproxBytes = 2;
        while (currentApproxBytes < targetMinBytes) {
          const uItem = {
            role: 'user',
            id: 'turn-u-' + turnIdx,
            createdAt: 1700000000000 + turnIdx * 2000,
            text: 'Audit pass #' + turnIdx + ': verify async coalesced transcript pipeline.\\n' + richProse.slice(0, 640),
          };
          const aItem = {
            role: 'assistant',
            id: 'turn-a-' + turnIdx,
            createdAt: 1700000000000 + turnIdx * 2000 + 1000,
            blocks: [
              { kind: 'thinking', id: 'th-' + turnIdx, text: richProse, done: true },
              {
                kind: 'tool',
                id: 'tl-' + turnIdx,
                name: 'Bash',
                input: { command: 'node --check src/main/transcripts.ts' },
                result: toolDump,
                running: false,
              },
              {
                kind: 'text',
                id: 'tx-' + turnIdx,
                text: '### Pass #' + turnIdx + ' Report\\n' + richProse + '\\n' + codeBlock + '\\n' + mdTable,
              },
            ],
          };
          initialItems.push(uItem, aItem);
          currentApproxBytes += Buffer.byteLength(JSON.stringify(uItem), 'utf8') + Buffer.byteLength(JSON.stringify(aItem), 'utf8') + 2;
          turnIdx++;
        }

        const initialRawJson = JSON.stringify(initialItems);
        const payloadBytes = Buffer.byteLength(initialRawJson, 'utf8');
        assert.ok(
          payloadBytes >= 8.5 * 1000 * 1000 && payloadBytes <= 9.05 * 1024 * 1024,
          'Transcript payload must be ~8.5-9.0MB, got ' + payloadBytes + ' bytes',
        );

        const primaryTranscriptFile = path.join(home, 'transcripts', primaryCardId + '.json');
        const deleteTranscriptFile = path.join(home, 'transcripts', deleteCardId + '.json');
        fs.writeFileSync(primaryTranscriptFile, initialRawJson);
        fs.writeFileSync(deleteTranscriptFile, initialRawJson);

        const flushEntry = resolveFlushFn();
        assert.ok(
          flushEntry,
          'src/main/transcripts.ts must export an explicit flush/drain function; exports: ' + Object.keys(tx).join(', '),
        );

        const liveSess = 'sess_primary_89mb';
        tx.restoreTranscript(liveSess, primaryCardId, 'codex');
        assert.equal(tx.transcriptItems(liveSess).length, initialItems.length, 'Hydrated transcript must retain all seeded turns');

        // 2a. Single saveTranscript main-thread blocking measurement on ~8.9MB transcript
        tx.recordUser(
          liveSess,
          'Single incremental prompt on 8.9MB history',
          [],
          undefined,
          { kind: 'operator' },
          [],
          'task-single-89mb',
        );
        const tSingle0 = performance.now();
        const singleSaveRet = swallowIfPromise(tx.saveTranscript(liveSess));
        const singleSaveMainThreadMs = performance.now() - tSingle0;
        await flushEntry.fn(primaryCardId, liveSess);
        if (singleSaveRet && typeof singleSaveRet.then === 'function') await singleSaveRet.catch(() => {});

        // 2b. 5 consecutive streaming incremental saveTranscript calls (< 40ms total main-thread blocking!)
        const streamBlockId = 'stream-block-120hz-final';
        let accStream = '## Real-time 120Hz Token Stream\\n';
        const burstSamplesMs = [];
        let lastBurstRet = null;
        const tBurstAll0 = performance.now();
        for (let step = 1; step <= 5; step++) {
          accStream += '\\n- Incremental frame #' + step + ': marker=STREAM_SYNC_LATEST_V' + step + ' (' + 'x'.repeat(256) + ')';
          tx.recordAgent(liveSess, { kind: 'text', id: streamBlockId, text: accStream });
          const s0 = performance.now();
          lastBurstRet = swallowIfPromise(tx.saveTranscript(liveSess));
          burstSamplesMs.push(performance.now() - s0);
        }
        const burstRecordPlusSaveMs = performance.now() - tBurstAll0;
        const burstSaveOnlyTotalMs = burstSamplesMs.reduce((sum, v) => sum + v, 0);

        assert.ok(
          burstSaveOnlyTotalMs < 40,
          '5 consecutive saveTranscript calls must block main thread < 40ms (pre-refactor: 187.7ms), got ' +
            burstSaveOnlyTotalMs.toFixed(3) +
            'ms',
        );

        // 2c. Immediate synchronous read-after-write consistency (BEFORE flush completes!)
        const syncLiveItems = tx.transcriptItems(liveSess);
        const syncLiveTailText = JSON.stringify(syncLiveItems.at(-1));
        assert.ok(
          syncLiveTailText.includes('STREAM_SYNC_LATEST_V5'),
          'Live transcriptItems() must synchronously reflect the 5th incremental save immediately',
        );

        // Evict live session handle while async write is still pending and immediately re-open by cardId
        tx.forget(liveSess);
        const reopenedSyncSess = 'sess_reopened_before_flush';
        tx.restoreTranscript(reopenedSyncSess, primaryCardId, 'codex');
        const reopenedSyncItems = tx.transcriptItems(reopenedSyncSess);
        assert.equal(reopenedSyncItems.length, initialItems.length + 2);
        assert.ok(
          JSON.stringify(reopenedSyncItems.at(-1)).includes('STREAM_SYNC_LATEST_V5'),
          'Cold restoreTranscript() after forget() must synchronously read 100% latest unflushed transcript from in-memory pending cache',
        );

        const rpcSyncTranscript = await withCaller(operatorContext(), () =>
          handleRequest({ cmd: 'session.transcript', args: { employee: primaryCardId, limit: 2 } }, operatorContext()),
        );
        assert.ok(
          JSON.stringify(rpcSyncTranscript.items).includes('STREAM_SYNC_LATEST_V5'),
          'session.transcript RPC must synchronously return 100% latest content before disk flush settles',
        );

        // 2d. deleteTranscript immediately cancels pending async write & leaves zero zombie files
        const delSess = 'sess_delete_race_89mb';
        tx.restoreTranscript(delSess, deleteCardId, 'codex');
        tx.recordUser(delSess, 'Pending write that must be cancelled immediately upon deleteTranscript');
        swallowIfPromise(tx.saveTranscript(delSess));
        tx.recordAgent(delSess, { kind: 'text', id: 'del-stream', text: 'ZOMBIE_MUST_NEVER_HIT_DISK' });
        swallowIfPromise(tx.saveTranscript(delSess));
        tx.forget(delSess);
        swallowIfPromise(tx.deleteTranscript(deleteCardId));

        // 2e. Explicit flush / shutdown drain -> verify durable JSON on disk & zero resurrected zombie files
        const tFlush0 = performance.now();
        await flushEntry.fn(primaryCardId, reopenedSyncSess);
        if (lastBurstRet && typeof lastBurstRet.then === 'function') await lastBurstRet.catch(() => {});
        const explicitFlushDrainMs = performance.now() - tFlush0;

        const flushedRaw = fs.readFileSync(primaryTranscriptFile, 'utf8');
        const flushedParsed = JSON.parse(flushedRaw);
        assert.equal(Array.isArray(flushedParsed), true);
        assert.equal(flushedParsed.length, initialItems.length + 2, 'Flushed disk JSON must contain all turns');
        assert.ok(
          JSON.stringify(flushedParsed.at(-1)).includes('STREAM_SYNC_LATEST_V5'),
          'Flushed disk JSON must durably contain the 5th streaming delta',
        );

        // Wait 100ms past any debounce/IO window to prove deleted transcript never resurrects
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(
          fs.existsSync(deleteTranscriptFile),
          false,
          'deleteTranscript must cancel pending async writes so deleted card JSON never resurrects',
        );
        const transcriptDirResidual = fs
          .readdirSync(path.join(home, 'transcripts'))
          .filter((name) => name.includes(deleteCardId) || name.endsWith('.tmp') || name.endsWith('.next'));
        assert.deepEqual(
          transcriptDirResidual,
          [],
          'Zero zombie or temporary scratch files may remain in transcripts/: ' + transcriptDirResidual.join(', '),
        );
        tx.restoreTranscript('sess_verify_deleted', deleteCardId, 'codex');
        assert.equal(tx.transcriptItems('sess_verify_deleted').length, 0);
        tx.forget('sess_verify_deleted');
        tx.forget(reopenedSyncSess);

        // 2f. 240-Employee Directory & Store Cache Throughput Verification
        for (let i = 0; i < 40; i++) {
          readStoreReadOnly();
          visibleEmployees({ kind: 'agent', employeeId: 'emp_20' });
        }
        const origReadFileSync = fs.readFileSync;
        let redundantDiskReads = 0;
        const watchedStorePath = storePath();
        fs.readFileSync = function (...args) {
          if (String(args[0]) === watchedStorePath) redundantDiskReads++;
          return origReadFileSync.apply(this, args);
        };
        const roSamples = [];
        const visSamples = [];
        const storeIterations = 500;
        try {
          for (let i = 0; i < storeIterations; i++) {
            const s0 = performance.now();
            const snap = readStoreReadOnly();
            roSamples.push(performance.now() - s0);
            assert.equal(snap.sessions.length, 240);
          }
          for (let i = 0; i < 100; i++) {
            const s0 = performance.now();
            const vis = visibleEmployees({ kind: 'agent', employeeId: 'emp_20' });
            visSamples.push(performance.now() - s0);
            assert.ok(vis.length > 200);
          }
        } finally {
          fs.readFileSync = origReadFileSync;
        }
        assert.equal(redundantDiskReads, 0, 'Unchanged directory/store state must incur 0 redundant disk reads');
        roSamples.sort((a, b) => a - b);
        visSamples.sort((a, b) => a - b);
        const roTotalMs = roSamples.reduce((a, b) => a + b, 0);

        console.log(
          JSON.stringify({
            transcriptPayloadBytes: payloadBytes,
            transcriptPayloadMB: Number((payloadBytes / 1e6).toFixed(3)),
            transcriptPayloadMiB: Number((payloadBytes / (1024 * 1024)).toFixed(3)),
            transcriptTurnCount: flushedParsed.length,
            singleSaveMainThreadMs: Number(singleSaveMainThreadMs.toFixed(3)),
            incremental5BurstSamplesMs: burstSamplesMs.map((v) => Number(v.toFixed(3))),
            incremental5BurstMainThreadTotalMs: Number(burstSaveOnlyTotalMs.toFixed(3)),
            incremental5BurstRecordPlusSaveMs: Number(burstRecordPlusSaveMs.toFixed(3)),
            thresholdMax5BurstMs: 40,
            preRefactorBaseline5BurstMs: 187.7,
            syncReadAfterWriteConsistent: true,
            deleteCancelsPendingWriteZeroZombies: true,
            flushExportUsed: flushEntry.name,
            explicitFlushDrainMs: Number(explicitFlushDrainMs.toFixed(3)),
            flushedDiskJsonValid: true,
            flushedDiskBytes: Buffer.byteLength(flushedRaw, 'utf8'),
            directoryStateCache: {
              employees: 240,
              iterations: storeIterations,
              readStoreReadOnlyMedianMs: Number(roSamples[Math.floor(roSamples.length * 0.5)].toFixed(4)),
              readStoreReadOnlyP95Ms: Number(roSamples[Math.floor(roSamples.length * 0.95)].toFixed(4)),
              readStoreReadOnlyOpsPerSec: Math.round((storeIterations / Math.max(0.001, roTotalMs)) * 1000),
              visibleEmployeesMedianMs: Number(visSamples[Math.floor(visSamples.length * 0.5)].toFixed(4)),
              redundantDiskReads,
            },
          }),
        );
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
      `,
    )

    const benchProc = spawnSync(process.execPath, [benchRunnerPath], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HIDDEN: '1',
        AEXUS_BOT_FORCE_HIDDEN: '1',
        AEXUS_BOT_HOME: benchHome,
        AEXUS_BOT_WORKSPACES: benchWork,
        AEXUS_BOT_EMPLOYEE_WORKSPACES: benchWork,
        AEXUS_BOT_SHARED_DIR: benchShared,
        AEXUS_BOT_PROJECTS: benchProjects,
        AEXUS_BOT_PACKAGE_ROOT: root,
      },
    })
    assert.equal(
      benchProc.status,
      0,
      `Main-process ~8.9MB transcript benchmark failed:\n${benchProc.stderr || benchProc.stdout}`,
    )
    const lastJsonLine = benchProc.stdout
      .trim()
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('{') && l.endsWith('}'))
      .at(-1)
    assert.ok(lastJsonLine, `Expected JSON output from main benchmark, got:\n${benchProc.stdout}`)
    const mainMetrics = JSON.parse(lastJsonLine)
    report.mainProcessBenchmark = mainMetrics
    pass(
      `Main-process ~${mainMetrics.transcriptPayloadMB}MB transcript benchmark passed: single=${mainMetrics.singleSaveMainThreadMs}ms, 5x-burst=${mainMetrics.incremental5BurstMainThreadTotalMs}ms (< 40ms vs 187.7ms baseline), sync read-after-write & delete-cancel verified`,
    )
  }

  // ===========================================================================
  // 3. Headless Electron + CDP 120Hz Frame Timing & Keep-Alive E2E Benchmark
  // ===========================================================================
  {
    const e2eRoot = path.join(scratch, 'e2e-state')
    const e2eHome = path.join(e2eRoot, 'home')
    fs.mkdirSync(e2eHome, { recursive: true })

    const application = process.env.AEXUS_BOT_TEST_APP
    f = await fixtureCore({
      AEXUS_BOT_HIDDEN: '1',
      AEXUS_BOT_FORCE_HIDDEN: '1',
      AEXUS_BOT_HOME: e2eHome,
      AEXUS_BOT_SHARED_DIR: path.join(e2eRoot, 'shared'),
      AEXUS_BOT_PROJECTS: path.join(e2eRoot, 'projects'),
      AEXUS_BOT_EMPLOYEE_WORKSPACES: path.join(e2eRoot, 'employee-workspaces'),
      AEXUS_BOT_WORKSPACES: path.join(e2eRoot, 'work'),
      CODEX_HOME: path.join(e2eRoot, 'codex'),
      CLAUDE_CONFIG_DIR: path.join(e2eRoot, 'claude'),
      CLINE_DATA_DIR: path.join(e2eRoot, 'cline'),
      PI_CODING_AGENT_DIR: path.join(e2eRoot, 'pi'),
      DSH_HOME: path.join(e2eRoot, 'deepseek'),
      ...(application ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(application, 'Contents/Resources/plugins') } : {}),
    })

    const emp = await f.create('Orion 120Hz')
    const empToken = await f.token(emp.id)
    assert.equal(
      (
        await f.request(empToken, 'direct.post', {
          clientMessageId: '120hz-direct-seed-1',
          text: '120Hz benchmark telemetry ready: compositor-only view switching active.',
        })
      ).ok,
      true,
    )
    const grpRes = await f.request(null, 'chat.create', {
      name: '120Hz Motion Lab',
      ownerId: emp.id,
      members: [emp.id],
    })
    assert.equal(grpRes.ok, true)
    assert.equal(
      (
        await f.request(null, 'chat.post', {
          id: grpRes.data.id,
          kind: 'message',
          text: 'Zero layout thrash verified across Bots, Library, and Mission.',
        })
      ).ok,
      true,
    )
    fs.writeFileSync(
      path.join(emp.cwd, 'smoothness-120hz-spec.md'),
      '# 120Hz Smoothness Spec\n\n- Switch budget: < 35ms\n- Save budget: < 40ms\n',
      'utf8',
    )

    await f.stop()

    const env = {
      ...f.env,
      AEXUS_BOT_HOME: e2eHome,
      AEXUS_BOT_HIDDEN: '1',
      AEXUS_BOT_FORCE_HIDDEN: '1',
      AEXUS_BOT_WIDTH: '1440',
      AEXUS_BOT_HEIGHT: '900',
    }
    delete env.ELECTRON_RUN_AS_NODE

    app = await electron.launch({
      executablePath: application ? desktopExecutable(application) : require('electron'),
      args: application ? [] : [root],
      env,
    })
    page = await app.firstWindow()
    page.setDefaultTimeout(25000)
    page.on('pageerror', (e) => pageErrors.push(e.message))
    await page.setViewportSize({ width: 1440, height: 900 })

    const hiddenAtBoot = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
    )
    assert.equal(hiddenAtBoot, true, 'All Electron windows must remain hidden (AEXUS_BOT_HIDDEN=1)')
    pass('Headless Electron window contract verified (0 visible OS windows)')

    await expect(page.locator('.company-navigation')).toBeVisible({ timeout: 25000 })
    const call = (cmd, args = {}) => page.evaluate(([c, a]) => window.agents.call(c, a), [cmd, args])
    await call('settings.set', {
      language: 'en',
      theme: 'black',
      viewAppearance: { messages: { theme: 'black' }, library: { theme: 'black' }, plan: { theme: 'black' } },
    })
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme), { timeout: 10000 })
      .toBe('black')

    // Seed Library Study Set + Card & Mission Notebook Page so all 3 views carry real interactive DOM trees
    const studyRes = await call('reader.call', {
      method: 'study.create',
      params: { title: '120Hz Keep-Alive Study', description: 'MindMap & Library benchmark set' },
    })
    const studySetId = studyRes?.studySet?.id || studyRes?.id
    const studyRev = studyRes?.studySet?.revision || studyRes?.revision || 1
    if (studySetId) {
      await call('reader.call', {
        method: 'study.note.create',
        params: {
          setId: studySetId,
          expectedRevision: studyRev,
          title: 'Compositor Frame Invariant',
          text: 'Keep LayoutTree alive across view switches without display:none teardown.',
        },
      })
    }
    const missionPage = await call('notebook.call', {
      method: 'page.create',
      params: { title: '120Hz Mission Benchmark Spec', color: 'white' },
    })
    assert.ok(missionPage?.id, 'Expected seeded Mission Notebook page')

    // Ungate interactive transitions inside the hidden BrowserWindow (OS window remains !isVisible())
    await page.evaluate(() => {
      delete document.documentElement.dataset.windowHidden
    })

    cdp = await page.context().newCDPSession(page)
    await cdp.send('Performance.enable')

    const toMetricMap = (res) => Object.fromEntries((res?.metrics ?? []).map((m) => [m.name, m.value]))

    const settleTwoFramesAndLayout = () =>
      page.evaluate(
        () =>
          new Promise((resolve) => {
            let settled = false
            const done = () => {
              if (settled) return
              settled = true
              void document.body.offsetHeight
              resolve()
            }
            requestAnimationFrame(() => requestAnimationFrame(done))
            setTimeout(done, 40)
          }),
      )

    // Warm-hydrate Bots -> Library -> Mission -> Bots once so initial lazy mounts & async RPCs settle
    await call('view.select', { id: 'messages' })
    await expect(page.locator('.message-view')).toBeVisible({ timeout: 15000 })
    await call('view.select', { id: 'library' })
    await expect(page.locator('.library-view')).toBeVisible({ timeout: 15000 })
    await call('view.select', { id: 'plan' })
    await expect(page.locator('.mission-workspace')).toBeVisible({ timeout: 15000 })
    await call('view.select', { id: 'messages' })
    await expect(page.locator('.message-view')).toBeVisible({ timeout: 15000 })
    await page.waitForTimeout(220)
    await settleTwoFramesAndLayout()

    // Live computed-style verification on active views (.library-view / .mission-view / .message-view)
    const verifyActiveViewLiveStyle = async (viewId, viewSelector) => {
      await call('view.select', { id: viewId })
      await settleTwoFramesAndLayout()
      const info = await page.evaluate((sel) => {
        const el = document.querySelector(sel)
        const st = el ? getComputedStyle(el) : null
        const scrollContainers = document.querySelectorAll(
          '.message-conversation, .group-conversation, .channel-feed, .mn-canvas, .nsp-viewer, [data-mission-graph="true"]',
        )
        const liveBlurViolations = []
        for (const sc of scrollContainers) {
          for (const child of sc.querySelectorAll('*')) {
            if (child.closest('[role="dialog"], [role="menu"], [role="listbox"], .spotlight-dialog')) continue
            const cst = getComputedStyle(child)
            if (cst.display === 'none' || cst.visibility === 'hidden' || Number(cst.opacity) === 0) continue
            if (
              (cst.position === 'sticky' || cst.position === 'absolute') &&
              /\bblur\s*\(/i.test(`${cst.backdropFilter} ${cst.webkitBackdropFilter || ''}`)
            ) {
              liveBlurViolations.push(child.className || child.tagName)
            }
          }
        }
        const mnNode = document.querySelector('.mn-node')
        const mnWillChange = mnNode ? getComputedStyle(mnNode).willChange : 'auto'
        return {
          found: Boolean(el),
          isolation: st ? st.isolation : 'auto',
          contain: st ? st.contain : 'none',
          liveBlurViolations,
          mnWillChange,
        }
      }, viewSelector)
      if (info.found) {
        assert.notEqual(info.isolation, 'isolate', `Active ${viewSelector} must not set isolation: isolate`)
        assert.equal(
          /\b(?:layout|paint|strict|content)\b/i.test(info.contain),
          false,
          `Active ${viewSelector} must not set fixed-trapping contain, got: ${info.contain}`,
        )
      }
      assert.deepEqual(
        info.liveBlurViolations,
        [],
        `Live scroll/canvas floating elements in ${viewId} must not use backdrop-filter blur: ${info.liveBlurViolations.join(', ')}`,
      )
      assert.equal(
        /\btransform\b/i.test(info.mnWillChange),
        false,
        `Rest-state .mn-node computed will-change must not include transform, got: ${info.mnWillChange}`,
      )
    }

    await verifyActiveViewLiveStyle('library', '.library-view')
    await verifyActiveViewLiveStyle('plan', '.mission-view')
    await verifyActiveViewLiveStyle('messages', '.message-view')
    await page.waitForTimeout(120)
    await settleTwoFramesAndLayout()

    // 3a. Measure Bots -> Library -> Mission -> Bots round-trip via CDP Performance.getMetrics differential
    const switchPlan = [
      { key: 'botsToLibrary', label: 'Bots -> Library', targetView: 'library' },
      { key: 'libraryToMission', label: 'Library -> Mission', targetView: 'plan' },
      { key: 'missionToBots', label: 'Mission -> Bots', targetView: 'messages' },
    ]
    const viewSwitches = {}
    const layoutObjectSamples = []

    for (const step of switchPlan) {
      const btnCenter = await page.evaluate((viewId) => {
        const btn =
          document.querySelector(`.company-navigation [data-view-id="${viewId}"]`) ||
          document.querySelector(`.company-navigation .${viewId}-view-trigger`)
        if (!btn) return null
        const r = btn.getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      }, step.targetView)
      assert.ok(btnCenter, `Missing navigation button for view "${step.targetView}"`)

      await settleTwoFramesAndLayout()
      const before = toMetricMap(await cdp.send('Performance.getMetrics'))
      const tWall0 = performance.now()

      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: btnCenter.x,
        y: btnCenter.y,
        button: 'left',
        clickCount: 1,
      })
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: btnCenter.x,
        y: btnCenter.y,
        button: 'left',
        clickCount: 1,
      })

      const activeViewConfirmed = await page.evaluate(
        (target) =>
          new Promise((resolve) => {
            const deadline = performance.now() + 2000
            const check = () => {
              const nav = document.querySelector('.company-navigation')
              if (nav?.getAttribute('data-active-view') === target) {
                let done = false
                const finish = () => {
                  if (done) return
                  done = true
                  void document.body.offsetHeight
                  resolve(true)
                }
                requestAnimationFrame(() => requestAnimationFrame(finish))
                setTimeout(finish, 36)
                return
              }
              if (performance.now() > deadline) {
                resolve(false)
                return
              }
              requestAnimationFrame(check)
            }
            check()
          }),
        step.targetView,
      )
      const wallFrameMs = roundMs(performance.now() - tWall0)
      const after = toMetricMap(await cdp.send('Performance.getMetrics'))

      assert.equal(activeViewConfirmed, true, `Navigation to ${step.targetView} did not activate within 2s`)

      const layoutMs = roundMs(Math.max(0, (after.LayoutDuration - before.LayoutDuration) * 1000))
      const recalcStyleMs = roundMs(Math.max(0, (after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000))
      const scriptMs = roundMs(Math.max(0, (after.ScriptDuration - before.ScriptDuration) * 1000))
      const mainThreadMs = roundMs(layoutMs + recalcStyleMs + scriptMs)

      layoutObjectSamples.push(before.LayoutObjects, after.LayoutObjects)
      viewSwitches[step.key] = {
        label: step.label,
        mainThreadMs,
        layoutMs,
        recalcStyleMs,
        scriptMs,
        wallFrameMs,
        layoutCountDelta: (after.LayoutCount ?? 0) - (before.LayoutCount ?? 0),
        recalcStyleCountDelta: (after.RecalcStyleCount ?? 0) - (before.RecalcStyleCount ?? 0),
        layoutObjectsBefore: before.LayoutObjects ?? 0,
        layoutObjectsAfter: after.LayoutObjects ?? 0,
      }

      assert.ok(
        mainThreadMs < 35,
        `${step.label} main-thread switch time must be < 35ms (pre-refactor: 54~228.1ms), got ${mainThreadMs}ms ` +
          `(Layout=${layoutMs}ms, RecalcStyle=${recalcStyleMs}ms, Script=${scriptMs}ms)`,
      )
      pass(`${step.label} CDP main-thread switch = ${mainThreadMs}ms (< 35ms budget)`)
    }

    // Verify LayoutTree keep-alive preservation across all 3 views
    const keepAliveState = await page.evaluate(() => {
      const msg = document.querySelector('.message-view')
      const lib = document.querySelector('.library-view')
      const mis = document.querySelector('.mission-view') || document.querySelector('.mission-workspace')
      const inspectView = (el) => {
        if (!el) return { mounted: false, display: 'missing', contentVisibility: 'missing' }
        const st = getComputedStyle(el)
        return {
          mounted: true,
          display: st.display,
          contentVisibility: st.contentVisibility || 'visible',
        }
      }
      return {
        messages: inspectView(msg),
        library: inspectView(lib),
        mission: inspectView(mis),
      }
    })

    const allThreeViewsMounted =
      keepAliveState.messages.mounted && keepAliveState.library.mounted && keepAliveState.mission.mounted
    const zeroDisplayNoneOnViews =
      keepAliveState.messages.display !== 'none' &&
      keepAliveState.library.display !== 'none' &&
      keepAliveState.mission.display !== 'none'
    const zeroContentVisibilityHiddenOnViews =
      keepAliveState.messages.contentVisibility !== 'hidden' &&
      keepAliveState.library.contentVisibility !== 'hidden' &&
      keepAliveState.mission.contentVisibility !== 'hidden'

    const layoutObjectsMin = Math.min(...layoutObjectSamples)
    const layoutObjectsMax = Math.max(...layoutObjectSamples)
    const retentionRatio = layoutObjectsMax > 0 ? roundMs(layoutObjectsMin / layoutObjectsMax) : 1

    assert.equal(allThreeViewsMounted, true, 'All 3 views (Bots, Library, Mission) must remain mounted in keep-alive DOM')
    assert.equal(
      zeroDisplayNoneOnViews,
      true,
      `Inactive kept-alive views must not use display:none (destroys LayoutTree): ${JSON.stringify(keepAliveState)}`,
    )
    assert.equal(
      zeroContentVisibilityHiddenOnViews,
      true,
      `Inactive kept-alive views must not use content-visibility:hidden: ${JSON.stringify(keepAliveState)}`,
    )
    assert.ok(
      layoutObjectsMin > 0 && retentionRatio >= 0.8,
      `Blink LayoutObjects must remain preserved across switches (min=${layoutObjectsMin}, max=${layoutObjectsMax}, ratio=${retentionRatio})`,
    )
    pass(
      `Keep-alive LayoutTree verified (3 surfaces mounted, 0 display:none, LayoutObjects ${layoutObjectsMin}..${layoutObjectsMax}, retention=${retentionRatio})`,
    )

    // 3b. Measure Cmd/Ctrl+K Global Command Palette prewarmed open latency across Bots, Library & Mission
    await page.evaluate(() => {
      window.__cmdkBenchProbe = {
        measureOnce() {
          return new Promise((resolve) => {
            let keyTs = performance.now()
            const onKeyDown = (e) => {
              if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 'k') {
                keyTs = performance.now()
                window.removeEventListener('keydown', onKeyDown, true)
              }
            }
            window.addEventListener('keydown', onKeyDown, true)

            const deadline = performance.now() + 3000
            const pollVisible = () => {
              const dlg = document.querySelector('.spotlight-dialog[role="dialog"], .spotlight-dialog')
              if (dlg && !dlg.hidden && dlg.getAttribute('aria-hidden') !== 'true') {
                const st = getComputedStyle(dlg)
                const rect = dlg.getBoundingClientRect()
                if (st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) > 0 && rect.width > 200) {
                  void document.body.offsetHeight
                  const openMs = performance.now() - keyTs
                  resolve({
                    ok: true,
                    rendererKeyToFrameMs: Number(openMs.toFixed(3)),
                    rect: {
                      left: Math.round(rect.left),
                      right: Math.round(rect.right),
                      top: Math.round(rect.top),
                      width: Math.round(rect.width),
                    },
                  })
                  return
                }
              }
              if (performance.now() > deadline) {
                window.removeEventListener('keydown', onKeyDown, true)
                resolve({ ok: false, rendererKeyToFrameMs: -1, rect: null })
                return
              }
              requestAnimationFrame(pollVisible)
            }
            requestAnimationFrame(pollVisible)
          })
        },
        waitClosed() {
          return new Promise((resolve) => {
            const deadline = performance.now() + 2000
            const check = () => {
              const dlg = document.querySelector('.spotlight-dialog[role="dialog"], .spotlight-dialog')
              if (!dlg || dlg.hidden || dlg.getAttribute('aria-hidden') === 'true') {
                void document.body.offsetHeight
                resolve(true)
                return
              }
              const st = getComputedStyle(dlg)
              const r = dlg.getBoundingClientRect()
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0 || r.width === 0) {
                void document.body.offsetHeight
                resolve(true)
                return
              }
              if (performance.now() > deadline) {
                resolve(false)
                return
              }
              requestAnimationFrame(check)
            }
            requestAnimationFrame(check)
          })
        },
      }
    })

    const measureCmdKOnce = async (viewId) => {
      await call('view.select', { id: viewId })
      await settleTwoFramesAndLayout()

      const before = toMetricMap(await cdp.send('Performance.getMetrics'))
      const probePromise = page.evaluate(() => window.__cmdkBenchProbe.measureOnce())
      await page.keyboard.press(`${MOD}+k`)
      const res = await probePromise
      const after = toMetricMap(await cdp.send('Performance.getMetrics'))

      assert.equal(res.ok, true, `Cmd/Ctrl+K palette failed to open in view "${viewId}"`)
      const cdpMainThreadMs = roundMs(
        Math.max(0, (after.LayoutDuration - before.LayoutDuration) * 1000) +
          Math.max(0, (after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000) +
          Math.max(0, (after.ScriptDuration - before.ScriptDuration) * 1000),
      )
      const centerDeltaPx = Math.abs((res.rect.left + res.rect.right) / 2 - 720)
      const centeredInViewport = centerDeltaPx < 48

      assert.equal(
        centeredInViewport,
        true,
        `Cmd/Ctrl+K dialog must center across full 1440px viewport without view containment clipping in "${viewId}", got rect=${JSON.stringify(res.rect)}`,
      )

      const closePromise = page.evaluate(() => window.__cmdkBenchProbe.waitClosed())
      await page.keyboard.press('Escape')
      assert.equal(await closePromise, true, `Escape must close Cmd/Ctrl+K palette in view "${viewId}"`)
      await settleTwoFramesAndLayout()

      return {
        view: viewId,
        rendererKeyToFrameMs: res.rendererKeyToFrameMs,
        cdpMainThreadMs,
        centeredInViewport,
        dialogWidthPx: res.rect.width,
      }
    }

    // Initial prewarm open + 3 warm measurements across Bots, Library, and Mission
    const initialPrewarmOpen = await measureCmdKOnce('messages')
    const warmSamples = []
    for (const v of ['messages', 'library', 'plan']) {
      warmSamples.push(await measureCmdKOnce(v))
    }

    const warmMedianKeyToFrameMs = median(warmSamples.map((s) => s.rendererKeyToFrameMs))
    const warmMaxCdpMainThreadMs = roundMs(Math.max(...warmSamples.map((s) => s.cdpMainThreadMs)))

    assert.ok(
      warmMaxCdpMainThreadMs < 35,
      `Prewarmed Cmd/Ctrl+K open CDP main-thread time must be < 35ms, got ${warmMaxCdpMainThreadMs}ms`,
    )
    assert.ok(
      warmMedianKeyToFrameMs < 50,
      `Prewarmed Cmd/Ctrl+K keydown-to-frame median must be < 50ms, got ${warmMedianKeyToFrameMs}ms`,
    )
    pass(
      `Prewarmed Cmd/Ctrl+K verified across Bots/Library/Mission (median key-to-frame=${warmMedianKeyToFrameMs}ms, max CDP main-thread=${warmMaxCdpMainThreadMs}ms)`,
    )

    const hiddenAtEnd = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
    )
    assert.equal(hiddenAtEnd, true, 'All Electron windows must still be hidden at suite completion')
    assert.deepEqual(pageErrors, [], `Expected 0 uncaught renderer errors, got: ${pageErrors.join('; ')}`)

    const switchMainTimes = Object.values(viewSwitches).map((v) => v.mainThreadMs)
    report.hiddenWindowsVerified = true
    report.renderer120HzBenchmark = {
      thresholdMaxSwitchMainThreadMs: 35,
      preRefactorBaselineRangeMs: '54~228.1',
      viewSwitches,
      maxSingleSwitchMainThreadMs: roundMs(Math.max(...switchMainTimes)),
      roundTripTotalMainThreadMs: roundMs(switchMainTimes.reduce((a, b) => a + b, 0)),
      layoutTreeKeepAlive: {
        allThreeViewsMounted,
        zeroDisplayNoneOnViews,
        zeroContentVisibilityHiddenOnViews,
        layoutObjectsMin,
        layoutObjectsMax,
        retentionRatio,
      },
      cmdKPalette: {
        initialPrewarmOpen,
        warmSamples,
        warmMedianKeyToFrameMs,
        warmMaxCdpMainThreadMs,
      },
    }
  }

  report.passed = true
  report.totalChecks = checks.length

  if (process.env.AEXUS_BOT_120HZ_REPORT_PATH) {
    const targetReport = path.resolve(process.env.AEXUS_BOT_120HZ_REPORT_PATH)
    fs.mkdirSync(path.dirname(targetReport), { recursive: true })
    fs.writeFileSync(targetReport, JSON.stringify(report, null, 2) + '\n', 'utf8')
  }

  console.log('\n=== COMMERCIAL 120HZ SMOOTHNESS BENCHMARK SUMMARY ===')
  console.log(JSON.stringify(report, null, 2))
} finally {
  await stopApp()
  await f?.close().catch(() => {})
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
