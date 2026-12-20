import { nonemptySchema, objectSchema } from './api-schema.ts'
import { normalizeFolderSlug } from './directory-names.ts'

export type StorageFolderInput = {
  hostId?: string
  directory?: string
  mode: 'create' | 'bind'
  folderName?: string
}

export type GroupStorage = {
  kind: 'local' | 'remote'
  directory: string
  hostId?: string
}

export const STORAGE_FOLDER_SCHEMA = objectSchema(
  {
    hostId: { anyOf: [nonemptySchema, { type: 'null' }] },
    directory: nonemptySchema,
    mode: { enum: ['create', 'bind'] },
    folderName: nonemptySchema,
  },
  ['mode'],
)

/** Explicit user-supplied folder label validation; independent of display renames. */
export function storageFolderName(value: string): string {
  const name = value.trim()
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.length > 120 ||
    /[<>:"/\\|?*\x00-\x1f]/.test(name) ||
    /[. ]$/.test(name) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  ) {
    throw Error('Choose a valid folder name without path separators')
  }
  return name
}

/** Default folder name when user omits folderName: always a clean normalized English/ASCII slug. */
export function defaultStorageFolderName(value: string, fallback = 'group'): string {
  return normalizeFolderSlug(value, fallback, 64)
}
