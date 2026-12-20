/** Escape all RegExp special characters so a literal string can be safely embedded in `new RegExp(...)`. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Parse a JSON string defensively, returning `fallback` when the input is empty or malformed.
 * Prevents a single corrupt database cell or cache entry from crashing an entire list read.
 */
export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}
