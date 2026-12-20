export type DetectedImageFormat = {
  mime: string
  ext: string
  animated?: boolean
  transcodeForCompat?: boolean
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff])

/** Detect real image format via file header magic bytes (never trusting filename extensions alone). */
export function detectImageFormat(bytes: Buffer): DetectedImageFormat | null {
  if (bytes.length < 4) return null
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIG)) {
    return { mime: 'image/png', ext: '.png' }
  }
  if (bytes.subarray(0, 3).equals(JPEG_SIG)) {
    return { mime: 'image/jpeg', ext: '.jpg' }
  }
  if (bytes.length >= 6) {
    const head6 = bytes.subarray(0, 6).toString('ascii')
    if (head6 === 'GIF87a' || head6 === 'GIF89a') {
      return { mime: 'image/gif', ext: '.gif', animated: true }
    }
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    // Walk actual RIFF sub-chunks (avoids false positives on EXIF/XMP text like "ANIMATION").
    let animated = false
    let pos = 12
    const limit = Math.min(bytes.length, 4096)
    while (pos + 8 <= limit) {
      const fourcc = bytes.subarray(pos, pos + 4).toString('ascii')
      const chunkLen = bytes.readUInt32LE(pos + 4)
      const dataStart = pos + 8
      if (fourcc === 'ANIM') {
        animated = true
        break
      }
      if (fourcc === 'VP8X' && dataStart < bytes.length && (bytes[dataStart] & 0x02) !== 0) {
        animated = true
        break
      }
      const step = 8 + chunkLen + (chunkLen & 1)
      if (step <= 8 || pos + step > limit) break
      pos += step
    }
    return { mime: 'image/webp', ext: '.webp', animated, transcodeForCompat: !animated }
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mime: 'image/bmp', ext: '.bmp' }
  }
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  ) {
    return { mime: 'image/tiff', ext: '.tiff' }
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii')
    if (brand === 'avif') return { mime: 'image/avif', ext: '.avif', animated: false, transcodeForCompat: true }
    if (brand === 'avis') return { mime: 'image/avif', ext: '.avif', animated: true, transcodeForCompat: false }
  }
  const probe = bytes.subarray(0, Math.min(bytes.length, 512)).toString('utf8').trimStart()
  if (/^(?:<\?xml[\s\S]{0,160}\?>\s*)?(?:<!doctype\s+svg[^>]*>\s*)?<svg[\s>]/i.test(probe)) {
    return { mime: 'image/svg+xml', ext: '.svg', transcodeForCompat: true }
  }
  return null
}
