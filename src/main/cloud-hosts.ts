// Shared host/CLI service; Cloud Hosts is a thin plugin client of this registry.
import { windowsAskpass } from './windows-askpass'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { APP_HOME, SOCKET_PATH } from '../shared/protocol'
import { atomicWrite } from './atomic-file'
import { decryptSecret, encryptSecret } from './secret-box'
import { remoteTarget, type RemoteTarget, type CloudHost } from '../shared/remote'

const directory = path.join(APP_HOME, 'cloud-hosts')
const file = path.join(directory, 'hosts.json')
const MAX_SSH_FILE_BYTES = 2 * 1024 * 1024

export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (/[\0\r\n]/.test(trimmed) || trimmed.startsWith('-')) throw new Error('无效的 SSH 文件路径')
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const rest = process.platform === 'win32' ? trimmed.slice(2) : trimmed.slice(2).replace(/\\/g, '/')
    return path.join(os.homedir(), rest)
  }
  return trimmed
}

function assertValidSshConfigFile(resolved: string): fs.Stats {
  let st: fs.Stats
  try {
    st = fs.lstatSync(resolved)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`SSH 文件不存在：${resolved}`)
    }
    throw err
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`SSH 文件必须是普通文件（拒绝软链接、目录或设备文件）：${resolved}`)
  }
  if (st.size > MAX_SSH_FILE_BYTES) {
    throw new Error(`SSH 文件超过 2 MiB 大小限制：${resolved}`)
  }
  return st
}

function readValidatedSshFile(resolved: string): string {
  assertValidSshConfigFile(resolved)
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
  const fd = fs.openSync(resolved, flags)
  try {
    const fst = fs.fstatSync(fd)
    if (!fst.isFile() || fst.size > MAX_SSH_FILE_BYTES) {
      throw new Error(`SSH 文件校验失败：${resolved}`)
    }
    if (fst.size === 0) return ''
    const buf = Buffer.alloc(fst.size)
    const bytesRead = fs.readSync(fd, buf, 0, fst.size, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

type RecordHost = CloudHost & { secret?: string }
// Hydrating a Team reads hosts.json once per card; keep the parsed array keyed
// by the file's (mtimeMs, size) and hand every caller an independent copy.
let hostsCache: { mtimeMs: number; size: number; hosts: RecordHost[] } | undefined

function load(): RecordHost[] {
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      hostsCache = undefined
      return []
    }
    throw error
  }
  if (hostsCache && hostsCache.mtimeMs === stat.mtimeMs && hostsCache.size === stat.size) {
    return structuredClone(hostsCache.hosts)
  }
  const hosts = JSON.parse(fs.readFileSync(file, 'utf8')).map(({ desktop: _desktop, ...host }: any) => host)
  hostsCache = { mtimeMs: stat.mtimeMs, size: stat.size, hosts }
  return structuredClone(hosts)
}

function save(hosts: RecordHost[]) {
  atomicWrite(file, JSON.stringify(hosts, null, 2) + '\n', { fsync: false })
  try {
    const stat = fs.statSync(file)
    hostsCache = { mtimeMs: stat.mtimeMs, size: stat.size, hosts: structuredClone(hosts) }
  } catch {
    hostsCache = undefined
  }
}

const publicHost = ({ secret, ...host }: RecordHost): CloudHost => ({ ...host, hasPassword: !!secret })
export const cloudHostSummary = ({ id, name, os, distribution, defaultDirectory, status, vm }: CloudHost) => ({
  id,
  name,
  os,
  distribution,
  defaultDirectory,
  sshConfigured: !vm || vm.access === 'ssh',
  status,
})
export const listCloudHosts = () => load().map(publicHost)

/** Registry discovery is read-only: it never starts SSH checks. */
export function queryCloudHosts({ os, distribution }: { os?: string; distribution?: string } = {}) {
  if (os !== undefined && !['linux', 'macos', 'windows'].includes(os)) {
    throw Error('os must be linux, macos or windows')
  }
  const hosts = listCloudHosts().filter(
    (host) => (!os || host.os === os) && (!distribution || host.distribution === distribution.toLowerCase()),
  )
  return hosts
}

/** Call only after role + host authorization; credentials are never added to stored/public host records. */
export function cloudHostCredentials(id: string, includeFiles = true) {
  const host = getCloudHost(id)
  const result: { id: string; password: string; files?: Record<string, { path: string; content: string }> } = {
    id,
    password: cloudHostPassword(id),
  }
  if (includeFiles) {
    result.files = {}
    for (const field of ['identityFile', 'knownHosts', 'sshConfig'] as const) {
      const raw = host[field]
      if (!raw) continue
      const resolved = expandHomePath(raw)
      if (!path.isAbsolute(resolved)) throw new Error('SSH 文件配置必须使用绝对路径或 ~/')
      result.files[field] = { path: resolved, content: readValidatedSshFile(resolved) }
    }
  }
  return result
}

export function getCloudHost(id: string) {
  const host = load().find((h) => h.id === id)
  if (!host) throw new Error('云主机不存在，请到 Library 云主机工作台选择或添加主机')
  return publicHost(host)
}

export function cloudHostPassword(id: string) {
  const host = load().find((h) => h.id === id)
  if (!host) throw new Error('Unknown cloud host')
  if (!host.secret) return ''
  const raw = Buffer.from(host.secret, 'base64')
  if (raw.length < 28) throw new Error('Invalid encrypted secret payload')
  return decryptSecret(host.secret)
}

function fields(value: Record<string, any>, previous?: RecordHost): RecordHost {
  const data = { ...previous, ...value }
  const name = String(data.name ?? '').trim()
  if (!name) throw new Error('请填写云主机名称')
  const target = remoteTarget({ ...data, directory: data.defaultDirectory })!
  const { directory: defaultDirectory, credentialId: _credential, ...connection } = target
  let vm = value.vm === null ? undefined : value.vm ? { ...previous?.vm, ...value.vm } : data.vm
  if (vm) {
    if (
      !vm.hypervisorId ||
      !vm.name ||
      !vm.projectDirectory ||
      !['running', 'stopped', 'paused', 'unknown'].includes(vm.state) ||
      !['ssh', 'serial', 'rdp', 'unconfigured'].includes(vm.access)
    ) {
      throw new Error('VM 需要 hypervisorId/name/projectDirectory/state/access')
    }
    if (vm.hypervisorId === previous?.id) throw new Error('VM 不能以自己为宿主机')
    const parent = getCloudHost(vm.hypervisorId)
    remoteTarget({ ...parent, directory: vm.projectDirectory })
    vm = {
      hypervisorId: vm.hypervisorId,
      name: String(vm.name),
      projectDirectory: String(vm.projectDirectory),
      state: vm.state,
      access: vm.access,
      ...(vm.notes ? { notes: String(vm.notes) } : {}),
    }
  }
  const tags = Array.isArray(data.tags)
    ? [...new Set(data.tags.map((tag: unknown) => String(tag).trim()).filter(Boolean))].slice(0, 24)
    : previous?.tags
  const notes = data.notes !== undefined ? String(data.notes).trim().slice(0, 2000) : previous?.notes
  return {
    ...connection,
    ...(vm ? { vm } : {}),
    ...(tags?.length ? { tags } : {}),
    ...(notes ? { notes } : {}),
    id: previous?.id ?? randomUUID(),
    name,
    defaultDirectory,
    hasPassword: false,
    createdAt: previous?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    ...(value.password === undefined
      ? { secret: previous?.secret }
      : value.password
        ? { secret: encryptSecret(String(value.password)) }
        : {}),
  }
}

export function createCloudHost(value: Record<string, any>) {
  const hosts = load()
  const host = fields(value)
  if (
    host.vm &&
    hosts.some(
      (h) =>
        h.vm?.hypervisorId === host.vm!.hypervisorId &&
        h.vm?.name === host.vm!.name &&
        h.vm?.projectDirectory === host.vm!.projectDirectory,
    )
  ) {
    throw new Error('此虚拟机已登记，请更新现有记录')
  }
  hosts.push(host)
  save(hosts)
  return publicHost(host)
}

export function updateCloudHost(id: string, patch: Record<string, any>) {
  const hosts = load()
  const at = hosts.findIndex((h) => h.id === id)
  if (at < 0) throw new Error('Unknown cloud host')
  hosts[at] = fields(patch, hosts[at])
  save(hosts)
  return publicHost(hosts[at])
}

export function removeCloudHost(id: string) {
  getCloudHost(id)
  const hosts = load()
  if (hosts.some((h) => h.vm?.hypervisorId === id)) throw new Error('仍有虚拟机引用此宿主机')
  const remaining = hosts.filter((h) => h.id !== id)
  save(remaining)
  fs.rmSync(path.join(directory, 'askpass-' + id + '.py'), { force: true })
  if (fs.existsSync(directory)) {
    const prefix = `askpass-${id}-`
    const otherPrefixes = remaining.filter((h) => h.id.startsWith(`${id}-`)).map((h) => `askpass-${h.id}-`)
    for (const entry of fs.readdirSync(directory)) {
      if (!entry.startsWith(prefix)) continue
      if (!entry.endsWith('.exe') && !entry.endsWith('.exe.json')) continue
      if (otherPrefixes.some((other) => entry.startsWith(other))) continue
      fs.rmSync(path.join(directory, entry), { force: true })
    }
  }
  fs.rmSync(path.join(directory, 'known_hosts', id), { force: true })
  return { removed: true, id }
}

export function reorderCloudHosts(hostIds: unknown): CloudHost[] {
  if (!Array.isArray(hostIds) || hostIds.length > 10000 || hostIds.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new Error('Provide an array of cloud host IDs')
  }
  const normalized = hostIds.map((id) => id.trim())
  const unique = [...new Set(normalized)]
  if (unique.length !== normalized.length) throw new Error('Duplicate cloud host IDs are not allowed')
  const hosts = load()
  const byId = new Map(hosts.map((host) => [host.id, host]))
  for (const id of unique) if (!byId.has(id)) throw new Error('Unknown cloud host: ' + id)
  const supplied = new Set(unique)
  const next = [...unique.map((id) => byId.get(id)!), ...hosts.filter((host) => !supplied.has(host.id))]
  const unchanged = next.length === hosts.length && next.every((host, index) => host.id === hosts[index]?.id)
  if (!unchanged) save(next)
  return next.map(publicHost)
}

export function findCloudHost(id?: string): CloudHost | undefined {
  if (!id) return undefined
  try {
    return getCloudHost(id)
  } catch {
    return undefined
  }
}

export function cloudHostDisplayName(hostId?: string, fallback?: string): string | undefined {
  if (!hostId) return fallback
  return findCloudHost(hostId)?.name ?? fallback ?? hostId
}

export function cloudHostTarget(id: string, directoryOverride?: string): RemoteTarget {
  const host = getCloudHost(id)
  if (host.vm && host.vm.access !== 'ssh') {
    throw new Error('虚拟机尚无已配置 SSH 管理入口；当前 access=' + host.vm.access + '，不能冒充已连接主机')
  }
  return remoteTarget({
    ...host,
    directory: directoryOverride ?? host.defaultDirectory,
    ...(host.hasPassword ? { credentialId: id } : {}),
  })!
}

/** Import existing Team connections once, deduplicating the host independently of its directory. */
export function importCloudHost(name: string, remote: RemoteTarget) {
  const { directory: defaultDirectory, credentialId: _credential, ...connection } = remote
  const signature = (value: any) =>
    JSON.stringify(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    )
  const hosts = load()
  const existing = hosts.find(
    ({ id, name, defaultDirectory, hasPassword, createdAt, updatedAt, secret, status, vm, ...candidate }) =>
      signature(candidate) === signature(connection),
  )
  if (existing) return existing.id
  const host = fields({ ...connection, name, defaultDirectory })
  host.id = 'legacy-' + createHash('sha256').update(signature(connection)).digest('hex').slice(0, 20)
  hosts.push(host)
  save(hosts)
  return host.id
}

/** SSH obtains a password on demand over the private local CLI socket. It never enters argv, target.json or model context. */
export function cloudHostAskpass(id: string, target: RemoteTarget) {
  const host = getCloudHost(id)
  if (!host.hasPassword) return undefined
  for (const field of ['host', 'os', 'port', 'identityFile', 'knownHosts', 'sshConfig', 'jump'] as const) {
    if (host[field] !== target[field]) throw new Error('凭据只能用于其登记的云主机连接')
  }
  if (process.platform === 'win32') return windowsAskpass(id)
  const script = path.join(directory, 'askpass-' + id + '.py')
  const source = `#!/usr/bin/env python3\nimport json,socket,sys\nfrom pathlib import Path\ns=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)\ns.settimeout(8)\ns.connect(${JSON.stringify(SOCKET_PATH)})\ns.sendall((json.dumps({'auth':Path(${JSON.stringify(path.join(APP_HOME, 'control.token'))}).read_text().strip(),'cmd':'host.credentials','args':{'id':${JSON.stringify(id)},'files':False}})+'\\n').encode())\nr=json.loads(s.makefile().readline())\ns.close()\nif not r.get('ok'):sys.exit(1)\nprint(r['data']['password'])\n`
  if (!fs.existsSync(script) || fs.readFileSync(script, 'utf8') !== source) {
    fs.writeFileSync(script, source, { mode: 0o700 })
  }
  return script
}

export function recordCloudHostHealth(id: string, status: NonNullable<CloudHost['status']>) {
  const hosts = load()
  const host = hosts.find((h) => h.id === id)
  if (host) {
    host.status = status
    save(hosts)
  }
  return status
}

const healthChecks = new Map<string, Promise<NonNullable<CloudHost['status']>>>()
const waitingHealthChecks: Array<() => void> = []
let activeHealthChecks = 0

/** Shared Teams and windows reuse one probe; background checks leave SSH capacity for employees. */
export async function checkCloudHost(id: string) {
  const existing = healthChecks.get(id)
  if (existing) return existing
  getCloudHost(id)
  const check = (async () => {
    if (activeHealthChecks >= 3) await new Promise<void>((resolve) => waitingHealthChecks.push(resolve))
    else activeHealthChecks++
    try {
      const host = getCloudHost(id)
      let status: NonNullable<CloudHost['status']>
      try {
        const { pingRemote } = await import('./tunnel')
        await pingRemote(cloudHostTarget(id))
        status = {
          connected: true,
          checkedAt: Date.now(),
          environment: { os: host.os, distribution: host.distribution },
        }
      } catch (error) {
        status = { connected: false, checkedAt: Date.now(), error: (error as Error).message }
      }
      return recordCloudHostHealth(id, status)
    } finally {
      const next = waitingHealthChecks.shift()
      if (next) next()
      else activeHealthChecks--
    }
  })()
  healthChecks.set(id, check)
  try {
    return await check
  } finally {
    healthChecks.delete(id)
  }
}

export function unbracketSshAddress(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function parseSshKeyscanOutput(
  stdout: string,
): Array<{ line: string; algorithm: string; fingerprint: string }> {
  const keys: Array<{ line: string; algorithm: string; fingerprint: string }> = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 3 || !parts[1] || !parts[2]) continue
    const [, algorithm, encoded] = parts
    if (encoded.length < 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) continue
    try {
      const decoded = Buffer.from(encoded, 'base64')
      if (decoded.length === 0) continue
      keys.push({
        line,
        algorithm,
        fingerprint: 'SHA256:' + createHash('sha256').update(decoded).digest('base64').replace(/=+$/, ''),
      })
    } catch {
      continue
    }
  }
  return keys
}

export async function cloudHostFingerprints(id: string) {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  const host = getCloudHost(id)
  if (
    !host.host ||
    host.host.startsWith('-') ||
    /[\0\r\n\s]/.test(host.host) ||
    !/^(?:[\w.-]+@)?[\w[\].:-]+$/.test(host.host)
  ) {
    throw new Error('请填写有效的 SSH 主机、IP 或 user@host')
  }
  let sshConfigArg = process.platform === 'win32' ? 'NUL' : '/dev/null'
  if (host.sshConfig) {
    const sshConfigPath = expandHomePath(host.sshConfig)
    if (!path.isAbsolute(sshConfigPath)) throw new Error('SSH 文件配置必须使用绝对路径或 ~/')
    assertValidSshConfigFile(sshConfigPath)
    sshConfigArg = sshConfigPath
  }
  const options = [
    '-G',
    '-F',
    sshConfigArg,
    ...(host.port ? ['-p', String(host.port)] : []),
    '--',
    host.host,
  ]
  const config = (await run('ssh', options, { timeout: 5000, windowsHide: true })).stdout
    .split(/\r?\n/)
    .map((line) => line.split(/\s+/, 2))
  const get = (name: string) => config.find(([key]) => key === name)?.[1]
  if ((get('proxyjump') && get('proxyjump') !== 'none') || host.jump) {
    throw new Error('跳板机指纹请先通过已有 SSH 工具确认并配置 known_hosts')
  }
  if (get('hostkeyalias') && get('hostkeyalias') !== 'none') {
    throw new Error('SSH HostKeyAlias 请使用已有 known_hosts 配置')
  }
  const rawAddress = (get('hostname') || host.host.split('@').at(-1) || '').trim()
  const address = unbracketSshAddress(rawAddress)
  if (!address || address.startsWith('-') || /[\0\r\n\s[\]]/.test(address)) {
    throw new Error('无效的 SSH 主机地址')
  }
  const portRaw = (get('port') || '22').trim()
  const portNum = Number(portRaw)
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error('SSH 端口必须在 1–65535 之间')
  }
  const result = await run('ssh-keyscan', ['-T', '5', '-p', String(portNum), '--', address], {
    timeout: 10000,
    maxBuffer: 128 * 1024,
    windowsHide: true,
  })
  const keys = parseSshKeyscanOutput(result.stdout)
  if (!keys.length) throw new Error('没有取得 SSH 主机指纹，请检查地址、端口及网络')
  return keys
}

export async function trustCloudHostFingerprint(id: string, fingerprint: string) {
  const key = (await cloudHostFingerprints(id)).find((key) => key.fingerprint === fingerprint)
  if (!key) throw new Error('主机指纹已变化或不匹配，未信任。请核对服务器指纹后重试。')
  const directory_ = path.join(directory, 'known_hosts')
  fs.mkdirSync(directory_, { recursive: true, mode: 0o700 })
  const file_ = path.join(directory_, id)
  fs.writeFileSync(file_, key.line + '\n', { mode: 0o600 })
  return file_
}

export function validateCloudHostPatch(id: string, patch: Record<string, any>) {
  const previous = load().find((h) => h.id === id)
  if (!previous) throw new Error('Unknown cloud host')
  return publicHost(fields({ ...patch, password: undefined }, previous))
}
