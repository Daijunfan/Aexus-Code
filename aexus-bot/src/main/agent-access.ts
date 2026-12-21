import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto'
import { DEFAULT_APP_HOME } from '../shared/core-paths'
import { controlEndpoint } from '../../bin/platform.cjs'
import type { RequestContext } from '../shared/management'
import { employeeSettings } from '../shared/types'
import { atomicWrite } from './atomic-file'
import { readStoreReadOnly } from './store'
import { buildAccess, shellArgument } from './build-api'
import { childEnv } from './exec'

const resolveAppHome = (): string => process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME
const resolveSocketPath = (appHome = resolveAppHome()): string =>
  process.env.AEXUS_BOT_SOCKET?.trim() || controlEndpoint(appHome)

function accessPaths() {
  const appHome = resolveAppHome()
  const directory = path.join(appHome, 'agent-access')
  return {
    appHome,
    socketPath: resolveSocketPath(appHome),
    operatorFile: path.join(appHome, 'control.token'),
    directory,
    registry: path.join(directory, 'tokens.json'),
  }
}

const sha256Buffer = (token: string): Buffer => createHash('sha256').update(token).digest()
const hash = (token: string): string => sha256Buffer(token).toString('hex')

type Token = { employeeId: string; hash: string }

type CachedOperatorDigest = {
  filePath: string
  mtimeNs: bigint
  ctimeNs: bigint
  size: bigint
  ino: bigint
  digest: Buffer
}

let cachedOperator: CachedOperatorDigest | undefined

function readOperatorDigest(): Buffer | undefined {
  const { operatorFile } = accessPaths()
  try {
    const st = fs.statSync(operatorFile, { bigint: true })
    if (
      cachedOperator &&
      cachedOperator.filePath === operatorFile &&
      cachedOperator.mtimeNs === st.mtimeNs &&
      cachedOperator.ctimeNs === st.ctimeNs &&
      cachedOperator.size === st.size &&
      cachedOperator.ino === st.ino
    ) {
      return cachedOperator.digest
    }
    const raw = fs.readFileSync(operatorFile, 'utf8').trim()
    if (!raw) {
      cachedOperator = undefined
      return undefined
    }
    const digest = sha256Buffer(raw)
    cachedOperator = {
      filePath: operatorFile,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      size: st.size,
      ino: st.ino,
      digest,
    }
    return digest
  } catch {
    cachedOperator = undefined
    return undefined
  }
}

function timingSafeHexMatch(digestBuf: Buffer, expectedHex: unknown): boolean {
  if (typeof expectedHex !== 'string' || expectedHex.length !== 64 || !/^[\da-f]{64}$/i.test(expectedHex)) {
    return false
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  return expectedBuf.length === digestBuf.length && timingSafeEqual(digestBuf, expectedBuf)
}

function tokens(): Token[] {
  const { registry } = accessPaths()
  return fs.existsSync(registry) ? JSON.parse(fs.readFileSync(registry, 'utf8')) : []
}

function save(value: Token[]) {
  const { registry } = accessPaths()
  atomicWrite(registry, JSON.stringify(value), { fsync: false })
}

export function initializeAccessChannel() {
  const { appHome, operatorFile } = accessPaths()
  fs.mkdirSync(appHome, { recursive: true, mode: 0o700 })
  if (!fs.existsSync(operatorFile)) {
    fs.writeFileSync(operatorFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
    cachedOperator = undefined
  }
}

export function authenticate(token: unknown): RequestContext {
  if (typeof token !== 'string' || !token) throw Error('Authentication required')
  const digestBuf = sha256Buffer(token)
  const operatorDigest = readOperatorDigest()
  if (operatorDigest && operatorDigest.length === digestBuf.length && timingSafeEqual(digestBuf, operatorDigest)) {
    return { principal: { kind: 'operator' }, requestId: randomUUID() }
  }
  let matched: Token | undefined
  for (const value of tokens()) {
    if (timingSafeHexMatch(digestBuf, value.hash) && !matched) {
      matched = value
    }
  }
  if (!matched || !readStoreReadOnly().sessions.some((card) => card.id === matched!.employeeId && !card.deleting)) {
    throw Error('Invalid or revoked Agent credential')
  }
  return {
    principal: { kind: 'agent', employeeId: matched.employeeId },
    requestId: randomUUID(),
    credentialHash: digestBuf.toString('hex'),
  }
}

export function credentialActive(employeeId: string, digest: string): boolean {
  if (typeof digest !== 'string' || digest.length !== 64 || !/^[\da-f]{64}$/i.test(digest)) {
    return false
  }
  const digestBuf = Buffer.from(digest, 'hex')
  let active = false
  for (const value of tokens()) {
    if (value.employeeId === employeeId && timingSafeHexMatch(digestBuf, value.hash)) {
      active = true
    }
  }
  return active
}

export function agentCredential(employeeId: string) {
  if (!readStoreReadOnly().sessions.some((card) => card.id === employeeId && !card.deleting)) {
    throw Error('Unknown employee')
  }
  const { directory } = accessPaths()
  const folder = path.join(directory, employeeId)
  const file = path.join(folder, 'token')
  if (fs.existsSync(file)) {
    const token = fs.readFileSync(file, 'utf8').trim()
    if (token) {
      const tokenDigest = sha256Buffer(token)
      if (tokens().some((value) => value.employeeId === employeeId && timingSafeHexMatch(tokenDigest, value.hash))) {
        return { token, file, folder }
      }
    }
  }
  const token = randomBytes(32).toString('hex')
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, token, { mode: 0o600 })
  save([...tokens().filter((value) => value.employeeId !== employeeId), { employeeId, hash: hash(token) }])
  return { token, file, folder }
}

export function revokeAgentCredential(employeeId: string) {
  const { directory } = accessPaths()
  save(tokens().filter((value) => value.employeeId !== employeeId))
  fs.rmSync(path.join(directory, employeeId, 'token'), { force: true })
  return { revoked: true, employeeId }
}

export function removeAgentAccessData(employeeId: string) {
  const { directory } = accessPaths()
  revokeAgentCredential(employeeId)
  fs.rmSync(path.join(directory, employeeId), { recursive: true, force: true })
}

export function agentEnvironment(
  employeeId: string,
  basePath?: string,
  options?: { url?: string; token?: string },
): NodeJS.ProcessEnv {
  const credential = agentCredential(employeeId)
  const { appHome, socketPath } = accessPaths()
  const store = readStoreReadOnly()
  const card = store.sessions.find((c) => c.id === employeeId)
  const plugin = card?.pluginId
  const settings = card ? employeeSettings(store, card) : undefined
  const cwd = card && settings?.mode !== 'cloud' ? card.cwd : undefined
  const workRoot =
    cwd && (settings?.mode === 'work' || fs.existsSync(path.join(cwd, '.aexus-bot', 'bin')))
      ? path.dirname(cwd)
      : undefined
  const resolvedBasePath = basePath ?? childEnv(cwd, workRoot).PATH ?? process.env.PATH ?? ''
  const cli = path.join(appHome, 'cli', 'bin')
  const granted = card?.buildApiGranted === true && settings?.mode !== 'cloud'
  const mergedPath = [
    ...new Set([
      ...(granted || plugin ? [path.join(credential.folder, 'bin')] : []),
      cli,
      ...resolvedBasePath.split(path.delimiter).filter(Boolean),
    ]),
  ].join(path.delimiter)

  const env: NodeJS.ProcessEnv = {
    ...(plugin ? { AEXUS_BOT_PLUGIN_RPC: path.join(credential.folder, 'ipc', plugin) } : {}),
    PATH: mergedPath,
    AEXUS_BOT_CLI: path.join(cli, 'agents' + (process.platform === 'win32' ? '.cmd' : '')),
    AEXUS_BOT_DOCS: path.join(appHome, 'api-docs'),
    AEXUS_BOT_TOKEN_FILE: credential.file,
    AEXUS_BOT_SOCKET: socketPath,
    AEXUS_BOT_HOME: appHome,
    AEXUS_BOT_EMPLOYEE: employeeId,
  }
  const shim = path.join(credential.folder, 'bin', 'aexus-code')
  if (granted) {
    const build = buildAccess()
    Object.assign(env, {
      AEXUS_CODE_WINDOW: build.window, AEXUS_CODE_APP_ROOT: build.root, AEXUS_CODE_ADE_CLI: build.cli,
      AEXUS_CODE_NODE_BIN: build.node, AEXUS_WORK_BUILD_API_GRANTED: '1', ELECTRON_RUN_AS_NODE: '1',
    })
    const script = [
      '#!/bin/sh',
      'if [ "${1:-}" != "ade" ]; then echo "Only aexus-code ade is permitted" >&2; exit 2; fi',
      'shift',
      'exec env ELECTRON_RUN_AS_NODE=1 ' + shellArgument(build.node) + ' ' + shellArgument(build.cli) + ' "$@"',
      '',
    ].join('\n')
    if (!fs.existsSync(shim) || fs.readFileSync(shim, 'utf8') !== script) atomicWrite(shim, script, { mode: 0o700 })
  } else {
    fs.rmSync(shim, { force: true })
  }
  if (typeof options?.url === 'string' && options.url.trim()) {
    env.AEXUS_BOT_URL = options.url.trim()
  }
  if (typeof options?.token === 'string' && options.token.trim()) {
    env.AEXUS_BOT_TOKEN = options.token.trim()
  }
  return env
}
