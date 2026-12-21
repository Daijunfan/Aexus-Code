import '../styles/message-media-layout.css'
import { memo, useCallback, useContext, useMemo, useRef, type CSSProperties } from 'react'
import type {
  MediaAspectPreset,
  MediaGalleryPreset,
  MediaSizePreset,
  MediaStyleOptions,
} from '../../../shared/message-layout'
import { Icon } from '../components/Icon'
import { translate as uiText } from '../i18n'
import { MessageGalleryContext, MessageImage } from './MessageImage'
import { useMessageRowState } from './MessageViewport'

export type ImageDim = { width: number; height: number }

const ASPECT_CSS: Partial<Record<MediaAspectPreset, string>> = {
  '1:1': '1 / 1',
  '4:3': '4 / 3',
  '3:2': '3 / 2',
  '16:9': '16 / 9',
  '3:4': '3 / 4',
  '2:3': '2 / 3',
  '9:16': '9 / 16',
}

const SINGLE_SIZE_BOUNDS: Record<Exclude<MediaSizePreset, 'auto'>, { w: number; h: number }> = {
  xs: { w: 180, h: 180 },
  sm: { w: 260, h: 260 },
  md: { w: 380, h: 360 },
  lg: { w: 540, h: 460 },
  full: { w: 680, h: 560 },
}

const MULTI_SIZE_WIDTH: Record<Exclude<MediaSizePreset, 'auto'>, number> = {
  xs: 260,
  sm: 360,
  md: 480,
  lg: 600,
  full: 720,
}

function autoSingleBounds(ratio?: number): { w: number; h: number } {
  if (ratio === undefined || !Number.isFinite(ratio) || ratio <= 0) return { w: 340, h: 340 }
  if (ratio < 0.85) return { w: 300, h: 380 } // portrait
  if (ratio <= 1.25) return { w: 340, h: 340 } // square-ish (e.g. 640x640 owl!)
  if (ratio <= 2.1) return { w: 460, h: 340 } // standard landscape
  return { w: 560, h: 320 } // wide / panoramic banner
}

function resolveEffectivePreset(count: number, options?: MediaStyleOptions): MediaGalleryPreset {
  if (count <= 1) return options?.preset === 'stack' ? 'stack' : 'single'
  if (options?.preset === 'mosaic' && count === 2) return 'row'
  if (options?.preset && options.preset !== 'single') return options.preset
  if (options?.columns && options.columns >= 1) return 'grid'
  return 'auto'
}

function resolveColumns(preset: MediaGalleryPreset, count: number, explicit?: number): number {
  if (preset === 'mosaic') return count === 3 ? 3 : 4
  if (explicit && explicit >= 1 && explicit <= 6) return Math.min(explicit, Math.max(1, count))
  switch (preset) {
    case 'grid-2x2':
      return 2
    case 'grid-3x3':
      return 3
    case 'compare':
      return Math.min(count, 3)
    case 'row':
      return Math.min(count, 4)
    case 'masonry':
      return count >= 5 ? 3 : 2
    case 'grid':
      return count <= 2 ? 2 : count === 4 ? 2 : 3
    default:
      return Math.min(count, 3)
  }
}

function resolveMultiContainerWidth(preset: MediaGalleryPreset, count: number, cols: number, options?: MediaStyleOptions): number {
  if (options?.maxWidth) return options.maxWidth
  if (options?.size && options.size !== 'auto') return MULTI_SIZE_WIDTH[options.size]
  switch (preset) {
    case 'grid-2x2':
      return 436
    case 'grid-3x3':
      return 480
    case 'row':
      return cols <= 2 ? 440 : cols === 3 ? 516 : 560
    case 'compare':
      return cols <= 2 ? 520 : 600
    case 'mosaic':
    case 'hero':
      return 520
    case 'masonry':
      return cols >= 3 ? 540 : 480
    case 'strip':
      return 620
    case 'stack':
      return 440
    case 'grid':
      return cols <= 2 ? 440 : cols === 3 ? 504 : 560
    default:
      return count === 2 ? 440 : count === 3 ? 492 : count === 4 ? 440 : 480
  }
}

function defaultCellAspect(preset: MediaGalleryPreset, cols: number): string | undefined {
  switch (preset) {
    case 'grid-2x2':
    case 'grid-3x3':
      return '1 / 1'
    case 'row':
      return cols <= 3 ? '4 / 3' : '1 / 1'
    case 'compare':
      return '4 / 3'
    case 'grid':
      return cols <= 2 ? '4 / 3' : '1 / 1'
    case 'hero':
      return '4 / 3'
    default:
      return undefined
  }
}

export type MessageMediaBlockProps = {
  paths: string[]
  options?: MediaStyleOptions
  lightboxCaptions?: (string | undefined)[]
  dimensions?: Record<string, ImageDim>
  inline?: boolean
  placement?: 'before' | 'after'
  fallbackCaption?: string
  worker?: string
  employee?: string
  group?: string
  channel?: string
  messageId?: string
  stateScope?: string
}

export const MessageMediaBlock = memo(function MessageMediaBlock({
  paths,
  options,
  lightboxCaptions,
  dimensions,
  inline = false,
  placement,
  fallbackCaption,
  worker,
  employee,
  group,
  channel,
  messageId,
  stateScope = 'loose',
}: MessageMediaBlockProps) {
  const [loadedDims, setLoadedDims] = useMessageRowState<Record<string, ImageDim>>(
    `media:dims:${stateScope}`,
    {},
  )
  const strip = useRef<HTMLSpanElement>(null)
  const inherited = useContext(MessageGalleryContext)

  const handleNaturalDimensions = useCallback((path: string, width: number, height: number) => {
    setLoadedDims((prev) => {
      const existing = prev[path]
      if (existing && existing.width === width && existing.height === height) return prev
      return { ...prev, [path]: { width, height } }
    })
  }, [setLoadedDims])

  const getDim = useCallback(
    (path: string): ImageDim | undefined => dimensions?.[path] ?? loadedDims[path],
    [dimensions, loadedDims],
  )

  const items = useMemo(
    () =>
      paths.map((path, i) => ({
        worker,
        employee,
        group,
        channel,
        path,
        messageId,
        caption: options?.captions?.[i] || lightboxCaptions?.[i] || options?.caption || fallbackCaption,
      })),
    [worker, employee, group, channel, paths, messageId, options?.captions, lightboxCaptions, options?.caption, fallbackCaption],
  )

  const galleryValue = useMemo(() => inherited ?? { images: items }, [inherited, items])

  if (!paths.length) return null

  const preset = resolveEffectivePreset(paths.length, options)
  const align = options?.align
  const gap = options?.gap
  const radius = options?.radius
  const explicitAspectCss = options?.aspect ? ASPECT_CSS[options.aspect] : undefined
  const blockCaption = options?.caption?.trim() || undefined

  const Outer = inline ? 'span' : 'div'
  const Inner = inline ? 'span' : 'div'

  // Single photo (or stack of 1): tight aspect-aware framing that NEVER blows up huge!
  if (paths.length === 1 && preset === 'single') {
    const path = paths[0]
    const dim = getDim(path)
    const ratio = dim && dim.height > 0 ? dim.width / dim.height : undefined
    const sizeMode = options?.size ?? 'auto'
    const base = sizeMode === 'auto' ? autoSingleBounds(ratio) : SINGLE_SIZE_BOUNDS[sizeMode]
    let targetW = options?.maxWidth ?? base.w
    const targetH = options?.maxHeight ?? base.h

    // Never upscale small images beyond their native pixel width in auto mode
    if (sizeMode === 'auto' && !options?.maxWidth && dim && dim.width > 0) {
      targetW = Math.min(targetW, Math.max(140, dim.width))
    }

    // Fit container width tightly to the image's actual aspect ratio when no explicit crop ratio is forced,
    // eliminating side letterbox bars while strictly obeying maxHeight.
    let frameW = targetW
    if (!explicitAspectCss && ratio !== undefined && options?.fit !== 'cover') {
      frameW = Math.max(120, Math.min(targetW, Math.round(targetH * ratio)))
    }

    const blockStyle: CSSProperties & Record<string, string | number | undefined> = {
      '--media-max-w': `${frameW}px`,
      '--media-max-h': `${targetH}px`,
      '--media-fit': options?.fit ?? (explicitAspectCss ? 'cover' : 'contain'),
      ...(explicitAspectCss
        ? { '--media-aspect': explicitAspectCss }
        : dim && dim.width > 0 && dim.height > 0
          ? { '--media-aspect': `${dim.width} / ${dim.height}` }
          : {}),
    }

    const tileCaption = options?.captions?.[0]?.trim() || undefined
    const rootClass = inline
      ? 'message-inline-photo message-media-block'
      : 'message-media-block message-single-photo'

    return (
      <MessageGalleryContext.Provider value={galleryValue}>
        <Outer
          className={rootClass}
          style={blockStyle}
          data-quote-atomic={inline ? '' : undefined}
          data-media-preset="single"
          data-media-size={sizeMode}
          data-media-placement={placement}
          data-media-align={align}
          data-media-gap={gap}
          data-media-radius={radius}
          data-photo-count={1}
          data-wide={frameW >= 460 ? 'true' : undefined}
        >
          <Inner
            className="message-media-single-frame"
            data-has-aspect={explicitAspectCss || (dim && dim.width > 0 && dim.height > 0) ? 'true' : undefined}
          >
            <MessageImage
              {...items[0]}
              onNaturalDimensions={handleNaturalDimensions}
            />
            {tileCaption && <span className="message-media-tile-caption">{tileCaption}</span>}
          </Inner>
          {blockCaption && <span className="message-media-caption">{blockCaption}</span>}
        </Outer>
      </MessageGalleryContext.Provider>
    )
  }

  // Multi-image layout presets (auto, row, grid, grid-2x2, grid-3x3, hero, compare, masonry, strip, stack)
  const cols = resolveColumns(preset, paths.length, options?.columns)
  const containerW = resolveMultiContainerWidth(preset, paths.length, cols, options)
  const cellAspect = explicitAspectCss ?? defaultCellAspect(preset, cols)
  const firstDim = getDim(paths[0])
  const leadingPortrait = firstDim ? firstDim.width / firstDim.height < 0.9 : false
  const allPortrait =
    paths.length === 2 &&
    paths.every((p) => {
      const d = getDim(p)
      return d ? d.width / d.height < 0.9 : false
    })

  const subCols = preset === 'hero' ? Math.min(Math.max(1, paths.length - 1), options?.columns ?? 4) : cols
  const blockStyle: CSSProperties & Record<string, string | number | undefined> = {
    '--media-max-w': `${containerW}px`,
    '--media-cols': cols,
    '--media-sub-cols': subCols,
    ...(cellAspect ? { '--media-aspect': cellAspect } : {}),
    ...(options?.maxHeight
      ? {
          '--media-max-h': `${options.maxHeight}px`,
          '--media-tile-max-h': `${options.maxHeight}px`,
          '--media-strip-h': `${Math.min(options.maxHeight, 320)}px`,
        }
      : {}),
    ...(options?.fit ? { '--media-fit': options.fit } : {}),
  }

  const rootClass = inline
    ? 'message-inline-photo message-media-block'
    : 'message-media-block'

  const containerClass =
    preset === 'masonry'
      ? 'message-media-masonry'
      : preset === 'strip'
        ? 'message-media-strip'
        : preset === 'stack'
          ? 'message-media-stack'
          : preset === 'auto'
            ? 'message-media-grid message-album'
            : 'message-media-grid'

  return (
    <MessageGalleryContext.Provider value={galleryValue}>
      <Outer
        className={rootClass}
        style={blockStyle}
        data-quote-atomic={inline ? '' : undefined}
        data-media-preset={preset}
        data-media-size={options?.size ?? 'auto'}
        data-media-placement={placement}
        data-media-align={align}
        data-media-gap={gap}
        data-media-radius={radius}
        data-photo-count={paths.length}
        data-wide={containerW >= 460 ? 'true' : undefined}
      >
        <Inner
          ref={preset === 'strip' ? (element) => { strip.current = element } : undefined}
          className={containerClass}
          data-preset={preset}
          data-photo-count={paths.length}
          data-album-remainder={paths.length % 3}
          data-leading-portrait={leadingPortrait || undefined}
          data-all-portrait={allPortrait || undefined}
          data-explicit-aspect={explicitAspectCss ? 'true' : undefined}
          aria-label={paths.length > 1 ? uiText('{0} photos', [paths.length]) : undefined}
        >
          {items.map((item, idx) => {
            const tileCaption = options?.captions?.[idx]?.trim() || undefined
            return (
              <Inner key={`${item.path}:${idx}`} className="message-media-tile">
                <MessageImage
                  {...item}
                  onNaturalDimensions={handleNaturalDimensions}
                />
                {tileCaption && <span className="message-media-tile-caption">{tileCaption}</span>}
              </Inner>
            )
          })}
        </Inner>
        {preset === 'strip' && <span className="message-strip-controls">
          {[-1, 1].map(step => (
            <button key={step} type="button" aria-label={uiText(step < 0 ? 'Previous image' : 'Next image')}
              onClick={() => {
                const el = strip.current
                if (el) el.scrollBy({left: step * el.clientWidth * .8})
              }}>
              <Icon name={step < 0 ? 'chevron-left' : 'chevron-right'} />
            </button>
          ))}
        </span>}
        {blockCaption && <span className="message-media-caption">{blockCaption}</span>}
      </Outer>
    </MessageGalleryContext.Provider>
  )
})
