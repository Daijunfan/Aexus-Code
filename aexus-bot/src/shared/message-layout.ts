import { objectSchema, textSchema } from './api-schema.ts'

export const MEDIA_PLACEMENTS = ['after', 'before'] as const
export type MediaPlacement = (typeof MEDIA_PLACEMENTS)[number]

export const MEDIA_GALLERY_PRESETS = [
  'auto',
  'single',
  'row',
  'grid',
  'grid-2x2',
  'grid-3x3',
  'hero',
  'mosaic',
  'masonry',
  'strip',
  'stack',
  'compare',
] as const
export type MediaGalleryPreset = (typeof MEDIA_GALLERY_PRESETS)[number]

const PRESET_ALIAS_MAP: Record<string, { preset: MediaGalleryPreset; columns?: number }> = {
  '2x2': { preset: 'grid-2x2' },
  '4-grid': { preset: 'grid-2x2' },
  'four-grid': { preset: 'grid-2x2' },
  quad: { preset: 'grid-2x2' },
  '3x3': { preset: 'grid-3x3' },
  '9-grid': { preset: 'grid-3x3' },
  'nine-grid': { preset: 'grid-3x3' },
  'grid-2': { preset: 'grid', columns: 2 },
  'grid-3': { preset: 'grid', columns: 3 },
  'grid-2x3': { preset: 'grid', columns: 3 },
  'grid-3x2': { preset: 'grid', columns: 3 },
  '6-grid': { preset: 'grid', columns: 3 },
  'six-grid': { preset: 'grid', columns: 3 },
  'grid-4': { preset: 'grid', columns: 4 },
  album: { preset: 'auto' },
  gallery: { preset: 'auto' },
  carousel: { preset: 'strip' },
  filmstrip: { preset: 'strip' },
  'side-by-side': { preset: 'compare' },
  vertical: { preset: 'stack' },
}

export const MEDIA_GALLERY_PRESET_INPUTS = [
  ...MEDIA_GALLERY_PRESETS,
  ...(Object.keys(PRESET_ALIAS_MAP) as (keyof typeof PRESET_ALIAS_MAP)[]),
] as const

function normalizePresetValue(
  value: unknown,
  field: string,
): { preset: MediaGalleryPreset; defaultColumns?: number } | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw Error(`Invalid layout ${field}: choose one of ${MEDIA_GALLERY_PRESETS.join(', ')}`)
  }
  const trimmed = value.trim().toLowerCase()
  if ((MEDIA_GALLERY_PRESETS as readonly string[]).includes(trimmed)) {
    return { preset: trimmed as MediaGalleryPreset }
  }
  const alias = PRESET_ALIAS_MAP[trimmed]
  if (alias) {
    return { preset: alias.preset, defaultColumns: alias.columns }
  }
  throw Error(`Invalid layout ${field}: choose one of ${MEDIA_GALLERY_PRESETS.join(', ')}`)
}

export const MEDIA_SIZE_PRESETS = ['auto', 'xs', 'sm', 'md', 'lg', 'full'] as const
export type MediaSizePreset = (typeof MEDIA_SIZE_PRESETS)[number]

export const MEDIA_ASPECT_PRESETS = [
  'auto',
  'original',
  '1:1',
  '4:3',
  '3:2',
  '16:9',
  '3:4',
  '2:3',
  '9:16',
] as const
export type MediaAspectPreset = (typeof MEDIA_ASPECT_PRESETS)[number]

const ASPECT_ALIAS_MAP: Record<string, MediaAspectPreset> = {
  square: '1:1',
}

export const MEDIA_ASPECT_INPUTS = [
  ...MEDIA_ASPECT_PRESETS,
  ...(Object.keys(ASPECT_ALIAS_MAP) as (keyof typeof ASPECT_ALIAS_MAP)[]),
] as const

function normalizeAspectValue(value: unknown, field: string): MediaAspectPreset | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw Error(`Invalid layout ${field}: choose one of ${MEDIA_ASPECT_PRESETS.join(', ')}`)
  }
  const trimmed = value.trim().toLowerCase()
  if ((MEDIA_ASPECT_PRESETS as readonly string[]).includes(trimmed)) {
    return trimmed as MediaAspectPreset
  }
  const alias = ASPECT_ALIAS_MAP[trimmed]
  if (alias) return alias
  throw Error(`Invalid layout ${field}: choose one of ${MEDIA_ASPECT_PRESETS.join(', ')}`)
}

export const MEDIA_FIT_MODES = ['cover', 'contain'] as const
export type MediaFitMode = (typeof MEDIA_FIT_MODES)[number]

export const MEDIA_ALIGNS = ['left', 'center', 'right'] as const
export type MediaAlign = (typeof MEDIA_ALIGNS)[number]

export const MEDIA_GAPS = ['tight', 'normal', 'relaxed'] as const
export type MediaGap = (typeof MEDIA_GAPS)[number]

export const MEDIA_RADII = ['none', 'sm', 'md', 'lg'] as const
export type MediaRadius = (typeof MEDIA_RADII)[number]

export type MediaStyleOptions = {
  preset?: MediaGalleryPreset
  columns?: number
  size?: MediaSizePreset
  maxWidth?: number
  maxHeight?: number
  aspect?: MediaAspectPreset
  fit?: MediaFitMode
  align?: MediaAlign
  gap?: MediaGap
  radius?: MediaRadius
  caption?: string
  captions?: string[]
}

export type MediaBlockSpec = MediaStyleOptions & {
  /** 1-based indices referencing the deduplicated `images` array. */
  images: number[]
}

export const CALLOUT_TONES = ['info', 'success', 'warning', 'danger', 'accent'] as const
export type CalloutTone = (typeof CALLOUT_TONES)[number]

export const KV_ITEM_TONES = ['default', 'accent', 'success', 'warning', 'danger'] as const
export type KvItemTone = (typeof KV_ITEM_TONES)[number]

export type CalloutBlock = {
  kind: 'callout'
  tone?: CalloutTone
  title?: string
  text: string
}

export type KvBlockItem = {
  label: string
  value: string
  tone?: KvItemTone
}

export type KvBlock = {
  kind: 'kv'
  title?: string
  columns?: 1 | 2 | 3
  items: KvBlockItem[]
}

export type ChecklistBlockItem = {
  text: string
  checked?: boolean
  meta?: string
}

export type ChecklistBlock = {
  kind: 'checklist'
  title?: string
  items: ChecklistBlockItem[]
}

export type FilesBlock = {
  kind: 'files'
  title?: string
  files: Array<number | string>
}

export type DividerBlock = {
  kind: 'divider'
  label?: string
}

export type MessageLayoutBlock =
  | { kind: 'text'; text: string }
  | ({ kind: 'media' } & MediaBlockSpec)
  | CalloutBlock
  | KvBlock
  | ChecklistBlock
  | FilesBlock
  | DividerBlock

export type MessageLayout = {
  /** Where loose (non-inline) images appear relative to text: before or after (default). */
  placement?: MediaPlacement
  /** Styling & grid preset for loose images (and fallback defaults). */
  gallery?: MediaStyleOptions
  /** Explicit ordered sequence of interleaved text and media blocks inside one message. */
  blocks?: MessageLayoutBlock[]
  /** Named media groups referenced inline via `![caption](attachment:group:NAME)`. */
  groups?: Record<string, MediaBlockSpec>
}

const STYLE_PROPERTIES: Record<string, unknown> = {
  preset: {
    enum: [...MEDIA_GALLERY_PRESET_INPUTS],
    description:
      'Gallery layout: auto (smart multi-photo album), single, row (1 horizontal row e.g. 3-up), grid, grid-2x2 (4-grid; alias 2x2/4-grid), grid-3x3 (9-grid; alias 3x3/9-grid), grid-2x3/6-grid (3-col 6-grid), hero (lead image + supporting row), mosaic (adaptive bento lead + companion cells), masonry (natural aspect ratios), strip (horizontal scroll strip; alias carousel), stack (vertical editorial stack), compare (side-by-side)',
  },
  columns: {
    type: 'integer',
    minimum: 1,
    maximum: 6,
    description: 'Explicit number of images per row (1–6); e.g. preset:"row" with columns:3 renders 3 in a row',
  },
  size: {
    enum: [...MEDIA_SIZE_PRESETS],
    description: 'Visual scale preset: auto (aspect-aware balanced), xs (180px), sm (260px), md (380px), lg (540px), full (680px)',
  },
  maxWidth: {
    type: 'integer',
    minimum: 120,
    maximum: 840,
    description: 'Optional explicit container max width in px (120–840)',
  },
  maxHeight: {
    type: 'integer',
    minimum: 80,
    maximum: 720,
    description: 'Optional explicit image/tile max height in px (80–720)',
  },
  aspect: {
    enum: [...MEDIA_ASPECT_INPUTS],
    description: 'Cell or image aspect ratio: auto, original, 1:1 (alias square), 4:3, 3:2, 16:9, 3:4, 2:3, 9:16',
  },
  fit: {
    enum: [...MEDIA_FIT_MODES],
    description: 'Object fit mode: cover (fill frame cleanly) or contain (show complete uncropped image)',
  },
  align: {
    enum: [...MEDIA_ALIGNS],
    description: 'Horizontal alignment inside the message bubble: left, center, right',
  },
  gap: {
    enum: [...MEDIA_GAPS],
    description: 'Spacing between tiles: tight, normal, relaxed',
  },
  radius: {
    enum: [...MEDIA_RADII],
    description: 'Corner radius style: none, sm, md, lg',
  },
  caption: {
    type: 'string',
    maxLength: 500,
    description: 'Optional caption shown neatly beneath this media block',
  },
  captions: {
    type: 'array',
    maxItems: 100,
    items: { type: 'string', maxLength: 300 },
    description: 'Optional per-image captions aligned by position with `images`',
  },
}

const MEDIA_BLOCK_SCHEMA = objectSchema(
  {
    ...STYLE_PROPERTIES,
    images: {
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: { type: 'integer', minimum: 1 },
      description: '1-based image indices referencing the message `images` array',
    },
  },
  ['images'],
)

const TEXT_BLOCK_SCHEMA = objectSchema(
  {
    kind: { const: 'text' },
    text: { type: 'string', minLength: 1, maxLength: 64000 },
  },
  ['kind', 'text'],
)

const MEDIA_LAYOUT_BLOCK_SCHEMA = objectSchema(
  {
    kind: { const: 'media' },
    ...STYLE_PROPERTIES,
    images: {
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: { type: 'integer', minimum: 1 },
    },
  },
  ['kind', 'images'],
)

const CALLOUT_BLOCK_SCHEMA = objectSchema(
  {
    kind: { const: 'callout' },
    tone: { enum: [...CALLOUT_TONES] },
    title: { type: 'string', maxLength: 200 },
    text: { type: 'string', minLength: 1, maxLength: 16000 },
  },
  ['kind', 'text'],
)

const KV_BLOCK_SCHEMA = objectSchema(
  {
    kind: { const: 'kv' },
    title: { type: 'string', maxLength: 200 },
    columns: { type: 'integer', minimum: 1, maximum: 3 },
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 40,
      items: objectSchema(
        {
          label: { type: 'string', minLength: 1, maxLength: 160 },
          value: { type: 'string', minLength: 1, maxLength: 2000 },
          tone: { enum: [...KV_ITEM_TONES] },
        },
        ['label', 'value'],
      ),
    },
  },
  ['kind', 'items'],
)

const CHECKLIST_BLOCK_SCHEMA = objectSchema(
  {
    kind: { const: 'checklist' },
    title: { type: 'string', maxLength: 200 },
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: objectSchema(
        {
          text: { type: 'string', minLength: 1, maxLength: 1000 },
          checked: { type: 'boolean' },
          meta: { type: 'string', maxLength: 160 },
        },
        ['text'],
      ),
    },
  },
  ['kind', 'items'],
)

const FILES_BLOCK_SCHEMA = objectSchema(
  {
    kind: { const: 'files' },
    title: { type: 'string', maxLength: 200 },
    files: {
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: {
        oneOf: [
          { type: 'integer', minimum: 1 },
          { type: 'string', minLength: 1, maxLength: 1000 },
        ],
      },
    },
  },
  ['kind', 'files'],
)

const DIVIDER_BLOCK_SCHEMA = objectSchema(
  {
    kind: { const: 'divider' },
    label: { type: 'string', maxLength: 120 },
  },
  ['kind'],
)

export const MESSAGE_LAYOUT_SCHEMA = {
  description:
    'Optional visual layout for attached images and structured message blocks. Accepts either a preset shorthand string (e.g. "mosaic", "grid-3x3", "grid-2x2", "row", "hero", "masonry", "strip", "auto"), a flat style object (e.g. { preset: "mosaic", placement: "before", captions: [...] }), or the full structured object ({ placement, gallery, blocks, groups }). Always attach original separate images in `images` rather than stitching a single collage image.',
  oneOf: [
    {
      type: 'string',
      enum: [...MEDIA_GALLERY_PRESET_INPUTS],
      description: 'Quick gallery preset shorthand, e.g. "mosaic", "grid-3x3" (nine-grid), "grid-2x2" (four-grid), "row", "hero", "masonry", "strip", "compare", "stack", "auto".',
    },
    objectSchema({
      placement: {
        enum: [...MEDIA_PLACEMENTS],
        description: 'Place loose images before ("before") or after ("after", default) the message text',
      },
      gallery: objectSchema(STYLE_PROPERTIES),
      blocks: {
        type: 'array',
        minItems: 1,
        maxItems: 80,
        items: {
          oneOf: [
            TEXT_BLOCK_SCHEMA,
            MEDIA_LAYOUT_BLOCK_SCHEMA,
            CALLOUT_BLOCK_SCHEMA,
            KV_BLOCK_SCHEMA,
            CHECKLIST_BLOCK_SCHEMA,
            FILES_BLOCK_SCHEMA,
            DIVIDER_BLOCK_SCHEMA,
          ],
        },
        description: 'Ordered sequence of interleaved text, media, callout, key-value, checklist, files and divider blocks rendered inside this single message',
      },
      groups: {
        type: 'object',
        additionalProperties: MEDIA_BLOCK_SCHEMA,
        description: 'Named inline media groups referenced from Markdown text via ![caption](attachment:group:NAME)',
      },
      ...STYLE_PROPERTIES,
    }),
  ],
}

const STYLE_KEYS = new Set(Object.keys(STYLE_PROPERTIES))
const GROUP_NAME_RE = /^[a-zA-Z0-9_-]{1,48}$/

function checkEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw Error(`Invalid layout ${field}: choose one of ${allowed.join(', ')}`)
  }
  return value as T
}

function checkIntRange(value: unknown, min: number, max: number, field: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw Error(`Invalid layout ${field}: provide an integer between ${min} and ${max}`)
  }
  return value
}

function validateStyleOptions(raw: unknown, context: string): MediaStyleOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error(`${context} must be an object`)
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!STYLE_KEYS.has(key)) throw Error(`Unknown ${context} field: ${key}`)
  }
  const out: MediaStyleOptions = {}
  const presetInfo = normalizePresetValue(obj.preset, `${context}.preset`)
  if (presetInfo !== undefined) out.preset = presetInfo.preset
  const columns = checkIntRange(obj.columns, 1, 6, `${context}.columns`)
  if (columns !== undefined) out.columns = columns
  else if (presetInfo?.defaultColumns !== undefined) out.columns = presetInfo.defaultColumns
  const size = checkEnum(obj.size, MEDIA_SIZE_PRESETS, `${context}.size`)
  if (size !== undefined) out.size = size
  const maxWidth = checkIntRange(obj.maxWidth, 120, 840, `${context}.maxWidth`)
  if (maxWidth !== undefined) out.maxWidth = maxWidth
  const maxHeight = checkIntRange(obj.maxHeight, 80, 720, `${context}.maxHeight`)
  if (maxHeight !== undefined) out.maxHeight = maxHeight
  const aspect = normalizeAspectValue(obj.aspect, `${context}.aspect`)
  if (aspect !== undefined) out.aspect = aspect
  const fit = checkEnum(obj.fit, MEDIA_FIT_MODES, `${context}.fit`)
  if (fit !== undefined) out.fit = fit
  const align = checkEnum(obj.align, MEDIA_ALIGNS, `${context}.align`)
  if (align !== undefined) out.align = align
  const gap = checkEnum(obj.gap, MEDIA_GAPS, `${context}.gap`)
  if (gap !== undefined) out.gap = gap
  const radius = checkEnum(obj.radius, MEDIA_RADII, `${context}.radius`)
  if (radius !== undefined) out.radius = radius
  if (obj.caption !== undefined) {
    if (typeof obj.caption !== 'string' || obj.caption.length > 500) {
      throw Error(`Invalid ${context}.caption: string up to 500 characters`)
    }
    if (obj.caption.trim()) out.caption = obj.caption.trim()
  }
  if (obj.captions !== undefined) {
    if (
      !Array.isArray(obj.captions) ||
      obj.captions.length > 100 ||
      obj.captions.some((c) => typeof c !== 'string' || c.length > 300)
    ) {
      throw Error(`Invalid ${context}.captions: array of strings (max 100 items, 300 chars each)`)
    }
    out.captions = obj.captions
  }
  return out
}

function validateMediaSpec(raw: unknown, imageCount: number, context: string, allowKind = false): MediaBlockSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error(`${context} must be an object`)
  }
  const obj = raw as Record<string, unknown>
  const styleObj: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'images' || (allowKind && key === 'kind')) continue
    styleObj[key] = val
  }
  const style = validateStyleOptions(styleObj, context)
  if (!Array.isArray(obj.images) || !obj.images.length || obj.images.length > 100) {
    throw Error(`${context}.images must be a non-empty array of 1-based image numbers (1–100 items)`)
  }
  const images: number[] = []
  for (const entry of obj.images) {
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1) {
      throw Error(`${context}.images entries must be integers starting at 1`)
    }
    if (entry > imageCount) {
      throw Error(
        `${context} references image ${entry}, but only ${imageCount} image${imageCount === 1 ? '' : 's'} attached; numbering starts at 1`,
      )
    }
    images.push(entry)
  }
  return { images, ...style }
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], context: string) {
  const set = new Set(allowed)
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) throw Error(`Unknown ${context} field: ${key}`)
  }
}

function validateOptionalTitle(value: unknown, context: string, maxLength = 200): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || Array.from(value).length > maxLength) {
    throw Error(`Invalid ${context}: string up to ${maxLength} characters`)
  }
  const trimmed = value.trim()
  return trimmed || undefined
}

function validateRequiredText(value: unknown, context: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > maxLength) {
    throw Error(`${context} must be a non-empty string up to ${maxLength} characters`)
  }
  return value
}

/** Validate and normalize an optional `MessageLayout` against the message's deduplicated image (and optional file) count. */
export function validateMessageLayout(raw: unknown, imageCount: number, fileCount?: number): MessageLayout | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const presetInfo = normalizePresetValue(raw, 'preset')!
    return {
      gallery: {
        preset: presetInfo.preset,
        ...(presetInfo.defaultColumns !== undefined ? { columns: presetInfo.defaultColumns } : {}),
      },
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('layout must be a preset string (e.g. "grid-3x3") or a JSON object')
  }
  const obj = raw as Record<string, unknown>
  const flatStyle: Record<string, unknown> = {}
  for (const key of Object.keys(obj)) {
    if (['placement', 'gallery', 'blocks', 'groups'].includes(key)) continue
    if (STYLE_KEYS.has(key)) {
      flatStyle[key] = obj[key]
      continue
    }
    throw Error(`Unknown layout field: ${key}`)
  }
  const out: MessageLayout = {}
  const placement = checkEnum(obj.placement, MEDIA_PLACEMENTS, 'placement')
  if (placement !== undefined) out.placement = placement

  const hasFlatStyle = Object.keys(flatStyle).length > 0
  if (obj.gallery !== undefined || hasFlatStyle) {
    const mergedRaw =
      obj.gallery !== undefined && hasFlatStyle
        ? (() => {
            if (!obj.gallery || typeof obj.gallery !== 'object' || Array.isArray(obj.gallery)) {
              throw Error('layout.gallery must be an object')
            }
            return { ...flatStyle, ...(obj.gallery as Record<string, unknown>) }
          })()
        : obj.gallery !== undefined
          ? obj.gallery
          : flatStyle
    const gallery = validateStyleOptions(mergedRaw, 'layout.gallery')
    if (Object.keys(gallery).length) out.gallery = gallery
  }

  if (obj.blocks !== undefined) {
    if (!Array.isArray(obj.blocks) || !obj.blocks.length || obj.blocks.length > 80) {
      throw Error('layout.blocks must be a non-empty array of 1–80 blocks')
    }
    const blocks: MessageLayoutBlock[] = []
    let totalBlockText = 0
    const addBlockText = (value: string) => {
      totalBlockText += Array.from(value).length
      if (totalBlockText > 64000) throw Error('layout.blocks combined text exceeds 64000 characters')
    }
    for (let i = 0; i < obj.blocks.length; i++) {
      const item = obj.blocks[i]
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw Error(`layout.blocks[${i}] must be an object`)
      }
      const rec = item as Record<string, unknown>
      const kind = rec.kind
      if (kind === 'text') {
        checkAllowedKeys(rec, ['kind', 'text'], `layout.blocks[${i}]`)
        const text = validateRequiredText(rec.text, `layout.blocks[${i}].text`, 64000)
        addBlockText(text)
        blocks.push({ kind: 'text', text })
      } else if (kind === 'media') {
        const spec = validateMediaSpec(item, imageCount, `layout.blocks[${i}]`, true)
        blocks.push({ kind: 'media', ...spec })
      } else if (kind === 'callout') {
        checkAllowedKeys(rec, ['kind', 'tone', 'title', 'text'], `layout.blocks[${i}]`)
        const tone = checkEnum(rec.tone, CALLOUT_TONES, `blocks[${i}].tone`)
        const title = validateOptionalTitle(rec.title, `layout.blocks[${i}].title`, 200)
        const text = validateRequiredText(rec.text, `layout.blocks[${i}].text`, 16000)
        if (title) addBlockText(title)
        addBlockText(text)
        blocks.push({ kind: 'callout', ...(tone ? { tone } : {}), ...(title ? { title } : {}), text })
      } else if (kind === 'kv') {
        checkAllowedKeys(rec, ['kind', 'title', 'columns', 'items'], `layout.blocks[${i}]`)
        const title = validateOptionalTitle(rec.title, `layout.blocks[${i}].title`, 200)
        const columns = checkIntRange(rec.columns, 1, 3, `blocks[${i}].columns`) as 1 | 2 | 3 | undefined
        if (!Array.isArray(rec.items) || !rec.items.length || rec.items.length > 40) {
          throw Error(`layout.blocks[${i}].items must be a non-empty array of 1–40 entries`)
        }
        if (title) addBlockText(title)
        const items: KvBlockItem[] = []
        for (let j = 0; j < rec.items.length; j++) {
          const rawEntry = rec.items[j]
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
            throw Error(`layout.blocks[${i}].items[${j}] must be an object`)
          }
          const entry = rawEntry as Record<string, unknown>
          checkAllowedKeys(entry, ['label', 'value', 'tone'], `layout.blocks[${i}].items[${j}]`)
          const label = validateRequiredText(entry.label, `layout.blocks[${i}].items[${j}].label`, 160)
          const value = validateRequiredText(entry.value, `layout.blocks[${i}].items[${j}].value`, 2000)
          const tone = checkEnum(entry.tone, KV_ITEM_TONES, `blocks[${i}].items[${j}].tone`)
          addBlockText(label)
          addBlockText(value)
          items.push({ label, value, ...(tone ? { tone } : {}) })
        }
        blocks.push({ kind: 'kv', ...(title ? { title } : {}), ...(columns ? { columns } : {}), items })
      } else if (kind === 'checklist') {
        checkAllowedKeys(rec, ['kind', 'title', 'items'], `layout.blocks[${i}]`)
        const title = validateOptionalTitle(rec.title, `layout.blocks[${i}].title`, 200)
        if (!Array.isArray(rec.items) || !rec.items.length || rec.items.length > 100) {
          throw Error(`layout.blocks[${i}].items must be a non-empty array of 1–100 entries`)
        }
        if (title) addBlockText(title)
        const items: ChecklistBlockItem[] = []
        for (let j = 0; j < rec.items.length; j++) {
          const rawEntry = rec.items[j]
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
            throw Error(`layout.blocks[${i}].items[${j}] must be an object`)
          }
          const entry = rawEntry as Record<string, unknown>
          checkAllowedKeys(entry, ['text', 'checked', 'meta'], `layout.blocks[${i}].items[${j}]`)
          const text = validateRequiredText(entry.text, `layout.blocks[${i}].items[${j}].text`, 1000)
          if (entry.checked !== undefined && typeof entry.checked !== 'boolean') {
            throw Error(`layout.blocks[${i}].items[${j}].checked must be a boolean`)
          }
          const meta = validateOptionalTitle(entry.meta, `layout.blocks[${i}].items[${j}].meta`, 160)
          addBlockText(text)
          if (meta) addBlockText(meta)
          items.push({
            text,
            ...(entry.checked !== undefined ? { checked: entry.checked } : {}),
            ...(meta ? { meta } : {}),
          })
        }
        blocks.push({ kind: 'checklist', ...(title ? { title } : {}), items })
      } else if (kind === 'files') {
        checkAllowedKeys(rec, ['kind', 'title', 'files'], `layout.blocks[${i}]`)
        const title = validateOptionalTitle(rec.title, `layout.blocks[${i}].title`, 200)
        if (!Array.isArray(rec.files) || !rec.files.length || rec.files.length > 100) {
          throw Error(`layout.blocks[${i}].files must be a non-empty array of 1–100 file indices or paths`)
        }
        if (title) addBlockText(title)
        const files: Array<number | string> = []
        for (const entry of rec.files) {
          if (typeof entry === 'number') {
            if (!Number.isInteger(entry) || entry < 1) {
              throw Error(`layout.blocks[${i}].files numeric entries must be integers starting at 1`)
            }
            if (fileCount !== undefined && entry > fileCount) {
              throw Error(
                `layout.blocks[${i}] references file ${entry}, but only ${fileCount} file${fileCount === 1 ? '' : 's'} attached; numbering starts at 1`,
              )
            }
            files.push(entry)
          } else if (typeof entry === 'string') {
            const trimmed = entry.trim()
            if (!trimmed || trimmed.includes('\0') || Array.from(trimmed).length > 1000) {
              throw Error(`layout.blocks[${i}].files string entries must be non-empty paths up to 1000 characters`)
            }
            if (fileCount === 0) {
              throw Error(`layout.blocks[${i}] references file "${trimmed}", but no files are attached`)
            }
            files.push(trimmed)
          } else {
            throw Error(`layout.blocks[${i}].files entries must be 1-based integers or file paths`)
          }
        }
        blocks.push({ kind: 'files', ...(title ? { title } : {}), files })
      } else if (kind === 'divider') {
        checkAllowedKeys(rec, ['kind', 'label'], `layout.blocks[${i}]`)
        const label = validateOptionalTitle(rec.label, `layout.blocks[${i}].label`, 120)
        if (label) addBlockText(label)
        blocks.push({ kind: 'divider', ...(label ? { label } : {}) })
      } else {
        throw Error(`layout.blocks[${i}].kind must be one of "text", "media", "callout", "kv", "checklist", "files", "divider"`)
      }
    }
    out.blocks = blocks
  }

  if (obj.groups !== undefined) {
    if (!obj.groups || typeof obj.groups !== 'object' || Array.isArray(obj.groups)) {
      throw Error('layout.groups must be an object mapping group names to media specs')
    }
    const entries = Object.entries(obj.groups as Record<string, unknown>)
    if (entries.length > 32) throw Error('layout.groups supports at most 32 named groups')
    const groups: Record<string, MediaBlockSpec> = {}
    for (const [name, value] of entries) {
      if (!GROUP_NAME_RE.test(name)) {
        throw Error(`Invalid layout.groups key "${name}": use 1–48 letters, digits, "_" or "-"`)
      }
      groups[name] = validateMediaSpec(value, imageCount, `layout.groups.${name}`)
    }
    if (Object.keys(groups).length) out.groups = groups
  }

  return Object.keys(out).length ? out : undefined
}

/**
 * When a caller supplies `layout.blocks` without duplicating `text`, synthesize
 * clean searchable/previewable Markdown text from text, callout, kv and checklist blocks.
 */
export function synthesizeLayoutText(text: string, layout?: MessageLayout): string {
  if (text.trim() || !layout?.blocks?.length) return text
  const parts: string[] = []
  for (const block of layout.blocks) {
    if (block.kind === 'text') {
      if (block.text.trim()) parts.push(block.text.trim())
    } else if (block.kind === 'callout') {
      const title = block.title?.trim()
      const body = block.text.trim()
      if (title && body) parts.push(`**${title}**\n${body}`)
      else if (body) parts.push(body)
    } else if (block.kind === 'kv') {
      const lines = [
        ...(block.title?.trim() ? [`**${block.title.trim()}**`] : []),
        ...block.items.map((item) => `- ${item.label.trim()}: ${item.value.trim()}`),
      ]
      if (lines.length) parts.push(lines.join('\n'))
    } else if (block.kind === 'checklist') {
      const lines = [
        ...(block.title?.trim() ? [`**${block.title.trim()}**`] : []),
        ...block.items.map(
          (item) => `- [${item.checked ? 'x' : ' '}] ${item.text.trim()}${item.meta?.trim() ? ` (${item.meta.trim()})` : ''}`,
        ),
      ]
      if (lines.length) parts.push(lines.join('\n'))
    }
  }
  return parts.join('\n\n')
}

/** Collect 0-based image indices referenced inside `layout.blocks`. */
export function layoutBlockImageIndices(layout?: MessageLayout): Set<number> {
  const used = new Set<number>()
  if (!layout?.blocks?.length) return used
  for (const block of layout.blocks) {
    if (block.kind === 'media') {
      for (const n of block.images) used.add(n - 1)
    }
  }
  return used
}

/** Collect 0-based numeric file indices referenced inside `layout.blocks` (`kind: 'files'`). */
export function layoutBlockFileIndices(layout?: MessageLayout): Set<number> {
  const used = new Set<number>()
  if (!layout?.blocks?.length) return used
  for (const block of layout.blocks) {
    if (block.kind === 'files') {
      for (const entry of block.files) {
        if (typeof entry === 'number') used.add(entry - 1)
      }
    }
  }
  return used
}

/** Shift 1-based image (and optional file) indices inside a layout when forwarding/combining messages. */
export function remapMessageLayout(
  layout: MessageLayout | undefined,
  imageOffset: number,
  fileOffset = 0,
): MessageLayout | undefined {
  if (!layout) return undefined
  if (imageOffset === 0 && fileOffset === 0) return layout
  const next: MessageLayout = {}
  if (layout.placement) next.placement = layout.placement
  if (layout.gallery) next.gallery = { ...layout.gallery }
  if (layout.blocks) {
    next.blocks = layout.blocks.map((block) => {
      if (block.kind === 'media') {
        return { ...block, images: block.images.map((n) => n + imageOffset) }
      }
      if (block.kind === 'files') {
        return {
          ...block,
          files: block.files.map((entry) => (typeof entry === 'number' ? entry + fileOffset : entry)),
        }
      }
      if (block.kind === 'kv') {
        return { ...block, items: block.items.map((item) => ({ ...item })) }
      }
      if (block.kind === 'checklist') {
        return { ...block, items: block.items.map((item) => ({ ...item })) }
      }
      return { ...block }
    })
  }
  if (layout.groups) {
    next.groups = Object.fromEntries(
      Object.entries(layout.groups).map(([name, spec]) => [
        name,
        { ...spec, images: spec.images.map((n) => n + imageOffset) },
      ]),
    )
  }
  return next
}

/** Parse query-string style layout options from an inline `attachment:1?size=sm&columns=3` URL. */
export function parseInlineMediaQuery(queryString: string, strict = false): MediaStyleOptions {
  if (!queryString) return {}
  const params = new URLSearchParams(queryString)
  const raw: Record<string, unknown> = {}
  const alias: Record<string, string> = {
    layout: 'preset',
    preset: 'preset',
    cols: 'columns',
    columns: 'columns',
    size: 'size',
    w: 'maxWidth',
    width: 'maxWidth',
    maxwidth: 'maxWidth',
    maxWidth: 'maxWidth',
    h: 'maxHeight',
    height: 'maxHeight',
    maxheight: 'maxHeight',
    maxHeight: 'maxHeight',
    aspect: 'aspect',
    ratio: 'aspect',
    fit: 'fit',
    align: 'align',
    gap: 'gap',
    radius: 'radius',
  }
  for (const [k, v] of params.entries()) {
    const mapped = alias[k] ?? alias[k.toLowerCase()]
    if (!mapped) {
      if (strict) throw Error(`Unknown inline image option "${k}" in attachment reference`)
      continue
    }
    if (mapped === 'columns' || mapped === 'maxWidth' || mapped === 'maxHeight') {
      const n = Number(v)
      if (!Number.isInteger(n)) {
        if (strict) throw Error(`Inline image option "${k}" must be an integer`)
        continue
      }
      raw[mapped] = n
    } else {
      raw[mapped] = v
    }
  }
  if (!Object.keys(raw).length) return {}
  try {
    return validateStyleOptions(raw, 'inline attachment')
  } catch (err) {
    if (strict) throw err
    return {}
  }
}

export { textSchema }
