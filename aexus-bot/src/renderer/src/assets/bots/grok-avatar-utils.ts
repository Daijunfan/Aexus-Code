/**
 * Official Grok Bot avatar shapes, colors, deterministic default hashing,
 * and overlapping cutout cluster geometry for Grok Groups.
 */

export const GROK_OFFICIAL_SHAPES = [
  'blob',
  'pebble',
  'bean',
  'egg',
  'squircle',
  'tablet',
  'capsule',
  'cylinder',
  'hex',
  'gem',
  'crystal',
  'wedge',
  'shield',
  'dome',
  'arch',
  'cloud',
  'teardrop',
  'leaf',
  'square',
  'sparkle',
  'clover',
  'flower',
  'heart',
  'house',
  'star',
] as const

export type GrokOfficialShape = (typeof GROK_OFFICIAL_SHAPES)[number]

export const GROK_OFFICIAL_COLORS = [
  { id: 'black', label: 'Black', hex: '#141416' },
  { id: 'brown', label: 'Brown', hex: '#936439' },
  { id: 'red', label: 'Red', hex: '#FF263C' },
  { id: 'orange', label: 'Orange', hex: '#FF6700' },
  { id: 'yellow', label: 'Yellow', hex: '#FF9800' },
  { id: 'green', label: 'Green', hex: '#00C972' },
  { id: 'cyan', label: 'Cyan', hex: '#00BCA6' },
  { id: 'blue', label: 'Blue', hex: '#1084FE' },
  { id: 'violet', label: 'Violet', hex: '#9159FE' },
  { id: 'magenta', label: 'Magenta', hex: '#FF309B' },
  { id: 'gray', label: 'Gray', hex: '#777777' },
] as const

export type GrokOfficialColor = (typeof GROK_OFFICIAL_COLORS)[number]['id']

const DEFAULT_SHAPE_POOL: readonly GrokOfficialShape[] = [
  'blob',
  'pebble',
  'squircle',
  'tablet',
  'wedge',
  'hex',
  'cloud',
  'teardrop',
]

const NON_BLACK_COLORS: readonly GrokOfficialColor[] = GROK_OFFICIAL_COLORS.filter(
  (c) => c.id !== 'black',
).map((c) => c.id)

const VALID_SHAPES = new Set<string>(GROK_OFFICIAL_SHAPES)
const VALID_COLORS = new Set<string>(GROK_OFFICIAL_COLORS.map((c) => c.id))

function fnv1a(input: string): number {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function defaultShapeForId(id: string): GrokOfficialShape {
  let t = fnv1a(id) | 0
  t = Math.imul(t ^ (t >>> 16), 73244475)
  t = Math.imul(t ^ (t >>> 13), 3266489909)
  const hash = (t ^ (t >>> 16)) >>> 0
  return DEFAULT_SHAPE_POOL[hash % DEFAULT_SHAPE_POOL.length] ?? 'blob'
}

function defaultColorForId(id: string): GrokOfficialColor {
  const salted = (fnv1a(id) ^ Math.imul(1, 2654435769)) >>> 0
  let s = ((salted ^ Math.imul(1, 2654435769)) >>> 0) + 1831565813
  s |= 0
  let r = Math.imul(s ^ (s >>> 15), 1 | s)
  r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
  const unit = ((r ^ (r >>> 14)) >>> 0) / 4294967296
  return NON_BLACK_COLORS[Math.floor(unit * NON_BLACK_COLORS.length)] ?? 'black'
}

/**
 * Resolve exact official Grok Bot shape & color.
 * Uses server-provided shape/color when valid, otherwise falls back to
 * the exact deterministic hash used by official Grok Bot for that agentId.
 */
export function resolveOfficialGrokAppearance(
  seed?: string | null,
  avatarShape?: string | null,
  avatarColor?: string | null,
): { shape: string; color: string } {
  const cleanShape = typeof avatarShape === 'string' ? avatarShape.trim().toLowerCase() : ''
  const cleanColor = typeof avatarColor === 'string' ? avatarColor.trim().toLowerCase() : ''
  const cleanSeed = typeof seed === 'string' ? seed.trim() : ''

  const shape = cleanShape && VALID_SHAPES.has(cleanShape)
    ? cleanShape
    : cleanSeed
      ? defaultShapeForId(cleanSeed)
      : 'blob'

  const color = cleanColor && VALID_COLORS.has(cleanColor)
    ? cleanColor
    : cleanSeed
      ? defaultColorForId(cleanSeed)
      : 'black'

  return { shape, color }
}

export type GroupAvatarCell = {
  /** Left position in % of frame (0..100) */
  x: number
  /** Top position in % of frame (0..100) */
  y: number
  /** Diameter in % of frame (0..100) */
  size: number
}

/**
 * Exact official Grok Bot group avatar cluster geometry (`VS({ count, frame })`):
 * - 1 member: full 100%
 * - 2 members: 2/3 diagonal overlap (0,0) & (1/3, 1/3)
 * - 3 members: 5/9 triangle cluster (top-center, bottom-left, bottom-right)
 * - 4+ members: 5/9 overlapping 2x2 cluster
 */
export function computeOfficialGroupCluster(count: number): GroupAvatarCell[] {
  if (count <= 1) {
    return [{ x: 0, y: 0, size: 100 }]
  }
  if (count === 2) {
    const size = (2 / 3) * 100
    const offset = 100 - size
    return [
      { x: 0, y: 0, size },
      { x: offset, y: offset, size },
    ]
  }
  const size = (5 / 9) * 100
  const offset = 100 - size
  if (count === 3) {
    return [
      { x: offset / 2, y: 0, size },
      { x: 0, y: offset, size },
      { x: offset, y: offset, size },
    ]
  }
  return [
    { x: 0, y: 0, size },
    { x: offset, y: 0, size },
    { x: 0, y: offset, size },
    { x: offset, y: offset, size },
  ]
}

/**
 * Build a crisp SVG cutout mask for an underlying member cell in an overlapping Grok Group cluster,
 * matching official `SS()` spacing where later cells cleanly carve a transparent gap out of earlier cells.
 */
export function buildOfficialGroupCellMask(index: number, cells: readonly GroupAvatarCell[]): string | undefined {
  const self = cells[index]
  if (!self) return undefined
  const overlapHoles: string[] = []
  const gapPct = 4.5
  for (let next = index + 1; next < cells.length; next++) {
    const other = cells[next]
    const dx = other.x + other.size / 2 - (self.x + self.size / 2)
    const dy = other.y + other.size / 2 - (self.y + self.size / 2)
    const dist = Math.hypot(dx, dy)
    if (dist < self.size / 2 + other.size / 2 + gapPct) {
      // Express hole center & radius in self-local 0..100 coordinates
      const cx = ((other.x + other.size / 2 - self.x) / self.size) * 100
      const cy = ((other.y + other.size / 2 - self.y) / self.size) * 100
      const r = ((other.size / 2 + gapPct) / self.size) * 100
      overlapHoles.push(`<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${r.toFixed(2)}" fill="#000"/>`)
    }
  }
  if (!overlapHoles.length) return undefined
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><mask id="m"><rect width="100" height="100" fill="#fff"/>${overlapHoles.join('')}</mask><rect width="100" height="100" fill="#000" mask="url(#m)"/></svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}
