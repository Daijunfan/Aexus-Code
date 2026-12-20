/**
 * Fast, zero-dependency binary header reader for PNG, JPEG, GIF, WebP and BMP image dimensions.
 * Never throws on malformed or unrecognized buffers; returns undefined if dimensions cannot be parsed.
 */
export type ImageDimensions = { width: number; height: number }

export function imageDimensions(buf: Buffer | Uint8Array): ImageDimensions | undefined {
  if (!buf || buf.length < 10) return undefined

  // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20, big-endian uint32)
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const width = readUInt32BE(buf, 16)
    const height = readUInt32BE(buf, 20)
    return validDims(width, height)
  }

  // GIF87a / GIF89a: width @ 6, height @ 8 (little-endian uint16)
  if (
    buf.length >= 10 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    const width = readUInt16LE(buf, 6)
    const height = readUInt16LE(buf, 8)
    return validDims(width, height)
  }

  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
  if (
    buf.length >= 30 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    const chunk = String.fromCharCode(buf[12], buf[13], buf[14], buf[15])
    if (chunk === 'VP8X') {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
      return validDims(width, height)
    }
    if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = readUInt16LE(buf, 26) & 0x3fff
      const height = readUInt16LE(buf, 28) & 0x3fff
      return validDims(width, height)
    }
    if (chunk === 'VP8L' && buf[20] === 0x2f) {
      const b0 = buf[21]
      const b1 = buf[22]
      const b2 = buf[23]
      const b3 = buf[24]
      const width = 1 + (((b1 & 0x3f) << 8) | b0)
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
      return validDims(width, height)
    }
  }

  // JPEG: SOI (FF D8), walk markers for SOF0..SOF15 (excluding DHT=C4, JPG=C8, DAC=CC)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++
        continue
      }
      while (offset < buf.length && buf[offset] === 0xff) offset++
      if (offset >= buf.length) break
      const marker = buf[offset++]
      if (marker === 0xd8 || marker === 0x01) continue
      if (marker === 0xd9 || marker === 0xda) break
      if (offset + 2 > buf.length) break
      const length = readUInt16BE(buf, offset)
      if (length < 2) break
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      if (isSof && offset + 7 <= buf.length) {
        const height = readUInt16BE(buf, offset + 3)
        const width = readUInt16BE(buf, offset + 5)
        return validDims(width, height)
      }
      offset += length
    }
  }

  // BMP: 'BM' + DIB header width @ 18 (int32 LE), height @ 22 (int32 LE)
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const width = readInt32LE(buf, 18)
    const height = Math.abs(readInt32LE(buf, 22))
    return validDims(width, height)
  }

  return undefined
}

function validDims(width: number, height: number): ImageDimensions | undefined {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > 65535 || height > 65535) {
    return undefined
  }
  return { width, height }
}

function readUInt16BE(buf: Uint8Array, i: number) {
  return (buf[i] << 8) | buf[i + 1]
}
function readUInt16LE(buf: Uint8Array, i: number) {
  return buf[i] | (buf[i + 1] << 8)
}
function readUInt32BE(buf: Uint8Array, i: number) {
  return ((buf[i] << 24) >>> 0) + (buf[i + 1] << 16) + (buf[i + 2] << 8) + buf[i + 3]
}
function readInt32LE(buf: Uint8Array, i: number) {
  return buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24)
}
