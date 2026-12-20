import { memo, useEffect, useMemo, useState } from 'react'
import { BoundedLru } from '../utils/boundedLru'
import '../styles/math-formula.css'

const katexHtmlCache = new BoundedLru<string, string>(500)
type KatexApi = typeof import('katex').default
let loadedKatex: KatexApi | null = null
let loadingKatex: Promise<KatexApi> | null = null

function ensureKatex() {
  loadingKatex ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([mod]) => {
    loadedKatex = mod.default ?? mod
    return loadedKatex
  }).catch((error: unknown) => {
    loadingKatex = null
    throw error
  })
  return loadingKatex
}

export const MathFormula = memo(function MathFormula({ text, display = false }: { text: string; display?: boolean }) {
  const [ready, setReady] = useState(() => loadedKatex !== null)
  useEffect(() => {
    if (ready) return
    let active = true
    void ensureKatex().then(() => { if (active) setReady(true) }, () => {})
    return () => { active = false }
  }, [ready])
  const html = useMemo(() => {
    if (!ready || !loadedKatex) return null
    const key = (display ? '1:' : '0:') + text
    const cached = katexHtmlCache.get(key)
    if (cached !== undefined) return cached
    const rendered = loadedKatex.renderToString(text, {
      displayMode: display, throwOnError: false, trust: false, strict: 'ignore', maxSize: 20, maxExpand: 1000, macros: {},
    })
    if (text.length <= 12_000) katexHtmlCache.set(key, rendered)
    return rendered
  }, [ready, text, display])
  const classes = 'rich-math ' + (display ? 'rich-math-block' : 'rich-math-inline')
  if (html === null) return <code className={classes} data-quote-atomic>{text}</code>
  return <span className={classes} data-quote-atomic dangerouslySetInnerHTML={{ __html: html }} />
})
