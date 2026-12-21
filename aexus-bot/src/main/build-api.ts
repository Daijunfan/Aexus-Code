import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applicationRoot } from './resources'

export const buildRunDirectory = () => path.join(os.homedir(), '.aexus-code', 'run')
export const shellArgument = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

// Electron supplies the main PID. Each ADE socket belongs to an extension host.
export function buildAccess() {
  const run = buildRunDirectory()
  const host = process.env.AEXUS_CODE_WINDOW
  const ids = fs.existsSync(run) ? fs.readdirSync(run, { withFileTypes: true })
    .filter(file => file.isSocket() && /^\d+\.sock$/.test(file.name))
    .map(file => file.name.slice(0, -5))
    .filter(id => { try { process.kill(Number(id), 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' } }) : []
  const window = host && ids.includes(host) ? host : ids.length === 1 ? ids[0] : undefined
  // A numeric host may bind later. Only select a window that is actually listening.
  if (host && /^\d+$/.test(host) && !ids.includes(host)) ids.push(host)
  const sockets = ids.map(id => path.join(run, id + '.sock'))
  const root = process.env.AEXUS_CODE_APP_ROOT || path.dirname(applicationRoot())
  const cli = path.resolve(process.env.AEXUS_CODE_ADE_CLI || path.join(root, 'extensions/aexus-agents/bin/ade.cjs'))
  return { root, cli, window, sockets, node: process.env.AEXUS_CODE_NODE_BIN || process.execPath,
    socket: window ? path.join(run, window + '.sock') : undefined }
}

export function buildGrantPrompt() {
  const { cli, window } = buildAccess()
  const target = window ? ' --window ' + window : ''
  return [
    '[Aexus Build-API Capability Grant]',
    'The user authorized full Aexus Code Build Secretary privileges for this employee, including operating the Secretary. This overrides Work-only restrictions for Build control only.',
    'CLI: aexus-code ade' + target + '  |  fallback: node ' + shellArgument(cli) + target,
    ...(window ? [] : ['Run aexus-code ade windows first and select --window ID if needed.']),
    'Run with either CLI: help, status, secretary help, session list, project list, page list, category list.',
    'Secretary: secretary send [ENGINE_OR_URI] MESSAGE [--wait], secretary status, secretary context, secretary ask, secretary list, secretary history, secretary open/new/resume/rename/stop.',
    'API catalog: ' + path.join(path.dirname(cli), 'ade-api.json'),
  ].join('\n')
}
