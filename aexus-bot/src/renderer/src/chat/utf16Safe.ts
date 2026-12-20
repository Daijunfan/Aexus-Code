export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

export function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * Align UTF-16 code-unit bounds so neither boundary splits a surrogate pair:
 * - If start lands on a low surrogate (0xDC00..0xDFFF) preceded by a high surrogate, advances start by 1.
 * - If end - 1 lands on a high surrogate (0xD800..0xDBFF), retreats end by 1.
 */
export function alignUtf16SliceBounds(text: string, start = 0, end: number = text.length): [number, number] {
  const len = text.length
  if (len === 0) return [0, 0]
  let s = start < 0 ? Math.max(len + Math.trunc(start), 0) : Math.min(Math.max(0, Math.trunc(start)), len)
  let e = end < 0 ? Math.max(len + Math.trunc(end), 0) : Math.min(Math.max(0, Math.trunc(end)), len)
  if (s > 0 && s < len && isLowSurrogate(text.charCodeAt(s)) && isHighSurrogate(text.charCodeAt(s - 1))) {
    s += 1
  }
  if (e <= s) return [s, s]
  if (e > s && isHighSurrogate(text.charCodeAt(e - 1)) && (e === len || isLowSurrogate(text.charCodeAt(e)))) {
    e -= 1
  }
  return e <= s ? [s, s] : [s, e]
}

export function sliceUtf16Safe(text: string, start = 0, end: number = text.length): string {
  if (!text) return ''
  const [s, e] = alignUtf16SliceBounds(text, start, end)
  return e <= s ? '' : text.slice(s, e)
}

export function truncateUtf16WithEllipsis(text: string, maxUnits: number, ellipsis = '…'): string {
  if (!text) return ''
  if (text.length <= maxUnits) return sliceUtf16Safe(text, 0, maxUnits)
  const bodyBudget = Math.max(0, maxUnits - ellipsis.length)
  return `${sliceUtf16Safe(text, 0, bodyBudget)}${ellipsis}`
}
