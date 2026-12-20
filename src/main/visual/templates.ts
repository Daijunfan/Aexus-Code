import fs from 'node:fs'
import path from 'node:path'
import { CHANNEL_PLATFORM_NAMES, type ChannelPost } from '../../shared/channels'
import type { MessageVisualCard, VisualCardBlock } from '../../shared/visual-cards'
import type { CaptureHighlight } from '../../shared/visual-capture'
import { applicationRoot } from '../resources'

export function esc(text: unknown): string {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function formatTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  } catch {
    return new Date(ts).toISOString().slice(0, 16).replace('T', ' ')
  }
}

export const PLATFORM_META: Record<string, { label: string; color: string; bg: string; iconFile?: string }> = {
  x: { label: 'X', color: '#0f172a', bg: '#e2e8f0', iconFile: 'x.svg' },
  telegram: { label: 'Telegram', color: '#0284c7', bg: '#e0f2fe', iconFile: 'telegram.svg' },
  youtube: { label: 'YouTube', color: '#dc2626', bg: '#fee2e2', iconFile: 'youtube.png' },
  zhihu: { label: '知乎', color: '#2563eb', bg: '#dbeafe', iconFile: 'zhihu.jpg' },
  linkedin: { label: 'LinkedIn', color: '#1d4ed8', bg: '#dbeafe', iconFile: 'linkedin.jpg' },
  reddit: { label: 'Reddit', color: '#ea580c', bg: '#ffedd5', iconFile: 'reddit.png' },
}

export function platformIconDataUrl(plugin: string): string | undefined {
  const file = PLATFORM_META[plugin]?.iconFile
  if (!file) return undefined
  const candidates = [
    path.join(applicationRoot(), 'src/renderer/src/assets/channel-icons', file),
    path.join(process.cwd(), 'src/renderer/src/assets/channel-icons', file),
  ]
  for (const full of candidates) {
    if (fs.existsSync(full)) {
      const ext = path.extname(full).toLowerCase()
      const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.png' ? 'image/png' : 'image/jpeg'
      return `data:${mime};base64,${fs.readFileSync(full).toString('base64')}`
    }
  }
  return undefined
}


export function baseThemeCss(theme: 'light' | 'dark'): string {
  const dark = theme === 'dark'
  return `
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:${dark ? '#0f1320' : '#f4f6fb'};color:${dark ? '#f1f5f9' : '#0f172a'};font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","SF Pro Display","Helvetica Neue",Inter,sans-serif;-webkit-font-smoothing:antialiased;line-height:1.55}
.canvas-shell{padding:20px;display:flex;flex-direction:column;gap:14px;position:relative}
.social-card{background:${dark ? 'rgba(26,31,46,0.96)' : '#ffffff'};border:1px solid ${dark ? 'rgba(255,255,255,0.10)' : 'rgba(15,23,42,0.08)'};border-radius:18px;padding:18px 20px;box-shadow:${dark ? '0 14px 36px rgba(0,0,0,0.45)' : '0 10px 28px rgba(15,23,42,0.07)'};position:relative;overflow:hidden}
.social-head{display:flex;align-items:center;gap:12px;margin-bottom:12px}
.avatar{width:44px;height:44px;border-radius:14px;overflow:hidden;flex:none;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:16px;color:#fff;background:linear-gradient(135deg,#6366f1,#8b5cf6);box-shadow:0 2px 8px rgba(0,0,0,0.12)}
.avatar img{width:100%;height:100%;object-fit:cover}
.author-meta{min-width:0;flex:1}
.author-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.author-name{font-size:15.5px;font-weight:700;color:${dark ? '#f8fafc' : '#0f172a'}}
.platform-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:650;background:${dark ? 'rgba(129,140,248,0.18)' : '#eef2ff'};color:${dark ? '#c7d2fe' : '#4338ca'}}
.platform-pill img{width:13px;height:13px;border-radius:3px;object-fit:contain}
.sub-row{font-size:12px;color:${dark ? '#94a3b8' : '#64748b'};margin-top:2px;display:flex;align-items:center;gap:6px}
.post-title{font-size:17px;font-weight:700;line-height:1.4;margin-bottom:8px;color:${dark ? '#ffffff' : '#0f172a'}}
.post-body{font-size:14.2px;line-height:1.68;color:${dark ? '#e2e8f0' : '#1e293b'};white-space:pre-wrap;word-break:break-word}
.post-body mark{background:${dark ? 'rgba(250,204,21,0.28)' : '#fef08a'};color:inherit;padding:1px 4px;border-radius:4px}
.photo-grid{display:grid;gap:8px;margin-top:12px;border-radius:14px;overflow:hidden}
.photo-grid.c1{grid-template-columns:1fr}
.photo-grid.c2{grid-template-columns:1fr 1fr}
.photo-grid.c3,.photo-grid.c4{grid-template-columns:1fr 1fr}
.photo-tile{position:relative;background:${dark ? '#111827' : '#f1f5f9'};border-radius:10px;overflow:hidden;max-height:360px}
.photo-tile img{width:100%;height:100%;max-height:360px;object-fit:cover;display:block}
.doc-strip{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.doc-chip{display:inline-flex;align-items:center;gap:6px;padding:6px 11px;border-radius:10px;font-size:12px;background:${dark ? 'rgba(255,255,255,0.06)' : '#f8fafc'};border:1px solid ${dark ? 'rgba(255,255,255,0.08)' : '#e2e8f0'}}
.stats-foot{display:flex;align-items:center;flex-wrap:wrap;gap:12px;margin-top:14px;padding-top:11px;border-top:1px solid ${dark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.06)'};font-size:12px;color:${dark ? '#94a3b8' : '#64748b'}}
.reaction-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;background:${dark ? 'rgba(255,255,255,0.08)' : '#f1f5f9'};font-size:11.5px;color:${dark ? '#e2e8f0' : '#334155'}}
.annotation-bar{background:${dark ? 'linear-gradient(135deg,rgba(99,102,241,0.22),rgba(139,92,246,0.16))' : 'linear-gradient(135deg,#eef2ff,#f5f3ff)'};border:1px solid ${dark ? 'rgba(129,140,248,0.35)' : 'rgba(99,102,241,0.22)'};border-radius:12px;padding:10px 14px;font-size:12.5px;color:${dark ? '#e0e7ff' : '#312e81'};display:flex;align-items:center;gap:8px}
.highlight-overlay{position:absolute;border:2.5px solid #f59e0b;background:rgba(245,158,11,0.10);border-radius:10px;pointer-events:none;z-index:10}
.highlight-tag{position:absolute;top:-24px;left:0;background:#f59e0b;color:#fff;font-size:11px;font-weight:700;padding:2px 8px;border-radius:6px;white-space:nowrap}
.wb-header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:14px;border-bottom:1px solid ${dark ? 'rgba(255,255,255,0.09)' : '#e2e8f0'}}
.status-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 11px;border-radius:999px;font-size:11.5px;font-weight:650}
.status-pill.busy{background:rgba(99,102,241,0.16);color:${dark ? '#a5b4fc' : '#4338ca'}}
.status-pill.blocked{background:rgba(245,158,11,0.18);color:${dark ? '#fcd34d' : '#b45309'}}
.status-pill.idle{background:rgba(16,185,129,0.16);color:${dark ? '#6ee7b7' : '#047857'}}
.status-pill.error{background:rgba(239,68,68,0.18);color:${dark ? '#fca5a5' : '#b91c1c'}}
.wb-section{margin-top:12px;background:${dark ? 'rgba(15,23,42,0.55)' : '#f8fafc'};border:1px solid ${dark ? 'rgba(255,255,255,0.07)' : '#e2e8f0'};border-radius:12px;padding:12px 14px}
.wb-section h4{font-size:11.5px;text-transform:uppercase;letter-spacing:.04em;color:${dark ? '#94a3b8' : '#64748b'};margin-bottom:8px}
.turn-row{padding:8px 10px;border-radius:10px;margin-bottom:6px;font-size:12.5px;line-height:1.5;background:${dark ? 'rgba(30,41,59,0.75)' : '#ffffff'};border:1px solid ${dark ? 'rgba(255,255,255,0.06)' : '#e2e8f0'}}
.turn-row.user{border-left:3px solid #6366f1}
.turn-row.assistant{border-left:3px solid #10b981}
.tool-chip{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;padding:5px 8px;border-radius:7px;margin-top:5px;background:${dark ? 'rgba(2,6,23,0.75)' : '#0f172a'};color:#e2e8f0;overflow:hidden;white-space:pre-wrap;word-break:break-word}
.metric-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-top:10px}
.metric-box{padding:10px 12px;border-radius:12px;background:${dark ? 'rgba(15,23,42,0.65)' : '#f8fafc'};border:1px solid ${dark ? 'rgba(255,255,255,0.08)' : '#e2e8f0'}}
.metric-box small{display:block;font-size:11px;color:${dark ? '#94a3b8' : '#64748b'}}
.metric-box strong{display:block;font-size:16px;font-weight:700;margin-top:2px}
`
}

export function applyHighlightText(raw: string, highlight?: CaptureHighlight): string {
  const escaped = esc(raw)
  if (!highlight?.text?.trim()) return escaped
  const needle = esc(highlight.text.trim())
  const idx = escaped.toLowerCase().indexOf(needle.toLowerCase())
  if (idx < 0) return escaped
  return escaped.slice(0, idx) + `<mark>${escaped.slice(idx, idx + needle.length)}</mark>` + escaped.slice(idx + needle.length)
}

export function buildSocialPostHtml(
  items: Array<{ post: ChannelPost; avatarDataUrl?: string; photoDataUrls: Array<{ name: string; dataUrl: string }> }>,
  options: { theme: 'light' | 'dark'; highlight?: CaptureHighlight; annotation?: string; view: string },
): string {
  const cardsHtml = items
    .map(({ post, avatarDataUrl, photoDataUrls }) => {
      const meta = PLATFORM_META[post.plugin] ?? {
        label: CHANNEL_PLATFORM_NAMES[post.plugin as keyof typeof CHANNEL_PLATFORM_NAMES] ?? post.plugin,
        color: '#4f46e5',
        bg: '#eef2ff',
      }
      const brandIcon = platformIconDataUrl(post.plugin)
      const author = (post.authorName || post.sourceName || 'Author').replace(/^\/(?=(?:u|r)\/)/i, '')
      const initials = Array.from(author.replace(/^[@r/]+/i, '')).slice(0, 2).join('').toUpperCase() || 'A'
      const handleMatch = post.authorUrl?.match(/(?:x\.com|twitter\.com|youtube\.com)\/@?([^/?#]+)/)
      const handle = handleMatch?.[1] ? `@${handleMatch[1]}` : post.plugin === 'reddit' ? post.sourceName : ''
      const bodyText = (post.body || '').slice(0, 2400)
      const photoClass = `c${Math.min(4, Math.max(1, photoDataUrls.length))}`
      const photosHtml = photoDataUrls.length
        ? `<div class="photo-grid ${photoClass}">${photoDataUrls
            .map((img) => `<div class="photo-tile"><img src="${img.dataUrl}" alt="${esc(img.name)}"/></div>`)
            .join('')}</div>`
        : ''
      const docsHtml = post.files?.length
        ? `<div class="doc-strip">${post.files
            .slice(0, 4)
            .map((f) => `<span class="doc-chip">📎 ${esc(f.name)}</span>`)
            .join('')}</div>`
        : ''
      const reactions = post.telegram?.reactions ?? []
      const stats: string[] = []
      if (post.telegram?.views) stats.push(`👁 ${post.telegram.views.toLocaleString()} 阅读`)
      if (post.telegram?.subscriberCount) stats.push(`👥 ${post.telegram.subscriberCount.toLocaleString()} 订阅`)
      if (post.url) stats.push(`🔗 ${esc(post.url.replace(/^https?:\/\//, '').slice(0, 46))}`)
      const statsHtml =
        stats.length || reactions.length
          ? `<div class="stats-foot">${stats.map((s) => `<span>${s}</span>`).join('')}${reactions
              .slice(0, 6)
              .map((r) => `<span class="reaction-chip">${esc(r.emoji)} ${r.count}</span>`)
              .join('')}</div>`
          : ''
      return `<article class="social-card">
        <header class="social-head">
          <div class="avatar">${avatarDataUrl ? `<img src="${avatarDataUrl}" alt=""/>` : esc(initials)}</div>
          <div class="author-meta">
            <div class="author-row">
              <span class="author-name">${esc(author)}</span>
              <span class="platform-pill">${brandIcon ? `<img src="${brandIcon}" alt=""/>` : ''}${esc(meta.label)}</span>
            </div>
            <div class="sub-row">${handle ? `<span>${esc(handle)}</span><span>·</span>` : ''}<span>${esc(formatTime(post.publishedAt))}</span>${post.sourceName && post.sourceName !== author ? `<span>· ${esc(post.sourceName)}</span>` : ''}</div>
          </div>
        </header>
        ${post.title && post.title.trim() !== bodyText.trim() ? `<h2 class="post-title">${applyHighlightText(post.title, options.highlight)}</h2>` : ''}
        ${bodyText ? `<div class="post-body">${applyHighlightText(bodyText, options.highlight)}</div>` : ''}
        ${photosHtml}
        ${docsHtml}
        ${statsHtml}
      </article>`
    })
    .join('')

  const highlightOverlay = options.highlight?.box
    ? `<div class="highlight-overlay" style="left:${options.highlight.box.x}px;top:${options.highlight.box.y}px;width:${options.highlight.box.width}px;height:${options.highlight.box.height}px;border-color:${esc(options.highlight.color || '#f59e0b')}">${options.highlight.label ? `<span class="highlight-tag" style="background:${esc(options.highlight.color || '#f59e0b')}">${esc(options.highlight.label)}</span>` : ''}</div>`
    : ''
  const annotationBar = options.annotation
    ? `<div class="annotation-bar"><span>✨</span><span>${esc(options.annotation)}</span></div>`
    : ''
  return `<!doctype html><html><head><meta charset="utf-8"><style>${baseThemeCss(options.theme)}</style></head><body><div class="canvas-shell">${annotationBar}${cardsHtml}${highlightOverlay}</div></body></html>`
}



// Helper exported for visual-cards.ts to render rich card snapshots consistently
export function renderRichCardHtml(card: MessageVisualCard, theme: 'light' | 'dark'): string {
  const blocksHtml = (card.blocks ?? [])
    .map((block: VisualCardBlock) => {
      if (block.kind === 'heading') return `<h3 class="post-title" style="font-size:${block.level === 1 ? 17 : block.level === 2 ? 15 : 14}px">${esc(block.text)}</h3>`
      if (block.kind === 'paragraph') return `<p class="post-body" style="margin-bottom:6px">${esc(block.text)}</p>`
      if (block.kind === 'callout') return `<div class="annotation-bar" style="margin:6px 0"><span>${esc(block.icon ?? '💡')}</span><span>${esc(block.text)}</span></div>`
      if (block.kind === 'checklist') {
        return `<div class="wb-section">${block.items
          .map((it) => `<div style="font-size:13px;margin:3px 0">${it.checked ? '☑' : '☐'} ${esc(it.text)}</div>`)
          .join('')}</div>`
      }
      if (block.kind === 'code') return `<div class="tool-chip">${esc(block.code)}</div>`
      if (block.kind === 'quote') return `<div class="turn-row user"><div>“${esc(block.text)}”</div>${block.note ? `<div class="sub-row">批注：${esc(block.note)}</div>` : ''}</div>`
      if (block.kind === 'table') {
        return `<div class="wb-section"><table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr>${block.columns
          .map((c) => `<th style="text-align:left;padding:5px 6px;border-bottom:1px solid rgba(148,163,184,0.3)">${esc(c)}</th>`)
          .join('')}</tr></thead><tbody>${block.rows
          .slice(0, 10)
          .map((r) => `<tr>${r.map((cell) => `<td style="padding:5px 6px;border-bottom:1px solid rgba(148,163,184,0.14)">${esc(cell)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`
      }
      if (block.kind === 'bars') {
        return `<div class="wb-section">${block.title ? `<h4>${esc(block.title)}</h4>` : ''}${block.items
          .map(
            (it) =>
              `<div style="margin:6px 0"><div style="display:flex;justify-content:space-between;font-size:12px"><span>${esc(it.label)}</span><strong>${esc(it.display)}</strong></div><div style="height:7px;border-radius:99px;background:rgba(148,163,184,0.22);overflow:hidden;margin-top:3px"><div style="height:100%;width:${Math.max(4, Math.min(100, Math.round(it.ratio * 100)))}%;background:#6366f1;border-radius:99px"></div></div></div>`,
          )
          .join('')}</div>`
      }
      return ''
    })
    .join('')
  return `<!doctype html><html><head><meta charset="utf-8"><style>${baseThemeCss(theme)}</style></head><body><div class="canvas-shell"><section class="social-card">
    <header class="wb-header">
      <div>
        <div class="author-name">${card.icon ? `${esc(card.icon)} ` : ''}${esc(card.title)}</div>
        ${card.subtitle ? `<div class="sub-row">${esc(card.subtitle)}</div>` : ''}
      </div>
      ${card.badge ? `<span class="status-pill busy">${esc(card.badge)}</span>` : ''}
    </header>
    ${card.summary ? `<p class="post-body" style="margin-top:10px">${esc(card.summary)}</p>` : ''}
    ${card.metrics?.length ? `<div class="metric-grid">${card.metrics.map((m) => `<div class="metric-box"><small>${esc(m.label)}</small><strong>${esc(m.value)}</strong></div>`).join('')}</div>` : ''}
    <div style="margin-top:10px">${blocksHtml}</div>
  </section></div></body></html>`
}

