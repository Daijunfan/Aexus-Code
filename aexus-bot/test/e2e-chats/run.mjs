import fs from 'node:fs'
import path from 'node:path'
import { run as runTier1 } from './tier1-units.mjs'
import { run as runTier2 } from './tier2-edge-errors.mjs'
import { run as runTier3 } from './tier3-pairwise.mjs'
import { run as runTier4 } from './tier4-scenarios.mjs'

function parseArgs(argv) {
  const opts = {
    help: false,
    tier: 'all',
    surface: 'all',
    filter: null,
    json: false,
    artifacts: 'artifacts/e2e-chats',
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--tier' && argv[i + 1]) {
      opts.tier = argv[++i]
    } else if (arg.startsWith('--tier=')) {
      opts.tier = arg.slice(7)
    } else if (arg === '--surface' && argv[i + 1]) {
      opts.surface = argv[++i]
    } else if (arg.startsWith('--surface=')) {
      opts.surface = arg.slice(10)
    } else if (arg === '--filter' && argv[i + 1]) {
      opts.filter = argv[++i]
    } else if (arg.startsWith('--filter=')) {
      opts.filter = arg.slice(9)
    } else if (arg === '--artifacts' && argv[i + 1]) {
      opts.artifacts = argv[++i]
    } else if (arg.startsWith('--artifacts=')) {
      opts.artifacts = arg.slice(12)
    }
  }
  return opts
}

function printHelp() {
  console.log(
    [
      'Usage: node test/e2e-chats/run.mjs [options]',
      '',
      'Options:',
      '  --tier <1|2|3|4|all>             Select tier(s) to run, comma-separated (default: all)',
      '  --surface <cli|web|desktop|all>  Filter tests by surface (default: all)',
      '  --filter <substring>             Filter tests by id, area, or title',
      '  --json                           Emit machine-readable JSON results to stdout',
      '  --artifacts <dir>                Output directory for results.json (default: artifacts/e2e-chats)',
      '  -h, --help                       Show this help message and exit',
    ].join('\n'),
  )
}

const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  printHelp()
  process.exit(0)
}
const tierMap = {
  1: runTier1,
  2: runTier2,
  3: runTier3,
  4: runTier4,
}

const selectedTierKeys =
  opts.tier === 'all'
    ? ['1', '2', '3', '4']
    : opts.tier
        .split(',')
        .map((s) => s.trim())
        .filter((k) => k in tierMap)

if (selectedTierKeys.length === 0) {
  console.error(`Invalid --tier "${opts.tier}". Expected 1|2|3|4|all.`)
  process.exit(2)
}

const startedAt = new Date().toISOString()
const tierResults = []
const allTests = []

for (const key of selectedTierKeys) {
  const res = await tierMap[key]({
    surface: opts.surface,
    filter: opts.filter,
    quiet: opts.json,
  })
  tierResults.push({
    tier: res.tier,
    total: res.total,
    passed: res.passed,
    failed: res.failed,
    skipped: res.skipped,
  })
  allTests.push(...res.tests)
}

const summary = {
  startedAt,
  finishedAt: new Date().toISOString(),
  tierFilter: opts.tier,
  surfaceFilter: opts.surface,
  patternFilter: opts.filter,
  total: allTests.length,
  passed: allTests.filter((t) => t.status === 'passed').length,
  failed: allTests.filter((t) => t.status === 'failed').length,
  skipped: 0,
  tiers: tierResults,
  tests: allTests,
}

const outDir = path.resolve(opts.artifacts)
fs.mkdirSync(outDir, { recursive: true })
const resultsPath = path.join(outDir, 'results.json')
fs.writeFileSync(resultsPath, JSON.stringify(summary, null, 2) + '\n')

if (opts.json) {
  console.log(JSON.stringify(summary, null, 2))
} else {
  console.log(
    `\nE2E Chats Summary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed (results: ${resultsPath})`,
  )
}

process.exit(summary.failed === 0 && summary.total > 0 ? 0 : 1)
