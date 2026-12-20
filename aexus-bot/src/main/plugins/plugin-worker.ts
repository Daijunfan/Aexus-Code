import { AsyncLocalStorage } from 'node:async_hooks'
import rawFs from 'node:fs'
import rawFsPromises from 'node:fs/promises'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export type PluginWorkerInit = {
  pluginId: string
  entryFile: string
  pluginRoot: string
  workspace: string
  workspaceBase?: string
  allowNetwork?: boolean
  declaredHostCommands: readonly string[]
}

export type PluginWorkerRequest =
  | { id: number; op: 'init'; payload: PluginWorkerInit }
  | { id: number; op: 'invoke'; method: string; args: Record<string, unknown> }
  | { id: number; op: 'dispose' }

export type PluginWorkerCallback =
  | { id: number; op: 'hostRpc'; cmd: string; args?: Record<string, unknown>; parentId?: number }

export type PluginWorkerResponse =
  | { id: number; ok: true; result?: unknown }
  | { id: number; ok: false; error: string; code?: string }

export type PluginWorkerEventNotification = {
  op: 'pluginEvent'
  subId: number
  event: unknown
}

const SANDBOX_BINDINGS_SYMBOL = Symbol.for('aexus.pluginWorker.sandboxBindings')
const SYNTHETIC_SANDBOX_FS_URL = 'aexus-sandbox:fs'
const SYNTHETIC_SANDBOX_FS_PROMISES_URL = 'aexus-sandbox:fs/promises'
const SYNTHETIC_SANDBOX_PROCESS_URL = 'aexus-sandbox:process'

const SAFE_SANDBOX_BUILTINS = new Set<string>([
  'assert', 'assert/strict', 'buffer', 'crypto', 'events',
  'path', 'path/posix', 'path/win32', 'querystring',
  'stream', 'stream/promises', 'stream/web', 'string_decoder',
  'timers', 'timers/promises', 'url', 'util', 'zlib',
])

const NETWORK_SANDBOX_BUILTINS = new Set<string>([
  'http', 'https', 'http2', 'net', 'tls', 'dns', 'dns/promises', 'dgram',
])

function buildSyntheticEsmSource(slotKey: 'fs' | 'fsPromises' | 'process', exportNames: readonly string[]): string {
  const lines = [
    `const mod = globalThis[Symbol.for('aexus.pluginWorker.sandboxBindings')].${slotKey};`,
    'export default mod;',
  ]
  for (const name of exportNames) {
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && name !== 'default') {
      lines.push(`export const ${name} = mod[${JSON.stringify(name)}];`)
    }
  }
  return `${lines.join('\n')}\n`
}

const MAX_SYMLINK_DEPTH = 40

function safeLstatLocal(target: string): rawFs.Stats | undefined {
  try {
    return rawFs.lstatSync(target, { throwIfNoEntry: false })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw err
  }
}

function normalizeRootForWorker(rootPath: string): string {
  const abs = path.resolve(rootPath)
  try {
    return rawFs.realpathSync(abs)
  } catch {
    return abs
  }
}

function canonicalizePathLocal(target: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw Object.assign(new Error('Too many levels of symbolic links'), { code: 'ELOOP' })
  }
  const abs = path.resolve(target)
  try {
    return rawFs.realpathSync(abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') throw err
  }
  const suffix: string[] = []
  let cursor = abs
  let lstat = safeLstatLocal(cursor)
  while (!lstat) {
    const parent = path.dirname(cursor)
    if (parent === cursor) return abs
    suffix.unshift(path.basename(cursor))
    cursor = parent
    lstat = safeLstatLocal(cursor)
  }
  if (lstat.isSymbolicLink()) {
    try {
      const resolved = rawFs.realpathSync(cursor)
      return suffix.length ? path.join(resolved, ...suffix) : resolved
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') throw err
      const linkTarget = rawFs.readlinkSync(cursor)
      const canonicalParent = canonicalizePathLocal(path.dirname(cursor), depth + 1)
      const nextTarget = path.resolve(canonicalParent, linkTarget)
      const combined = suffix.length ? path.join(nextTarget, ...suffix) : nextTarget
      return canonicalizePathLocal(combined, depth + 1)
    }
  }
  try {
    const resolved = rawFs.realpathSync(cursor)
    return suffix.length ? path.join(resolved, ...suffix) : resolved
  } catch {
    return abs
  }
}

function isInsideCanonical(canonicalRoot: string, candidate: string, allowEqual: boolean): boolean {
  try {
    const rhs = canonicalizePathLocal(candidate)
    const rel = path.relative(canonicalRoot, rhs)
    if (!rel) return allowEqual
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  } catch {
    return false
  }
}

function resolvePluginPackageFile(canonicalPluginRoot: string, relative: string): string {
  if (!relative || path.isAbsolute(relative) || relative.includes('\0')) {
    throw new Error('Plugin paths must be relative')
  }
  const segments = relative.split(/[\\/]+/).filter(Boolean)
  if (!segments.length || segments.some((s) => s === '..')) {
    throw new Error('Plugin entry escapes its package')
  }
  let cursor = canonicalPluginRoot
  for (const seg of segments) {
    if (seg === '.') continue
    cursor = path.join(cursor, seg)
    const st = safeLstatLocal(cursor)
    if (!st || st.isSymbolicLink()) {
      throw new Error('Plugin entry escapes its package')
    }
  }
  const file = rawFs.realpathSync(path.resolve(canonicalPluginRoot, relative))
  if (!file.startsWith(canonicalPluginRoot + path.sep) || !rawFs.statSync(file).isFile()) {
    throw new Error('Plugin entry escapes its package')
  }
  return file
}

function probePluginPackageModule(
  canonicalPluginRoot: string,
  baseDir: string,
  specifier: string,
  extensions: readonly string[],
  notFoundLabel: string,
): string {
  const absBase = path.isAbsolute(specifier) ? path.resolve(specifier) : path.resolve(baseDir, specifier)
  const candidateRel = path.relative(canonicalPluginRoot, absBase)
  if (!candidateRel || path.isAbsolute(candidateRel) || candidateRel.includes('\0')) {
    throw new Error('Plugin entry escapes its package')
  }
  const baseSegments = candidateRel.split(/[\\/]+/).filter(Boolean)
  if (!baseSegments.length || baseSegments.some((s) => s === '..')) {
    throw new Error('Plugin entry escapes its package')
  }
  let cursor = canonicalPluginRoot
  for (const seg of baseSegments) {
    if (seg === '.') continue
    cursor = path.join(cursor, seg)
    const st = safeLstatLocal(cursor)
    if (!st) break
    if (st.isSymbolicLink()) {
      throw new Error('Plugin entry escapes its package')
    }
  }
  const candidates = [
    candidateRel,
    ...extensions.map((ext) => `${candidateRel}${ext}`),
    ...extensions.filter((ext) => ext !== '.json').map((ext) => path.join(candidateRel, `index${ext}`)),
  ]
  for (const rel of candidates) {
    const fullCandidate = path.resolve(canonicalPluginRoot, rel)
    const st = safeLstatLocal(fullCandidate)
    if (!st) continue
    if (st.isSymbolicLink()) {
      throw new Error('Plugin entry escapes its package')
    }
    if (!st.isFile()) continue
    return resolvePluginPackageFile(canonicalPluginRoot, rel)
  }
  throw new Error(`${notFoundLabel}: ${specifier}`)
}

function normalizeFsTarget(target: rawFs.PathLike, cwd: string): string {
  if (typeof target === 'string') return path.resolve(cwd, target)
  if (Buffer.isBuffer(target)) return path.resolve(cwd, target.toString('utf8'))
  if (target instanceof URL) return path.resolve(cwd, fileURLToPath(target))
  throw new Error('Unsupported filesystem path argument in plugin sandbox')
}

function createScopedFsModules(options: {
  cwd: string
  readRoots: string[]
  writeRoots: string[]
}) {
  const readRoots = options.readRoots.filter(Boolean).map((r) => normalizeRootForWorker(r))
  const writeRoots = options.writeRoots.filter(Boolean).map((r) => normalizeRootForWorker(r))

  const check = (rawPath: rawFs.PathLike, write: boolean): string => {
    const resolved = normalizeFsTarget(rawPath, options.cwd)
    if (resolved.includes('\0')) throw new Error('Invalid NUL byte in plugin path')
    const roots = write ? writeRoots : readRoots
    if (!roots.some((root) => isInsideCanonical(root, resolved, true))) {
      throw new Error('Plugin filesystem access escapes allowed workspace boundary')
    }
    if (write) {
      const st = safeLstatLocal(resolved)
      if (st?.isSymbolicLink()) {
        throw new Error('Plugin cannot write through symbolic links')
      }
    }
    return resolved
  }

  /**
   * `CAT2-02` Gap 2 fix: `lstat` / `lstatSync` must verify canonical parent containment
   * (`isInsideCanonical(root, canonicalParent, true)`) rather than lexical `realpath: false`,
   * preventing symlinked subdirectories inside a workspace from probing arbitrary external paths.
   */
  const checkLstat = (rawPath: rawFs.PathLike): string => {
    const resolved = normalizeFsTarget(rawPath, options.cwd)
    if (resolved.includes('\0')) throw new Error('Invalid NUL byte in plugin path')
    if (readRoots.includes(resolved)) return resolved
    const parentDir = path.dirname(resolved)
    const leafName = path.basename(resolved)
    let canonicalParent: string
    try {
      canonicalParent = canonicalizePathLocal(parentDir)
    } catch {
      throw new Error('Plugin filesystem access escapes allowed workspace boundary')
    }
    if (!readRoots.some((root) => isInsideCanonical(root, canonicalParent, true))) {
      throw new Error('Plugin filesystem access escapes allowed workspace boundary')
    }
    return path.join(canonicalParent, leafName)
  }

  const scopedPromises = Object.freeze({
    readFile: (p: rawFs.PathLike, opts?: any) => rawFsPromises.readFile(check(p, false), opts),
    readdir: (p: rawFs.PathLike, opts?: any) => rawFsPromises.readdir(check(p, false), opts),
    stat: (p: rawFs.PathLike, opts?: any) => rawFsPromises.stat(check(p, false), opts),
    lstat: (p: rawFs.PathLike, opts?: any) => rawFsPromises.lstat(checkLstat(p), opts),
    access: (p: rawFs.PathLike, mode?: number) => rawFsPromises.access(check(p, false), mode),
    realpath: (p: rawFs.PathLike, opts?: any) => rawFsPromises.realpath(check(p, false), opts),
    writeFile: (p: rawFs.PathLike, data: any, opts?: any) => rawFsPromises.writeFile(check(p, true), data, opts),
    appendFile: (p: rawFs.PathLike, data: any, opts?: any) => rawFsPromises.appendFile(check(p, true), data, opts),
    mkdir: (p: rawFs.PathLike, opts?: any) => rawFsPromises.mkdir(check(p, true), opts),
    rm: (p: rawFs.PathLike, opts?: any) => rawFsPromises.rm(check(p, true), opts),
    rmdir: (p: rawFs.PathLike, opts?: any) => rawFsPromises.rmdir(check(p, true), opts),
    unlink: (p: rawFs.PathLike) => rawFsPromises.unlink(check(p, true)),
    rename: (oldP: rawFs.PathLike, newP: rawFs.PathLike) => rawFsPromises.rename(check(oldP, true), check(newP, true)),
    copyFile: (src: rawFs.PathLike, dest: rawFs.PathLike, mode?: number) =>
      rawFsPromises.copyFile(check(src, false), check(dest, true), mode),
    utimes: (p: rawFs.PathLike, atime: rawFs.TimeLike, mtime: rawFs.TimeLike) =>
      rawFsPromises.utimes(check(p, true), atime, mtime),
  })

  const scopedSync = Object.freeze({
    constants: rawFs.constants,
    promises: scopedPromises,
    existsSync: (p: rawFs.PathLike) => {
      try {
        return rawFs.existsSync(check(p, false))
      } catch {
        return false
      }
    },
    readFileSync: (p: rawFs.PathLike, opts?: any) => rawFs.readFileSync(check(p, false), opts),
    readdirSync: (p: rawFs.PathLike, opts?: any) => rawFs.readdirSync(check(p, false), opts),
    statSync: (p: rawFs.PathLike, opts?: any) => rawFs.statSync(check(p, false), opts),
    lstatSync: (p: rawFs.PathLike, opts?: any) => rawFs.lstatSync(checkLstat(p), opts),
    realpathSync: (p: rawFs.PathLike, opts?: any) => rawFs.realpathSync(check(p, false), opts),
    writeFileSync: (p: rawFs.PathLike, data: any, opts?: any) => rawFs.writeFileSync(check(p, true), data, opts),
    appendFileSync: (p: rawFs.PathLike, data: any, opts?: any) => rawFs.appendFileSync(check(p, true), data, opts),
    mkdirSync: (p: rawFs.PathLike, opts?: any) => rawFs.mkdirSync(check(p, true), opts),
    rmSync: (p: rawFs.PathLike, opts?: any) => rawFs.rmSync(check(p, true), opts),
    rmdirSync: (p: rawFs.PathLike, opts?: any) => rawFs.rmdirSync(check(p, true), opts),
    unlinkSync: (p: rawFs.PathLike) => rawFs.unlinkSync(check(p, true)),
    renameSync: (oldP: rawFs.PathLike, newP: rawFs.PathLike) => rawFs.renameSync(check(oldP, true), check(newP, true)),
    copyFileSync: (src: rawFs.PathLike, dest: rawFs.PathLike, mode?: number) =>
      rawFs.copyFileSync(check(src, false), check(dest, true), mode),
    createReadStream: (p: rawFs.PathLike, opts?: any) => rawFs.createReadStream(check(p, false), opts),
    createWriteStream: (p: rawFs.PathLike, opts?: any) => rawFs.createWriteStream(check(p, true), opts),
  })

  return { scopedSync, scopedPromises }
}

function startPluginWorkerLoop(): void {
  const realProcess = process
  const rawSend = realProcess.send!.bind(realProcess)
  const rawExit = realProcess.exit.bind(realProcess)
  const rawExecutable = realProcess.execPath
  const activeCallStore = new AsyncLocalStorage<number>()

  delete realProcess.env.AEXUS_BOT_PLUGIN_WORKER

  const sendMessage = (msg: PluginWorkerResponse | PluginWorkerCallback | PluginWorkerEventNotification) => {
    try {
      rawSend(msg)
    } catch {
      /* Parent IPC channel closed */
    }
  }

  let initialized = false
  let pluginCore: any = null
  let nextHostRpcId = 1
  const pendingHostRpcs = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>()
  const subscriptions = new Map<number, () => void>()

  const lockDownRuntime = (payload: PluginWorkerInit) => {
    const canonicalPluginRoot = rawFs.realpathSync(payload.pluginRoot)
    const canonicalEntry = resolvePluginPackageFile(
      canonicalPluginRoot,
      path.relative(canonicalPluginRoot, path.resolve(payload.entryFile)),
    )
    const allowNetwork = payload.allowNetwork === true
    const { scopedSync, scopedPromises } = createScopedFsModules({
      cwd: payload.workspace,
      readRoots: [payload.workspace, ...(payload.workspaceBase ? [payload.workspaceBase] : []), canonicalPluginRoot],
      writeRoots: [payload.workspace, ...(payload.workspaceBase ? [payload.workspaceBase] : [])],
    })

    const builtinLoaderRequire = createRequire(canonicalEntry)
    const safeBuiltinsCache = new Map<string, unknown>()
    for (const builtinName of SAFE_SANDBOX_BUILTINS) {
      safeBuiltinsCache.set(builtinName, builtinLoaderRequire(`node:${builtinName}`))
    }
    if (allowNetwork) {
      for (const netBuiltin of NETWORK_SANDBOX_BUILTINS) {
        safeBuiltinsCache.set(netBuiltin, builtinLoaderRequire(`node:${netBuiltin}`))
      }
    }

    const safeGetBuiltinModule = (specifier: string): unknown => {
      if (typeof specifier !== 'string' || !specifier) {
        throw new Error('Invalid builtin module specifier')
      }
      const normalized = specifier.startsWith('node:') ? specifier.slice(5) : specifier
      if (normalized === 'fs') return scopedSync
      if (normalized === 'fs/promises') return scopedPromises
      if (safeBuiltinsCache.has(normalized)) return safeBuiltinsCache.get(normalized)
      throw new Error(`Installed plugin cannot access privileged builtin module: ${specifier}`)
    }

    if (!allowNetwork) {
      function denyNetwork(): never {
        throw new Error('Network access is disabled in plugin sandbox')
      }
      for (const netGlobal of ['fetch', 'WebSocket'] as const) {
        try {
          delete (globalThis as Record<string, unknown>)[netGlobal]
          Object.defineProperty(globalThis, netGlobal, {
            value: denyNetwork,
            writable: false,
            configurable: false,
          })
        } catch {}
      }
    } else {
      try {
        void globalThis.fetch
        void globalThis.WebSocket
      } catch {}
    }

    // Harden `realProcess` dangerous C++ bridge hooks and replace `globalThis.process` with a frozen
    // `safeProcess` facade so untrusted code cannot forge IPC frames, access host env, or load privileged built-ins.
    const denyProc = (apiName: string) => () => {
      throw new Error(`Installed plugin cannot invoke privileged process.${apiName}`)
    }
    const lockedRealProps: Record<string, PropertyDescriptor> = {
      getBuiltinModule: { value: safeGetBuiltinModule, writable: false, configurable: false, enumerable: false },
      binding: { value: denyProc('binding'), writable: false, configurable: false, enumerable: false },
      _linkedBinding: { value: denyProc('_linkedBinding'), writable: false, configurable: false, enumerable: false },
      dlopen: { value: denyProc('dlopen'), writable: false, configurable: false, enumerable: false },
      kill: { value: denyProc('kill'), writable: false, configurable: false, enumerable: false },
      _kill: { value: denyProc('_kill'), writable: false, configurable: false, enumerable: false },
      chdir: { value: denyProc('chdir'), writable: false, configurable: false, enumerable: false },
      abort: { value: denyProc('abort'), writable: false, configurable: false, enumerable: false },
      mainModule: { value: undefined, writable: false, configurable: false, enumerable: false },
      env: { value: Object.freeze({}), writable: false, configurable: false, enumerable: true },
    }
    for (const [prop, desc] of Object.entries(lockedRealProps)) {
      try {
        Object.defineProperty(realProcess, prop, desc)
      } catch {
        /* Property already non-configurable */
      }
    }

    const safeProcess = Object.freeze({
      platform: realProcess.platform,
      arch: realProcess.arch,
      version: realProcess.version,
      versions: Object.freeze({ ...realProcess.versions }),
      pid: realProcess.pid,
      cwd: () => payload.workspace,
      env: Object.freeze({}),
      argv: Object.freeze([rawExecutable, canonicalEntry]),
      nextTick: realProcess.nextTick.bind(realProcess),
      hrtime: realProcess.hrtime,
      getBuiltinModule: safeGetBuiltinModule,
      binding: denyProc('binding'),
      _linkedBinding: denyProc('_linkedBinding'),
      dlopen: denyProc('dlopen'),
      kill: denyProc('kill'),
      chdir: denyProc('chdir'),
      exit: denyProc('exit'),
      abort: denyProc('abort'),
    })
    safeBuiltinsCache.set('process', safeProcess)

    try {
      Object.defineProperty(globalThis, 'process', {
        value: safeProcess,
        writable: false,
        configurable: false,
        enumerable: false,
      })
    } catch {}

    Object.defineProperty(globalThis, SANDBOX_BINDINGS_SYMBOL, {
      value: Object.freeze({
        fs: scopedSync,
        fsPromises: scopedPromises,
        process: safeProcess,
      }),
      writable: false,
      configurable: false,
      enumerable: false,
    })

    try {
      Object.defineProperty(Error, 'prepareStackTrace', {
        value: undefined,
        writable: false,
        configurable: false,
      })
    } catch {}

    type HookResult = { url: string; format?: string; shortCircuit?: boolean }
    type LoadResult = { format: string; source?: unknown; shortCircuit?: boolean }
    const moduleAny = Module as unknown as {
      _load: (request: string, parent: { filename?: string } | null | undefined, isMain: boolean) => unknown
      registerHooks?: (hooks: {
        resolve: (specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c?: unknown) => HookResult) => HookResult
        load: (url: string, context: { format?: string | null }, nextLoad: (u: string, c?: unknown) => LoadResult) => LoadResult
      }) => unknown
      register?: (specifier: string) => void
    }
    const originalModuleLoad = moduleAny._load
    const sandboxedModuleLoad = function sandboxedModuleLoad(
      this: unknown,
      request: string,
      parent: { filename?: string } | null | undefined,
      _isMain: boolean,
    ): unknown {
      if (typeof request !== 'string' || !request || request.includes('\0')) throw new Error('Invalid module specifier')
      if (request === canonicalEntry) return originalModuleLoad.call(this, canonicalEntry, parent, false)
      if (request.startsWith('./') || request.startsWith('../') || path.isAbsolute(request)) {
        const parentFile =
          parent?.filename && isInsideCanonical(canonicalPluginRoot, parent.filename, false) ? parent.filename : undefined
        const baseDir = parentFile ? path.dirname(parentFile) : canonicalPluginRoot
        const verified = probePluginPackageModule(
          canonicalPluginRoot,
          baseDir,
          request,
          ['.cjs', '.js', '.json', '.mjs'],
          'Plugin relative module not found or outside package',
        )
        return originalModuleLoad.call(this, verified, parent, false)
      }
      const normalized = request.startsWith('node:') ? request.slice(5) : request
      if (normalized === 'fs') return scopedSync
      if (normalized === 'fs/promises') return scopedPromises
      if (normalized === 'process') return safeProcess
      if (safeBuiltinsCache.has(normalized)) return safeBuiltinsCache.get(normalized)
      throw new Error(`Installed plugin cannot require privileged module: ${request}`)
    }
    moduleAny._load = sandboxedModuleLoad

    // Fail-closed ESM loader boundary (`Module.registerHooks`): enforce identical allowlist,
    // network lock, and symlink-free package containment across `.mjs` entrypoints and dynamic `import()`.
    const registerHooksFn = moduleAny.registerHooks
    if (typeof registerHooksFn !== 'function') {
      if (canonicalEntry.endsWith('.mjs') || typeof moduleAny.register !== 'function') {
        throw new Error('ESM plugin sandbox requires Node Module.registerHooks')
      }
      try {
        const denyHookSource =
          "export async function resolve(specifier) { throw new Error('Dynamic ESM import() is disabled without Module.registerHooks: ' + specifier); }\n"
        moduleAny.register(`data:text/javascript,${encodeURIComponent(denyHookSource)}`)
      } catch {
        throw new Error('ESM plugin sandbox requires Node Module.registerHooks')
      }
    } else {
      const fsEsmSource = buildSyntheticEsmSource('fs', Object.keys(scopedSync))
      const fsPromisesEsmSource = buildSyntheticEsmSource('fsPromises', Object.keys(scopedPromises))
      const processEsmSource = buildSyntheticEsmSource('process', Object.keys(safeProcess))

      registerHooksFn.call(Module, {
        resolve(specifier, context, nextResolve) {
          if (typeof specifier !== 'string' || !specifier || specifier.includes('\0')) {
            throw new Error('Invalid ESM module specifier')
          }
          const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(specifier) && !path.win32.isAbsolute(specifier)
          if (hasScheme && !specifier.startsWith('node:') && !specifier.startsWith('file:')) {
            throw new Error(`Installed plugin cannot import unsupported URL scheme: ${specifier}`)
          }
          if (specifier.startsWith('file:')) {
            let targetPath: string
            try {
              targetPath = fileURLToPath(specifier)
            } catch {
              throw new Error(`Plugin entry escapes its package: ${specifier}`)
            }
            const verified = resolvePluginPackageFile(canonicalPluginRoot, path.relative(canonicalPluginRoot, targetPath))
            return { url: pathToFileURL(verified).href, shortCircuit: true }
          }
          if (specifier.startsWith('./') || specifier.startsWith('../') || path.isAbsolute(specifier)) {
            let baseDir = canonicalPluginRoot
            if (typeof context?.parentURL === 'string' && context.parentURL.startsWith('file:')) {
              try {
                const parentFile = fileURLToPath(context.parentURL)
                if (isInsideCanonical(canonicalPluginRoot, parentFile, false)) baseDir = path.dirname(parentFile)
              } catch {}
            }
            const verified = probePluginPackageModule(
              canonicalPluginRoot,
              baseDir,
              specifier,
              ['.mjs', '.cjs', '.js', '.json'],
              'Plugin ESM module not found or outside package',
            )
            return { url: pathToFileURL(verified).href, shortCircuit: true }
          }
          const normalized = specifier.startsWith('node:') ? specifier.slice(5) : specifier
          if (normalized === 'fs') return { url: SYNTHETIC_SANDBOX_FS_URL, shortCircuit: true }
          if (normalized === 'fs/promises') return { url: SYNTHETIC_SANDBOX_FS_PROMISES_URL, shortCircuit: true }
          if (normalized === 'process') return { url: SYNTHETIC_SANDBOX_PROCESS_URL, shortCircuit: true }
          if (SAFE_SANDBOX_BUILTINS.has(normalized) || (allowNetwork && NETWORK_SANDBOX_BUILTINS.has(normalized))) {
            return nextResolve(`node:${normalized}`, context)
          }
          throw new Error(`Installed plugin cannot import privileged module: ${specifier}`)
        },
        load(url, context, nextLoad) {
          if (url === SYNTHETIC_SANDBOX_FS_URL) return { format: 'module', shortCircuit: true, source: fsEsmSource }
          if (url === SYNTHETIC_SANDBOX_FS_PROMISES_URL) return { format: 'module', shortCircuit: true, source: fsPromisesEsmSource }
          if (url === SYNTHETIC_SANDBOX_PROCESS_URL) return { format: 'module', shortCircuit: true, source: processEsmSource }
          if (url.startsWith('node:')) {
            const normalized = url.slice(5)
            if (
              normalized === 'fs' ||
              normalized === 'fs/promises' ||
              normalized === 'process' ||
              (!SAFE_SANDBOX_BUILTINS.has(normalized) && !(allowNetwork && NETWORK_SANDBOX_BUILTINS.has(normalized)))
            ) {
              throw new Error(`Installed plugin cannot load privileged builtin module: ${url}`)
            }
            return nextLoad(url, context)
          }
          if (url.startsWith('file:')) {
            let filePath: string
            try {
              filePath = fileURLToPath(url)
            } catch {
              throw new Error(`Invalid plugin file URL: ${url}`)
            }
            resolvePluginPackageFile(canonicalPluginRoot, path.relative(canonicalPluginRoot, filePath))
            return nextLoad(url, context)
          }
          throw new Error(`Installed plugin cannot load unsupported module URL: ${url}`)
        },
      })
    }

    // Seal `Module` (`module.constructor` in CJS plugins) so untrusted `.cjs` code cannot push LIFO hooks
    // ahead of our `Module.registerHooks` sandbox or overwrite `Module._load`.
    const denyModuleApi = (api: string) => () => {
      throw new Error(`Installed plugin cannot invoke privileged Module.${api}`)
    }
    try {
      Object.defineProperty(Module, '_load', { value: sandboxedModuleLoad, writable: false, configurable: false })
    } catch {}
    for (const api of ['registerHooks', 'register', 'syncBuiltinESMExports', '_preloadModules', 'enableCompileCache']) {
      try {
        Object.defineProperty(Module, api, { value: denyModuleApi(api), writable: false, configurable: false })
      } catch {}
    }

    return { canonicalPluginRoot, canonicalEntry, pluginRequire: builtinLoaderRequire }
  }

  const requestHostFromWorker = (req: { cmd: string; args?: Record<string, unknown> }): Promise<unknown> => {
    if (!req || typeof req !== 'object' || typeof req.cmd !== 'string' || !req.cmd.trim()) {
      return Promise.reject(new Error('Invalid plugin host request'))
    }
    const id = nextHostRpcId++
    const parentId = activeCallStore.getStore()
    return new Promise((resolve, reject) => {
      pendingHostRpcs.set(id, { resolve, reject })
      sendMessage({
        id,
        op: 'hostRpc',
        cmd: req.cmd,
        ...(req.args !== undefined ? { args: req.args } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
      })
    })
  }

  realProcess.on('message', async (rawMsg: any) => {
    if (!rawMsg || typeof rawMsg !== 'object') return

    // Host RPC response returning from Main to Worker
    if (rawMsg.op === 'hostRpcReply' && typeof rawMsg.id === 'number') {
      const pending = pendingHostRpcs.get(rawMsg.id)
      if (!pending) return
      pendingHostRpcs.delete(rawMsg.id)
      if (rawMsg.ok) pending.resolve(rawMsg.result)
      else pending.reject(new Error(String(rawMsg.error ?? 'Host RPC failed')))
      return
    }

    const msg = rawMsg as PluginWorkerRequest
    if (typeof msg.id !== 'number' || typeof msg.op !== 'string') return

    if (msg.op === 'init') {
      if (initialized) {
        sendMessage({ id: msg.id, ok: false, error: 'Plugin worker already initialized' })
        return
      }
      initialized = true
      try {
        const { canonicalPluginRoot, canonicalEntry, pluginRequire } = lockDownRuntime(msg.payload)
        const loaded = canonicalEntry.endsWith('.mjs')
          ? await import(pathToFileURL(canonicalEntry).href)
          : pluginRequire(canonicalEntry)
        const factory = loaded?.createPlugin ? loaded : loaded?.default
        if (typeof factory?.createPlugin !== 'function') {
          throw new Error('Plugin must export createPlugin(context)')
        }
        pluginCore = await activeCallStore.run(msg.id, async () =>
          factory.createPlugin({
            workspace: msg.payload.workspace,
            workspaceBase: msg.payload.workspaceBase,
            pluginRoot: canonicalPluginRoot,
            executable: rawExecutable,
            requestHost: requestHostFromWorker,
          }),
        )
        if (!pluginCore || typeof pluginCore.request !== 'function') {
          throw new Error('Plugin must implement request()')
        }
        sendMessage({
          id: msg.id,
          ok: true,
          result: {
            capabilities: {
              resources: typeof pluginCore.resources === 'function',
              requestScoped: typeof pluginCore.requestScoped === 'function',
              subscribe: typeof pluginCore.subscribe === 'function',
              readAsset: typeof pluginCore.readAsset === 'function',
              close: typeof pluginCore.close === 'function',
            },
          },
        })
      } catch (err) {
        sendMessage({
          id: msg.id,
          ok: false,
          error: (err as Error)?.message || String(err),
          code: (err as NodeJS.ErrnoException)?.code,
        })
      }
      return
    }

    if (msg.op === 'invoke') {
      if (!pluginCore) {
        sendMessage({ id: msg.id, ok: false, error: 'Plugin worker is not initialized' })
        return
      }
      try {
        const result = await activeCallStore.run(msg.id, async () => {
          const args = msg.args ?? {}
          switch (msg.method) {
            case 'request':
              return await pluginCore.request(args.request)
            case 'requestScoped':
              if (typeof pluginCore.requestScoped !== 'function') {
                throw new Error('This plugin requires explicit content authorization')
              }
              return await pluginCore.requestScoped(args.request, args.scope)
            case 'resources':
              if (typeof pluginCore.resources !== 'function') {
                throw new Error('This plugin has no content authorization catalog')
              }
              return await pluginCore.resources()
            case 'readAsset': {
              if (typeof pluginCore.readAsset !== 'function') {
                throw new Error('This plugin has no asset reader')
              }
              const asset = await pluginCore.readAsset(String(args.path ?? ''))
              return {
                bytesBase64: Buffer.from(asset.bytes).toString('base64'),
                mimeType: String(asset.mimeType ?? 'application/octet-stream'),
              }
            }
            case 'subscribe': {
              if (typeof pluginCore.subscribe !== 'function') {
                return { subscribed: false }
              }
              const subId = Number(args.subId)
              const unsub = await pluginCore.subscribe(
                (event: unknown) => {
                  sendMessage({ op: 'pluginEvent', subId, event })
                },
                args.options as { stateMode?: 'full' | 'delta'; initialState?: boolean } | undefined,
              )
              if (typeof unsub === 'function') {
                subscriptions.set(subId, unsub)
              }
              return { subscribed: true }
            }
            case 'unsubscribe': {
              const subId = Number(args.subId)
              const unsub = subscriptions.get(subId)
              subscriptions.delete(subId)
              unsub?.()
              return { unsubscribed: true }
            }
            default:
              throw new Error(`Unsupported plugin worker operation: ${msg.method}`)
          }
        })
        sendMessage({ id: msg.id, ok: true, result })
      } catch (err) {
        sendMessage({
          id: msg.id,
          ok: false,
          error: (err as Error)?.message || String(err),
          code: (err as NodeJS.ErrnoException)?.code,
        })
      }
      return
    }

    if (msg.op === 'dispose') {
      try {
        for (const unsub of subscriptions.values()) {
          try {
            unsub()
          } catch {}
        }
        subscriptions.clear()
        await pluginCore?.close?.()
        sendMessage({ id: msg.id, ok: true })
      } catch (err) {
        sendMessage({ id: msg.id, ok: false, error: (err as Error)?.message || String(err) })
      } finally {
        rawExit(0)
      }
    }
  })

  realProcess.on('disconnect', () => {
    rawExit(0)
  })
}

if (typeof process.send === 'function' && process.env.AEXUS_BOT_PLUGIN_WORKER === '1') {
  startPluginWorkerLoop()
}
