/**
 * Shared Vite plugin helpers used by both `electron.vite.config.ts` and `vite.web.config.ts`.
 */
export function stubDeadEmojiMartPlugin() {
  const STUB_MART = '\0stub:emoji-mart'
  const STUB_DATA = '\0stub:emoji-mart-data'
  return {
    name: 'stub-dead-emoji-mart',
    enforce: 'pre' as const,
    resolveId(id: string) {
      if (id === 'emoji-mart') return STUB_MART
      if (id === '@emoji-mart/data') return STUB_DATA
      return null
    },
    load(id: string) {
      if (id === STUB_MART) {
        return 'export const Picker = function Picker() { return null }; export const init = () => {}; export default { Picker, init };'
      }
      if (id === STUB_DATA) {
        return 'export default { categories: [], emojis: {}, aliases: {}, sheet: { cols: 0, rows: 0 } };'
      }
      return null
    },
  }
}
