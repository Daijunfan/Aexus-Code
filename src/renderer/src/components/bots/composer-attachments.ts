import { api } from '../../api'

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i

export function isImageFile(file: File): boolean {
  if (file.type.startsWith('image/')) return true
  if (!file.type && IMAGE_EXT_RE.test(file.name)) return true
  return false
}

export function pastedFiles(data: DataTransfer | null): File[] {
  if (!data) return []
  const out: File[] = []
  const seen = new Set<string>()
  const push = (file: File | null) => {
    if (!file) return
    const key = `${file.name}:${file.size}:${file.type}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(file)
  }
  if (data.files?.length) {
    for (const file of Array.from(data.files)) push(file)
  }
  if (data.items?.length) {
    for (const item of Array.from(data.items)) {
      if (item.kind === 'file') push(item.getAsFile())
    }
  }
  return out
}

const SINGLE_IMAGE_FILENAME_RE = /^(?:file:\/\/)?[^\n\r]{1,260}\.(?:png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff?)$/i

export function shouldProbeNativeClipboardImage(data: DataTransfer | null): { probe: boolean; likelyFilenameOnly: boolean } {
  if (!data || api.mode === 'web') return { probe: false, likelyFilenameOnly: false }
  const plain = (data.getData('text/plain') || '').trim()
  const types = Array.from(data.types || [])
  const hasFileOrImageType = types.some((t) => t === 'Files' || t.startsWith('image/'))
  const likelyFilenameOnly = Boolean(plain && SINGLE_IMAGE_FILENAME_RE.test(plain))
  if (!plain || hasFileOrImageType || likelyFilenameOnly) {
    return { probe: true, likelyFilenameOnly }
  }
  return { probe: false, likelyFilenameOnly: false }
}

export async function readNativeClipboardImage(): Promise<File | null> {
  if (api.mode === 'web') return null
  try {
    const res = await api.call<{
      ok?: boolean
      image?: { name: string; mimeType: string; dataBase64: string; sizeBytes: number } | null
    }>('bot.clipboard-image', {})
    const image = res?.image
    if (!image?.dataBase64) return null
    const binary = atob(image.dataBase64.replace(/\s+/g, ''))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    const mimeType = image.mimeType || 'image/png'
    const name = image.name || 'pasted-image.png'
    return new File([bytes], name, { type: mimeType })
  } catch {
    return null
  }
}
