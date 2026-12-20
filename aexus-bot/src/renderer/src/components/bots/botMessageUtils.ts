import type { ChatMessage } from '../../../../shared/chat-groups'
import { postExcerpt } from '../channel-post-model'

export function messageImagePaths(message: ChatMessage): string[] {
  const cardImages = new Set((message.visualCards ?? []).flatMap((c) => (c.images ?? []).map((img) => img.path).filter(Boolean)))
  return (message.attachments ?? []).filter((file) => file.kind === 'image' && !cardImages.has(file.path)).map((file) => file.path)
}

export function allMessageImagePaths(message: ChatMessage): string[] {
  return (message.attachments ?? []).filter((file) => file.kind === 'image').map((file) => file.path)
}

export function messageFileAttachments(message: ChatMessage) {
  return (message.attachments ?? []).filter((file) => file.kind === 'file')
}

export function messageImageDimensions(message: ChatMessage): Record<string, { width: number; height: number }> | undefined {
  const entries = (message.attachments ?? [])
    .filter((file) => file.kind === 'image' && typeof file.width === 'number' && typeof file.height === 'number')
    .map((file) => [file.path, { width: file.width!, height: file.height! }] as const)
  return entries.length ? Object.fromEntries(entries) : undefined
}

export function extractHeadingAndExcerpt(text: string): { heading: string; excerpt: string } {
  const trimmed = text.trim()
  if (!trimmed) return { heading: '', excerpt: '' }
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (!lines.length) return { heading: '', excerpt: '' }
  const firstRaw = lines[0]
  const cleanFirst = postExcerpt(firstRaw)
  const isExplicitHeading =
    /^#{1,6}\s+/.test(firstRaw) ||
    /^\*\*[^*]+\*\*$/.test(firstRaw) ||
    /^【[^】]+】/.test(firstRaw) ||
    (lines.length > 1 && cleanFirst.length > 0 && cleanFirst.length <= 72)
  if (isExplicitHeading && lines.length > 1) {
    return {
      heading: cleanFirst,
      excerpt: postExcerpt(lines.slice(1).join('\n')),
    }
  }
  const full = postExcerpt(trimmed)
  return { heading: '', excerpt: full }
}
