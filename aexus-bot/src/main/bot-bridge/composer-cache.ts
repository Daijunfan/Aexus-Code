import { join } from 'node:path'
import { APP_HOME } from '../../shared/core-paths'
import type { ChatComposerChoice, ChatComposerTrigger } from '../../shared/bot-skills'
import { atomicJson, readJsonImmutable } from '../atomic-file'

type Catalog = Partial<Record<ChatComposerTrigger, ChatComposerChoice[]>>
const file = join(APP_HOME, 'chats-web', 'composer-options.json')
const read = () => readJsonImmutable<Record<string, Catalog>>(file, () => ({}))

export function hasComposerCatalog(scope: string, trigger: ChatComposerTrigger) {
  return read()[scope]?.[trigger] !== undefined
}

export function cachedComposerChoices(scope: string, trigger: ChatComposerTrigger, query = '') {
  const term = query.trim().toLowerCase()
  return (read()[scope]?.[trigger] ?? []).filter(choice => choice.label.toLowerCase().includes(term))
}

export function cachedProviderComposerChoices(
  providerId: string,
  trigger: ChatComposerTrigger,
  query = '',
  extraScopes?: readonly string[],
): ChatComposerChoice[] {
  const catalog = read()
  const prefix = `${providerId}:`
  const scopeSet = extraScopes?.length ? new Set(extraScopes) : null
  const term = query.trim().toLowerCase()
  const merged = new Map<string, ChatComposerChoice>()
  for (const [scope, entry] of Object.entries(catalog)) {
    const matched =
      scope.startsWith(prefix) ||
      Boolean(scopeSet?.has(scope)) ||
      scope.includes(`,"${providerId}",`)
    if (!matched) continue
    for (const choice of entry?.[trigger] ?? []) {
      const key = `${choice.kind}:${choice.label.toLowerCase()}`
      if (!merged.has(key)) merged.set(key, choice)
    }
  }
  return [...merged.values()].filter(choice => !term || choice.label.toLowerCase().includes(term))
}

export function saveComposerChoices(scope: string, trigger: ChatComposerTrigger, query: string, items: ChatComposerChoice[]) {
  const catalog = read()
  const previous = catalog[scope] ?? {}
  const term = query.trim().toLowerCase()
  const retained = term ? (previous[trigger] ?? []).filter(choice => !choice.label.toLowerCase().includes(term)) : []
  const choices = [...new Map([...retained, ...items].map(choice => [`${choice.kind}:${choice.label}`, choice])).values()]
  atomicJson(file, { ...catalog, [scope]: { ...previous, [trigger]: choices } }, false, 'background')
  return choices.filter(choice => choice.label.toLowerCase().includes(term))
}

export function discardComposerChoices(scope: string) {
  const catalog = read()
  if (!catalog[scope]) return
  const { [scope]: _removed, ...rest } = catalog
  atomicJson(file, rest, false, 'background')
}
