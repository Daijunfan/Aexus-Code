import fs from 'node:fs'
import path from 'node:path'

let cachedAppRoot: { envKey: string; root: string; version: string } | null = null

function resolveAppPackage(): { root: string; version: string } {
  const envKey = `${__dirname}\0${process.env.AEXUS_BOT_PACKAGE_ROOT ?? ''}`
  if (cachedAppRoot && cachedAppRoot.envKey === envKey) return cachedAppRoot
  for (const start of [__dirname, process.env.AEXUS_BOT_PACKAGE_ROOT, process.cwd()].filter(Boolean) as string[]) {
    for (let current = start; ; current = path.dirname(current)) {
      const file = path.join(current, 'package.json')
      try {
        const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (pkg.name === 'aexus-bot') {
          cachedAppRoot = { envKey, root: current, version: String(pkg.version) }
          return cachedAppRoot
        }
      } catch {}
      if (path.dirname(current) === current) break
    }
  }
  throw Error('Aexus Bot package resources are missing')
}

/** Resolve resources in development, a standalone server, or an installed ASAR. */
export function applicationRoot(): string {
  return resolveAppPackage().root
}
export const rendererDirectory = () => path.join(applicationRoot(), 'out', 'renderer')
export const applicationVersion = () => resolveAppPackage().version

/** Resolve standalone PDF/document preview worker path (unpacked when running from ASAR). */
export function previewWorkerPath(): string {
  const root = applicationRoot()
  if (root.endsWith('.asar') || root.includes('.asar' + path.sep)) {
    const unpacked = root.replace(/\.asar(?=$|[\\/])/, '.asar.unpacked')
    const candidate = path.join(unpacked, 'resources', 'preview-worker', 'preview-worker.cjs')
    if (fs.existsSync(candidate)) return candidate
  }
  return path.join(root, 'resources', 'preview-worker', 'preview-worker.cjs')
}
