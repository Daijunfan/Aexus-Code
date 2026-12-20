import { existsSync, lstatSync, mkdirSync, readFileSync, appendFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { appendFile, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ScheduleRun } from '../../shared/scheduler'

export const RUN_HISTORY_LIMIT = 1000
export const RUN_COMPACT_THRESHOLD = 1500

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export function pruneRunsInMemory(runs: ScheduleRun[], limit = RUN_HISTORY_LIMIT): ScheduleRun[] {
  const recent = new Set(
    runs
      .filter((run) => run.status !== 'running')
      .slice(-limit)
      .map((run) => run.id),
  )
  return runs.filter((run) => run.status === 'running' || recent.has(run.id))
}

async function ensureNotSymlinkAsync(target: string): Promise<void> {
  try {
    const stat = await lstat(target)
    if (stat.isSymbolicLink()) throw new Error('Refusing a state-file symlink')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function ensureNotSymlinkSync(target: string): void {
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
    throw new Error('Refusing a state-file symlink')
  }
}

export type RunLogStore = {
  reset(): void
  loadFromDisk(): { runs: ScheduleRun[]; lineCount: number }
  getLinesOnDisk(): number
  setLinesOnDisk(count: number): void
  queueAppend(run: ScheduleRun, getLiveRuns: () => ScheduleRun[]): void
  rewriteSync(runs: ScheduleRun[]): void
  flushSync(): void
  drainAndFlushSync(): Promise<void>
}

export function createRunLogStore(
  runsFile: string,
  options: { historyLimit?: number; compactThreshold?: number } = {},
): RunLogStore {
  const historyLimit = options.historyLimit ?? RUN_HISTORY_LIMIT
  const compactThreshold = options.compactThreshold ?? RUN_COMPACT_THRESHOLD

  let pendingRunLines: string[] = []
  let runLinesOnDisk = 0
  let runFlushTimer: ReturnType<typeof setTimeout> | undefined
  let runWriteChain: Promise<void> = Promise.resolve()

  function loadFromDisk(): { runs: ScheduleRun[]; lineCount: number } {
    if (!existsSync(runsFile)) return { runs: [], lineCount: 0 }
    ensureNotSymlinkSync(runsFile)
    const raw = readFileSync(runsFile, 'utf8')
    const byId = new Map<string, ScheduleRun>()
    const order: string[] = []
    let lineCount = 0
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      lineCount++
      try {
        const parsed = JSON.parse(trimmed) as ScheduleRun
        if (!parsed || typeof parsed.id !== 'string') continue
        if (!byId.has(parsed.id)) order.push(parsed.id)
        byId.set(parsed.id, parsed)
      } catch {
        /* Ignore a torn trailing line from an unclean shutdown. */
      }
    }
    return { runs: order.map((id) => byId.get(id)!), lineCount }
  }

  async function compactRunsAsync(getLiveRuns: () => ScheduleRun[]): Promise<void> {
    const pruned = pruneRunsInMemory(getLiveRuns(), historyLimit)
    const snapshot = pruned.map((run) => JSON.stringify(run)).join('\n')
    const payload = snapshot ? snapshot + '\n' : ''
    const temp = `${runsFile}.${randomUUID()}.tmp`
    await mkdir(dirname(runsFile), { recursive: true, mode: 0o700 })
    await ensureNotSymlinkAsync(runsFile)
    try {
      await writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 })
      await rename(temp, runsFile)
      runLinesOnDisk = pruned.length
    } finally {
      await rm(temp, { force: true }).catch(() => {})
    }
  }

  function flushSync(): void {
    if (runFlushTimer) {
      clearTimeout(runFlushTimer)
      runFlushTimer = undefined
    }
    if (!pendingRunLines.length) return
    const batch = pendingRunLines.splice(0, pendingRunLines.length)
    mkdirSync(dirname(runsFile), { recursive: true, mode: 0o700 })
    ensureNotSymlinkSync(runsFile)
    appendFileSync(runsFile, batch.join(''), { encoding: 'utf8', mode: 0o600 })
    runLinesOnDisk += batch.length
  }

  function rewriteSync(runs: ScheduleRun[]): void {
    if (runFlushTimer) {
      clearTimeout(runFlushTimer)
      runFlushTimer = undefined
    }
    pendingRunLines = []
    const pruned = pruneRunsInMemory(runs, historyLimit)
    const snapshot = pruned.map((run) => JSON.stringify(run)).join('\n')
    const payload = snapshot ? snapshot + '\n' : ''
    mkdirSync(dirname(runsFile), { recursive: true, mode: 0o700 })
    ensureNotSymlinkSync(runsFile)
    const temp = `${runsFile}.${randomUUID()}.tmp`
    try {
      writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 })
      renameSync(temp, runsFile)
      runLinesOnDisk = pruned.length
    } finally {
      rmSync(temp, { force: true })
    }
  }

  function scheduleFlush(getLiveRuns: () => ScheduleRun[]): void {
    if (runFlushTimer) return
    runFlushTimer = setTimeout(() => {
      runFlushTimer = undefined
      if (!pendingRunLines.length) return
      const batch = pendingRunLines.splice(0, pendingRunLines.length)
      runWriteChain = runWriteChain.then(async () => {
        try {
          await mkdir(dirname(runsFile), { recursive: true, mode: 0o700 })
          await ensureNotSymlinkAsync(runsFile)
          await appendFile(runsFile, batch.join(''), { encoding: 'utf8', mode: 0o600 })
          runLinesOnDisk += batch.length
          if (runLinesOnDisk >= compactThreshold) await compactRunsAsync(getLiveRuns)
        } catch (error) {
          // Re-queue failed lines (bounded) so transient disk/permission errors never silently drop run history.
          if (pendingRunLines.length + batch.length <= historyLimit * 2) {
            pendingRunLines.unshift(...batch)
          }
          console.error('[Scheduler run log]', errorText(error))
        }
      })
    }, 20)
    runFlushTimer.unref?.()
  }

  return {
    reset() {
      if (runFlushTimer) {
        clearTimeout(runFlushTimer)
        runFlushTimer = undefined
      }
      pendingRunLines = []
      runLinesOnDisk = 0
    },
    loadFromDisk,
    getLinesOnDisk: () => runLinesOnDisk,
    setLinesOnDisk: (count: number) => {
      runLinesOnDisk = count
    },
    queueAppend(run: ScheduleRun, getLiveRuns: () => ScheduleRun[]) {
      pendingRunLines.push(JSON.stringify(run) + '\n')
      scheduleFlush(getLiveRuns)
    },
    rewriteSync,
    flushSync,
    async drainAndFlushSync() {
      if (runFlushTimer) {
        clearTimeout(runFlushTimer)
        runFlushTimer = undefined
      }
      let settledChain: Promise<void> | undefined
      while (settledChain !== runWriteChain) {
        settledChain = runWriteChain
        await settledChain.catch(() => {})
      }
      try {
        flushSync()
      } catch (error) {
        console.error('[Scheduler run flush]', errorText(error))
      }
    },
  }
}
