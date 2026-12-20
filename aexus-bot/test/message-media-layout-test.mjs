import assert from 'node:assert/strict'
import {
  layoutBlockImageIndices,
  parseInlineMediaQuery,
  remapMessageLayout,
  synthesizeLayoutText,
  validateMessageLayout,
} from '../src/shared/message-layout.ts'
import {
  isMessageImageUrl,
  messageImageIndex,
  messageImageIndices,
  messageImageLabels,
  parseMessageImageRef,
  remapMessageImages,
  segmentMessageWithInlineGalleries,
  validateMessageImages,
} from '../src/shared/message-inline-images.ts'
import { plainMessagePreview } from '../src/shared/messenger.ts'
import { imageDimensions } from '../src/main/image-dimensions.ts'

// 1. Binary image dimension header parsing (PNG, GIF, BMP, JPEG, WebP, malformed)
{
  // Minimal PNG header (640 x 480)
  const png = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
  png.writeUInt32BE(640, 16)
  png.writeUInt32BE(480, 20)
  assert.deepEqual(imageDimensions(png), { width: 640, height: 480 })

  // Minimal GIF89a header (320 x 240)
  const gif = Buffer.alloc(10)
  gif.write('GIF89a', 0, 'ascii')
  gif.writeUInt16LE(320, 6)
  gif.writeUInt16LE(240, 8)
  assert.deepEqual(imageDimensions(gif), { width: 320, height: 240 })

  // Minimal JPEG SOF0 header (800 x 1200)
  const jpg = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 dummy
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    0x04, 0xb0, // height = 1200
    0x03, 0x20, // width = 800
    0x01, 0x01, 0x11, 0x00,
  ])
  assert.deepEqual(imageDimensions(jpg), { width: 800, height: 1200 })

  // Minimal WebP VP8X header (1024 x 768)
  const webp = Buffer.alloc(30)
  webp.write('RIFF', 0, 'ascii')
  webp.write('WEBP', 8, 'ascii')
  webp.write('VP8X', 12, 'ascii')
  const wMinus1 = 1023
  const hMinus1 = 767
  webp[24] = wMinus1 & 0xff
  webp[25] = (wMinus1 >> 8) & 0xff
  webp[26] = (wMinus1 >> 16) & 0xff
  webp[27] = hMinus1 & 0xff
  webp[28] = (hMinus1 >> 8) & 0xff
  webp[29] = (hMinus1 >> 16) & 0xff
  assert.deepEqual(imageDimensions(webp), { width: 1024, height: 768 })

  // Malformed buffer returns undefined safely
  assert.equal(imageDimensions(Buffer.from('not an image')), undefined)
  assert.equal(imageDimensions(Buffer.alloc(0)), undefined)
}

// 2. validateMessageLayout — valid presets, blocks, groups, and strict error rejection
{
  const valid = validateMessageLayout(
    {
      placement: 'before',
      gallery: {
        preset: 'row',
        columns: 3,
        size: 'md',
        maxWidth: 520,
        maxHeight: 280,
        aspect: '4:3',
        fit: 'cover',
        align: 'center',
        gap: 'normal',
        radius: 'md',
        caption: '三连图',
        captions: ['图 A', '图 B', '图 C'],
      },
      blocks: [
        { kind: 'text', text: '第一段导语' },
        { kind: 'media', images: [1], size: 'sm', align: 'left', caption: '首图' },
        { kind: 'text', text: '第二段分析' },
        { kind: 'media', images: [2, 3, 4], preset: 'row', columns: 3, aspect: '4:3' },
        { kind: 'media', images: [5, 6, 7, 8], preset: 'grid-2x2' },
      ],
      groups: {
        hero: { images: [1, 2, 3], preset: 'hero', size: 'lg' },
        grid9: { images: [1, 2, 3, 4, 5, 6, 7, 8, 9], preset: 'grid-3x3' },
      },
    },
    9,
  )
  assert.equal(valid?.placement, 'before')
  assert.equal(valid?.blocks?.length, 5)
  assert.deepEqual([...layoutBlockImageIndices(valid)], [0, 1, 2, 3, 4, 5, 6, 7])
  assert.equal(synthesizeLayoutText('', valid), '第一段导语\n\n第二段分析')
  assert.equal(synthesizeLayoutText('显式正文', valid), '显式正文')

  // Reject out-of-range image indices
  assert.throws(() => validateMessageLayout({ blocks: [{ kind: 'media', images: [4] }] }, 3), /references image 4/)
  assert.throws(() => validateMessageLayout({ groups: { g: { images: [0] } } }, 3), /starting at 1/)
  assert.throws(() => validateMessageLayout({ gallery: { columns: 7 } }, 3), /between 1 and 6/)
  assert.throws(() => validateMessageLayout({ gallery: { preset: 'invalid' } }, 3), /Invalid layout/)
  assert.throws(() => validateMessageLayout({ placement: 'sideways' }, 3), /Invalid layout/)
  assert.throws(() => validateMessageLayout({ unknownField: true }, 3), /Unknown layout field/)

  // Remap layout indices for forwarding
  const remapped = remapMessageLayout(valid, 3)
  assert.deepEqual(remapped?.blocks?.[1].images, [4])
  assert.deepEqual(remapped?.blocks?.[3].images, [5, 6, 7])
  assert.deepEqual(remapped?.groups?.hero.images, [4, 5, 6])
}

// 3. Enhanced inline Markdown attachment syntax + backward compatibility
{
  assert.equal(messageImageIndex('attachment:1'), 0)
  assert.equal(messageImageIndex('attachment:2?size=sm&maxHeight=280'), 1)
  assert.equal(messageImageIndex('attachment:1,2,3?preset=row&columns=3'), undefined)
  assert.equal(isMessageImageUrl('attachment:1'), true)
  assert.equal(isMessageImageUrl('attachment:1,2,3?preset=row&columns=3'), true)
  assert.equal(isMessageImageUrl('attachment:1-4?preset=grid-2x2'), true)
  assert.equal(isMessageImageUrl('attachment:group:hero'), true)
  assert.equal(isMessageImageUrl('attachment:0'), false)
  assert.equal(isMessageImageUrl('attachment:bad'), false)

  const layout = validateMessageLayout(
    { groups: { cmp: { images: [5, 6], preset: 'compare', captions: ['旧版', '新版'] } } },
    6,
  )
  const md = [
    '先看主图：',
    '![猫头鹰](attachment:1?size=sm&align=left)',
    '再看一排三张：',
    '![三连拍](attachment:2-4?preset=row&columns=3&aspect=4:3)',
    '对比图：',
    '![前后对比](attachment:group:cmp)',
  ].join('\n\n')

  validateMessageImages(md, 6, layout)
  assert.deepEqual([...messageImageIndices(md, layout)].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5])

  const parsedMulti = parseMessageImageRef('attachment:2-4?preset=row&columns=3&aspect=4:3', layout, true)
  assert.deepEqual(parsedMulti?.indices, [1, 2, 3])
  assert.equal(parsedMulti?.options?.preset, 'row')
  assert.equal(parsedMulti?.options?.columns, 3)
  assert.equal(parsedMulti?.options?.aspect, '4:3')

  const parsedGroup = parseMessageImageRef('attachment:group:cmp', layout, true)
  assert.deepEqual(parsedGroup?.indices, [4, 5])
  assert.equal(parsedGroup?.options?.preset, 'compare')

  // Reject out-of-range inline image or missing named group or unknown query param
  assert.throws(() => validateMessageImages('![x](attachment:7)', 6, layout), /no matching images entry/)
  assert.throws(() => validateMessageImages('![x](attachment:group:missing)', 6, layout), /not defined in layout.groups/)
  assert.throws(() => parseInlineMediaQuery('bogus=1', true), /Unknown inline image option/)

  // Labels & clean preview (zero internal attachment: leakage!)
  const labels = messageImageLabels(md, 6, layout)
  assert.equal(labels[0], '猫头鹰')
  assert.equal(labels[4], '旧版')
  assert.equal(labels[5], '新版')
  const preview = plainMessagePreview(md)
  assert.equal(preview.includes('attachment:'), false, 'Preview must never leak attachment: syntax')
  assert.ok(preview.includes('猫头鹰'))

  // Forwarding remap preserves query params and flattens named group options
  const shifted = remapMessageImages(md, 2, layout)
  assert.ok(shifted.includes('![猫头鹰](attachment:3?size=sm&align=left)'))
  assert.ok(shifted.includes('![三连拍](attachment:4,5,6?preset=row&columns=3&aspect=4:3)'))
  assert.ok(shifted.includes('![前后对比](attachment:7,8?preset=compare)'))
  const textOnly = remapMessageImages(md, null, layout)
  assert.equal(textOnly.includes('attachment:'), false)
  assert.ok(textOnly.includes('猫头鹰'))
}

// 4. Shorthand string layouts, preset aliases & flat layout objects
{
  assert.deepEqual(validateMessageLayout('grid-3x3', 9), { gallery: { preset: 'grid-3x3' } })
  assert.deepEqual(validateMessageLayout('3x3', 9), { gallery: { preset: 'grid-3x3' } })
  assert.deepEqual(validateMessageLayout('9-grid', 9), { gallery: { preset: 'grid-3x3' } })
  assert.deepEqual(validateMessageLayout('2x2', 4), { gallery: { preset: 'grid-2x2' } })
  assert.deepEqual(validateMessageLayout('grid-2x3', 6), { gallery: { preset: 'grid', columns: 3 } })
  assert.deepEqual(validateMessageLayout('album', 5), { gallery: { preset: 'auto' } })
  assert.deepEqual(
    validateMessageLayout({ preset: 'grid-2x2', placement: 'before', aspect: '1:1', captions: ['A', 'B', 'C', 'D'] }, 4),
    { placement: 'before', gallery: { preset: 'grid-2x2', aspect: '1:1', captions: ['A', 'B', 'C', 'D'] } },
  )
  assert.throws(() => validateMessageLayout('bogus-preset', 4), /Invalid layout preset/)
}

// 5. Auto-grouping consecutive plain inline attachment images into unified gallery segments
{
  const stackedMd = [
    '换一批新的日本照片：',
    '',
    '![樱花石板路](attachment:1)',
    '',
    '![雪中三重塔](attachment:2)',
    '',
    '![银杏并木](attachment:3)',
    '',
    '![日式便当](attachment:4)',
    '',
    '![皮卡丘展柜](attachment:5)',
    '',
    '均来自 Telegram「HiKARi 光」',
  ].join('\n')
  const segs = segmentMessageWithInlineGalleries(stackedMd)
  assert.ok(segs && segs.length === 3, 'Should split into intro markdown + 5-image gallery + footer markdown')
  assert.equal(segs[0].kind, 'markdown')
  assert.equal(segs[1].kind, 'gallery')
  assert.deepEqual(segs[1].indices, [0, 1, 2, 3, 4])
  assert.deepEqual(segs[1].captions, ['樱花石板路', '雪中三重塔', '银杏并木', '日式便当', '皮卡丘展柜'])
  assert.equal(segs[2].kind, 'markdown')

  // Explicit stack preset opts out of auto-grouping
  assert.equal(segmentMessageWithInlineGalleries(stackedMd, { gallery: { preset: 'stack' } }), null)
  // Single lone image does not coalesce
  assert.equal(segmentMessageWithInlineGalleries('主图：\n\n![单图](attachment:1)\n\n说明'), null)
  // Explicit single-image size opts out of auto-grouping
  assert.equal(segmentMessageWithInlineGalleries('![a](attachment:1?size=sm)\n\n![b](attachment:2?size=sm)'), null)
}

console.log('PASS message-media-layout-test: dimensions, schema validation, inline syntax, blocks, presets, remap, shorthand & auto-grouping')
