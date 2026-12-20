import type { FileLocation } from './transfers'

export type NativeImageDragPrepareRequest = {
  location?: FileLocation
  dataUrl?: string
  compatiblePngDataUrl?: string
  name?: string
}

export type NativeImageDragPrepareResult = {
  ok: boolean
  token?: string
  filename?: string
  mimeType?: string
  bytes?: number
  error?: string
}

export type NativeImageDragRequest = NativeImageDragPrepareRequest & {
  token?: string
  iconDataUrl?: string
}

export type NativeImageDragEndEvent = {
  ok: boolean
  filename?: string
  mimeType?: string
  error?: string
}
