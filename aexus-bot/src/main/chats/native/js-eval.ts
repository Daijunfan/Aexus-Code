import vm from 'node:vm'

const MAX_STATIC_EVAL_SCRIPT_LENGTH = 32_768
const validatedEvalScripts = new Set<string>()

/**
 * Safely serialize an arbitrary value into a JavaScript literal expression suitable for
 * Electron `WebContents.executeJavaScript` / `NativeWebHost.executeInView`.
 *
 * Escapes U+2028 (LINE SEPARATOR), U+2029 (PARAGRAPH SEPARATOR), and `</` closing-tag
 * sequences so untrusted strings can never break out of JS string literals or HTML `<script>` contexts.
 */
export function serializeJsArg(value: unknown): string {
  if (value === undefined) return 'undefined'
  const json = JSON.stringify(value ?? null, (_key, inner) =>
    typeof inner === 'bigint' ? Number(inner) : inner,
  )
  if (json === undefined) return 'null'
  return json
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/<\//g, '<\\/')
}

/**
 * Coerce and clamp an arbitrary numeric input to a finite integer in `[min, max]`,
 * falling back to `fallback` when the value is `NaN`, non-numeric, or non-finite.
 */
export function safeJsInt(
  value: unknown,
  fallback: number,
  min = Number.MIN_SAFE_INTEGER,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const lo = Math.trunc(Math.min(min, max))
  const hi = Math.trunc(Math.max(min, max))
  const safeFallback = Number.isFinite(fallback)
    ? Math.min(hi, Math.max(lo, Math.trunc(fallback)))
    : lo
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN
  if (!Number.isFinite(parsed)) return safeFallback
  return Math.min(hi, Math.max(lo, Math.trunc(parsed)))
}

/**
 * Wrap a static browser-context function expression with JSON-escaped runtime arguments:
 * `(${fnSource})(${args.map(serializeJsArg).join(', ')})`.
 *
 * Dynamic prompts, CSS selectors, labels, regex patterns, URLs, and loop bounds MUST be passed
 * via `...args` rather than interpolated inside `fnSource`.
 */
export function buildViewIife(
  fnSource: string | ((...args: any[]) => unknown),
  ...args: unknown[]
): string {
  const src = typeof fnSource === 'function' ? fnSource.toString() : String(fnSource ?? '').trim()
  if (!src) {
    throw new Error('buildViewIife requires a non-empty function source')
  }
  if (/[\u2028\u2029]|<\/script/i.test(src)) {
    throw Object.assign(
      new Error('buildViewIife fnSource contains unescaped line separator or </script sequence'),
      { code: 'INVALID_EVAL_SCRIPT' },
    )
  }
  const serializedArgs = args.map((arg) => serializeJsArg(arg)).join(', ')
  return `(${src})(${serializedArgs})`
}

/**
 * Validate that a custom `responseEvalScript` is a bounded, single parenthesized JS IIFE expression
 * free of U+2028/U+2029/`</script` sequences and top-level statement/comma breakout payloads.
 */
export function assertSafeEvalScript(script: unknown): string {
  if (typeof script !== 'string') {
    throw Object.assign(new Error('responseEvalScript must be a string'), {
      code: 'INVALID_EVAL_SCRIPT',
    })
  }
  const trimmed = script.trim()
  if (!trimmed || trimmed.length > MAX_STATIC_EVAL_SCRIPT_LENGTH) {
    throw Object.assign(
      new Error(`responseEvalScript must be between 1 and ${MAX_STATIC_EVAL_SCRIPT_LENGTH} chars`),
      { code: 'INVALID_EVAL_SCRIPT' },
    )
  }
  if (validatedEvalScripts.has(trimmed)) {
    return trimmed
  }
  if (/[\u2028\u2029]|<\/script/i.test(trimmed)) {
    throw Object.assign(
      new Error('responseEvalScript contains forbidden line separator or </script sequence'),
      { code: 'INVALID_EVAL_SCRIPT' },
    )
  }
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) {
    throw Object.assign(
      new Error('responseEvalScript must be a parenthesized IIFE expression'),
      { code: 'INVALID_EVAL_SCRIPT' },
    )
  }
  try {
    // Parenthesized expression rejects top-level `;` statement lists; class field initializer rejects top-level `,` sequence operators.
    new vm.Script(`((\n${trimmed}\n))`)
    new vm.Script(`(class { __x = \n${trimmed}\n })`)
  } catch (err) {
    throw Object.assign(
      new Error(`responseEvalScript failed syntax validation: ${(err as Error)?.message || String(err)}`),
      { code: 'INVALID_EVAL_SCRIPT' },
    )
  }
  if (validatedEvalScripts.size >= 128) {
    validatedEvalScripts.clear()
  }
  validatedEvalScripts.add(trimmed)
  return trimmed
}
