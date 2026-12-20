import fs from 'node:fs'
import sharp from 'sharp'

const landmarks = JSON.parse(fs.readFileSync(new URL('avatar-head-layout.json', import.meta.url)))
const side = 256
const headTop = 10
const chinLine = 240

// These source designs use a mask or a visor in place of exposed eyes.
const masked = /-(?:cursed-arm|hundred-faces|lancelot|medusa)-/

function readFrame(source, width, height, number) {
  return sharp(source).extract({ left: number * width, top: 0, width, height }).ensureAlpha().raw().toBuffer()
}

function findCrown(data, width, center, chin) {
  for (let y = 0; y < chin; y++) {
    let ink = 0
    for (let x = Math.max(0, center - 124); x < Math.min(width, center + 124); x++) {
      if (data[(y * width + x) * 4 + 3] > 144 && ++ink >= 3) return y
    }
  }
  throw Error('Could not find the head silhouette')
}

function registerBlink(open, blink, width, height, center, crown, eyes, chin) {
  // Register only the hair and forehead. The eyelids are the part that changes.
  const points = []
  const radius = Math.min(92, Math.round((chin - crown) * .39))
  for (let y = crown; y < eyes - 7; y += 4) {
    for (let x = center - radius; x <= center + radius; x += 4) {
      const at = (y * width + x) * 4
      if (open[at + 3] > 195) points.push([x, y, open[at], open[at + 1], open[at + 2]])
    }
  }
  let best = { dx: 0, dy: 0, scale: 1, score: Infinity }
  const compare = (dx, dy, scale) => {
    let cost = 0
    for (const [x, y, red, green, blue] of points) {
      const sx = Math.round(center + (x - center) * scale + dx)
      const sy = Math.round(eyes + (y - eyes) * scale + dy)
      if (sx < 0 || sx >= width || sy < 0 || sy >= height) { cost += 765; continue }
      const at = (sy * width + sx) * 4
      cost += blink[at + 3] < 160 ? 720 :
        Math.abs(red - blink[at]) + Math.abs(green - blink[at + 1]) + Math.abs(blue - blink[at + 2])
    }
    const score = cost / Math.max(1, points.length) + (Math.abs(dx) + Math.abs(dy)) * .25
    if (score < best.score) best = { dx, dy, scale, score }
  }
  for (const scale of [.94, .97, 1, 1.03, 1.06]) {
    for (let dy = -16; dy <= 16; dy += 4) {
      for (let dx = -32; dx <= 32; dx += 4) compare(dx, dy, scale)
    }
  }
  const stage = best
  for (let dy = stage.dy - 3; dy <= stage.dy + 3; dy++) {
    for (let dx = stage.dx - 3; dx <= stage.dx + 3; dx++) compare(dx, dy, stage.scale)
  }
  return best
}

// The original Fate thumbnails use the persisted crop from the first authored frame.
function originalFateCrop(data, width, height, id) {
  let top = height, bottom = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] <= 48) continue
      top = Math.min(top, y)
      bottom = y
    }
  }
  const fraction = id.endsWith('-anime') ? .30 : .62
  const cropBottom = Math.min(height, top + Math.ceil((bottom - top + 1) * fraction))
  let left = width, right = -1
  for (let y = top; y < cropBottom; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] <= 48) continue
      left = Math.min(left, x)
      right = Math.max(right, x)
    }
  }
  return { left, top, width: right - left + 1, height: cropBottom - top }
}

// Fit the entire authored head inside the square, including asymmetrical hair.
function paddedHeadFraming(data, width, center, crown, chin) {
  const margin = 8
  let left = width, right = -1
  for (let y = crown; y <= chin; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] <= 48) continue
      left = Math.min(left, x)
      right = Math.max(right, x)
    }
  }
  const scale = Math.min((chinLine - headTop) / (chin - crown), (side - 2 * margin) / (right - left + 1))
  const minLeft = right + 1 + margin / scale - side / scale
  const maxLeft = left - margin / scale
  return {
    left: Math.min(maxLeft, Math.max(minLeft, center - side / (2 * scale))),
    top: chin - chinLine / scale,
    scale,
  }
}

function headPixels(data, width, height, center, eyes, framing, registration) {
  const output = Buffer.alloc(side * side * 4)
  const { dx, dy, scale: alignment } = registration
  for (let y = 0; y < side; y++) {
    const ny = framing.top + y / framing.scale
    const sy = eyes + (ny - eyes) * alignment + dy
    const iy = Math.floor(sy)
    if (iy < 0 || iy + 1 >= height) continue
    const fy = sy - iy
    for (let x = 0; x < side; x++) {
      const nx = framing.left + x / framing.scale
      const sx = center + (nx - center) * alignment + dx
      const ix = Math.floor(sx)
      if (ix < 0 || ix + 1 >= width) continue
      const fx = sx - ix
      const base = (iy * width + ix) * 4
      const samples = [base, base + 4, base + width * 4, base + width * 4 + 4]
      const weights = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy]
      const weightedAlpha = weights.map((weight, index) => weight * data[samples[index] + 3])
      const alpha = weightedAlpha[0] + weightedAlpha[1] + weightedAlpha[2] + weightedAlpha[3]
      if (!alpha) continue
      const at = (y * side + x) * 4
      output[at + 3] = Math.round(alpha)
      for (let channel = 0; channel < 3; channel++) {
        output[at + channel] = Math.round(samples.reduce((sum, sample, index) =>
          sum + data[sample + channel] * weightedAlpha[index], 0) / alpha)
      }
    }
  }
  return output
}

export async function buildHeadPortrait(id, source, width, height) {
  const [center, eyes, chin] = landmarks[id] ?? []
  if (!chin) throw Error('Missing portrait landmarks for ' + id)
  const [open, authoredBlink] = await Promise.all([readFrame(source, width, height, 0), readFrame(source, width, height, 1)])
  let blink = authoredBlink
  const crown = findCrown(open, width, center, chin)
  const neutral = { dx: 0, dy: 0, scale: 1 }
  const keepLegacyCrop = id.startsWith('fate-') && !id.startsWith('fate-gilgamesh-')
  const crop = keepLegacyCrop ? originalFateCrop(open, width, height, id) : undefined
  const scale = crop ? side / Math.min(crop.width, crop.height) : 1
  const framing = crop ? {
    left: crop.left + (crop.width - side / scale) / 2,
    top: crop.top, scale,
  } : paddedHeadFraming(open, width, center, crown, chin)
  const sourceRaw = { width, height, channels: 4 }
  // Re-encode the exact old Fate crop with its original sampling rather than
  // passing the neutral portrait through the animation registration.
  const original = crop && sharp(open, { raw: sourceRaw }).extract(crop)
    .resize(side, side, { fit: 'cover', position: 'top' })
  const first = original ? await original.clone().raw().toBuffer() :
    headPixels(open, width, height, center, eyes, framing, neutral)
  let adjustment = registerBlink(open, blink, width, height, center, crown, eyes, chin)
  if (adjustment.score > 120 && !masked.test(id)) {
    const alternate = await readFrame(source, width, height, 6)
    const alternateAlignment = registerBlink(open, alternate, width, height, center, crown, eyes, chin)
    if (alternateAlignment.score < adjustment.score) {
      adjustment = alternateAlignment
      blink = alternate
    }
  }
  const second = masked.test(id) || adjustment.score > 120 ? first :
    headPixels(blink, width, height, center, eyes, framing, adjustment)
  const raw = { width: side, height: side, channels: 4 }
  return {
    portrait: await (original || sharp(first, { raw })).webp({ lossless: true }).toBuffer(),
    animation: await encodePair(first, second),
    layout: { center, crown, eyes, chin, ...(crop ? { originalFateCrop: crop } : {}), blinkRegistration: adjustment },
  }
}

function encodePair(first, second) {
  const pair = Buffer.alloc(side * side * 8)
  for (let y = 0; y < side; y++) {
    first.copy(pair, y * side * 8, y * side * 4, (y + 1) * side * 4)
    second.copy(pair, y * side * 8 + side * 4, y * side * 4, (y + 1) * side * 4)
  }
  return sharp(pair, { raw: { width: side * 2, height: side, channels: 4 } }).webp({ lossless: true }).toBuffer()
}
