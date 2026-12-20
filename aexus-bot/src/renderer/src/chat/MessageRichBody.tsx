import { memo, useCallback, useMemo } from 'react'
import {
  messageImageIndices,
  parseMessageImageRef,
  segmentMessageWithInlineGalleries,
} from '../../../shared/message-inline-images'
import {
  layoutBlockImageIndices,
  type MediaStyleOptions,
  type MessageLayout,
} from '../../../shared/message-layout'
import { MessageMediaBlock, type ImageDim } from './MessageMediaBlock'
import { RichMessageText } from './RichMessageText'

export const MessageRichBody = memo(
  function MessageRichBody({
    text,
    paths = [],
    layout,
    dimensions,
    ...source
  }: {
    text: string
    paths?: string[]
    layout?: MessageLayout
    dimensions?: Record<string, ImageDim>
    employee?: string
    worker?: string
    group?: string
    channel?: string
    messageId?: string
  }) {
    const inlineIndices = useMemo(() => messageImageIndices(text, layout), [text, layout])
    const blockIndices = useMemo(() => layoutBlockImageIndices(layout), [layout])

    const loosePaths = useMemo(
      () =>
        paths.filter((_, index) =>
          layout?.blocks?.length ? !blockIndices.has(index) : !inlineIndices.has(index),
        ),
      [paths, layout?.blocks, blockIndices, inlineIndices],
    )

    const renderImage = useCallback(
      (url: string, alt: string) => {
        const ref = parseMessageImageRef(url, layout)
        if (!ref) return
        const resolvedPaths = ref.indices
          .map((i) => paths[i])
          .filter((p): p is string => typeof p === 'string' && p.length > 0)
        if (!resolvedPaths.length) return <span>{alt}</span>

        const mergedOptions: MediaStyleOptions = {
          ...(layout?.gallery ?? {}),
          ...(ref.options ?? {}),
          ...(alt && !ref.options?.caption && resolvedPaths.length > 1 ? { caption: alt } : {}),
        }

        return (
          <MessageMediaBlock
            {...source}
            inline
            paths={resolvedPaths}
            options={Object.keys(mergedOptions).length ? mergedOptions : undefined}
            dimensions={dimensions}
            fallbackCaption={alt || text}
            stateScope={`inline:${url}`}
          />
        )
      },
      [
        text,
        paths,
        layout,
        dimensions,
        source.employee,
        source.worker,
        source.group,
        source.channel,
        source.messageId,
      ],
    )

    const placement = layout?.placement ?? 'after'
    const looseMediaNode = loosePaths.length ? (
      <MessageMediaBlock
        {...source}
        paths={loosePaths}
        options={layout?.gallery}
        dimensions={dimensions}
        placement={placement}
        fallbackCaption={text}
        stateScope="loose"
      />
    ) : null

    // Mode 1: Explicit interleaved `layout.blocks` (text + media blocks in exact order)
    if (layout?.blocks?.length) {
      return (
        <div className="message-layout-blocks" data-layout-mode="blocks">
          {placement === 'before' && looseMediaNode}
          {layout.blocks.map((block, index) => {
            if (block.kind === 'text') {
              return (
                <RichMessageText
                  key={`text:${index}`}
                  className="text"
                  text={block.text}
                  quoteText
                  stateKey={`${source.messageId ?? 'body'}:b${index}`}
                  renderImage={renderImage}
                />
              )
            }
            const { kind: _kind, images: indices, ...blockStyle } = block
            const blockPaths = indices
              .map((n) => paths[n - 1])
              .filter((p): p is string => typeof p === 'string' && p.length > 0)
            if (!blockPaths.length) return null
            const mergedStyle: MediaStyleOptions = {
              ...(layout.gallery ?? {}),
              ...blockStyle,
            }
            return (
              <MessageMediaBlock
                key={`media:${index}`}
                {...source}
                paths={blockPaths}
                options={mergedStyle}
                dimensions={dimensions}
                fallbackCaption={block.caption || text}
                stateScope={`block:${index}`}
              />
            )
          })}
          {placement !== 'before' && looseMediaNode}
        </div>
      )
    }

    // Mode 2: Standard Markdown text (with auto-grouped consecutive inline galleries + enhanced inline `attachment:...` refs) + loose media (`before` or `after`)
    const coalescedSegments = useMemo(
      () => (layout?.blocks?.length ? null : segmentMessageWithInlineGalleries(text, layout)),
      [text, layout],
    )

    const hasText = Boolean(text.trim())
    const textNode = coalescedSegments ? (
      <div className="message-layout-blocks" data-layout-mode="inline-galleries">
        {coalescedSegments.map((seg, index) => {
          if (seg.kind === 'markdown') {
            return (
              <RichMessageText
                key={`md:${index}`}
                className="text"
                text={seg.text}
                quoteText
                stateKey={`${source.messageId ?? 'body'}:g${index}`}
                renderImage={renderImage}
              />
            )
          }
          const resolvedPaths: string[] = []
          const resolvedCaptions: (string | undefined)[] = []
          seg.indices.forEach((imgIdx, pos) => {
            const p = paths[imgIdx]
            if (typeof p === 'string' && p.length > 0) {
              resolvedPaths.push(p)
              resolvedCaptions.push(seg.captions[pos])
            }
          })
          if (!resolvedPaths.length) return null
          return (
            <MessageMediaBlock
              key={`gallery:${index}`}
              {...source}
              paths={resolvedPaths}
              options={layout?.gallery}
              lightboxCaptions={resolvedCaptions}
              dimensions={dimensions}
              fallbackCaption={text}
              stateScope={`inline-gallery:${index}`}
            />
          )
        })}
      </div>
    ) : hasText ? (
      <RichMessageText
        className="text"
        text={text}
        quoteText
        stateKey={source.messageId}
        renderImage={renderImage}
      />
    ) : null

    return placement === 'before' ? (
      <>
        {looseMediaNode}
        {textNode}
      </>
    ) : (
      <>
        {textNode}
        {looseMediaNode}
      </>
    )
  },
  (prev, next) =>
    prev.text === next.text &&
    prev.layout === next.layout &&
    prev.dimensions === next.dimensions &&
    prev.employee === next.employee &&
    prev.worker === next.worker &&
    prev.group === next.group &&
    prev.channel === next.channel &&
    prev.messageId === next.messageId &&
    (prev.paths?.length ?? 0) === (next.paths?.length ?? 0) &&
    (prev.paths ?? []).every((p, i) => p === next.paths?.[i]),
)
