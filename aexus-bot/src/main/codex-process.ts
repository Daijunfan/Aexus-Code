import type { ChildProcess } from 'node:child_process'
import { terminateTree } from './platform'

/**
 * Close child stdin, signal its entire process group (SIGTERM), and escalate to SIGKILL
 * via terminateTree after `graceMs` if the process tree has not exited.
 */
export async function gracefulTerminateChild(
  child: ChildProcess,
  ended: Promise<unknown>,
  graceMs = 2000,
): Promise<void> {
  try {
    child.stdin?.end()
  } catch {}
  if (child.exitCode == null && child.signalCode == null) {
    terminateTree(child, false)
    const timer = setTimeout(() => terminateTree(child, true), graceMs)
    timer.unref?.()
    try {
      await ended
    } finally {
      clearTimeout(timer)
    }
    return
  }
  await ended
}
