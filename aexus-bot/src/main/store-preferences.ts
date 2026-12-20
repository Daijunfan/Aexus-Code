import { isAbsolute } from 'node:path'
import { validateMessageWallpaper } from '../shared/message-wallpaper'
import {
  DEFAULT_PREFERENCES,
  THEMES,
  LANGUAGES,
  SIDEBAR_MIN,
  SIDEBAR_MAX,
  mergePreferences,
  PRESENTATION_VIEWS,
  splitPreferencesPatch,
  type Preferences,
  type PreferencesPatch,
} from '../shared/preferences'
import { type Store } from '../shared/types'
import { APP_HOME } from '../shared/core-paths'
import { applicationRoot } from './resources'
import { inside } from './workspaces'
import { MAX_STORE_RETRY_ATTEMPTS, fastClonePlain, hasStoreListeners, notifyStoreListeners } from './store-cache'
import { canonicalPath, ensureCoreStoreCached, writeUiPreferencesPatch, readStoreReadOnly } from './store-io'
import { transactStore } from './store-transactions'

export function getPreferences(): Preferences {
  const prefs = readStoreReadOnly().preferences
  return prefs ? fastClonePlain(prefs) : mergePreferences()
}

export function setPreferences(patch: PreferencesPatch): Preferences {
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(DEFAULT_PREFERENCES, key)) throw Error('Unknown preference: ' + key)
  }
  if (patch.messageWallpaper !== undefined) validateMessageWallpaper(patch.messageWallpaper)
  if (patch.libraryItemOrder !== undefined) {
    const order = patch.libraryItemOrder
    if (!order || typeof order !== 'object' || Array.isArray(order))
      throw Error('libraryItemOrder must be an object')
    for (const [sec, items] of Object.entries(order)) {
      if (sec !== 'workspaces' && sec !== 'messages')
        throw Error('libraryItemOrder accepts workspaces and messages')
      if (!Array.isArray(items) || items.length > (sec === 'messages' ? 5000 : 2000))
        throw Error(`libraryItemOrder.${sec} must be a bounded string array`)
      const seen = new Set<string>()
      for (const item of items) {
        if (typeof item !== 'string' || !item.trim() || item.length > 200)
          throw Error(`libraryItemOrder.${sec} items must be non-empty IDs`)
        if (seen.has(item)) throw Error(`Duplicate ID in libraryItemOrder.${sec}: ${item}`)
        seen.add(item)
      }
    }
  }
  if (patch.libraryCategories !== undefined) {
    const cats = patch.libraryCategories
    if (!Array.isArray(cats) || cats.length > 60)
      throw Error('libraryCategories must be an array of at most 60 categories')
    const seenCat = new Set<string>()
    for (const cat of cats) {
      if (!cat || typeof cat !== 'object' || Array.isArray(cat))
        throw Error('Each library category must be an object')
      if (typeof cat.id !== 'string' || !cat.id.trim() || cat.id.length > 80)
        throw Error('Library category requires a valid id')
      if (typeof cat.name !== 'string' || !cat.name.trim() || cat.name.length > 80)
        throw Error('Library category requires a name')
      if (seenCat.has(cat.id)) throw Error(`Duplicate library category id: ${cat.id}`)
      seenCat.add(cat.id)
      if (!Array.isArray(cat.itemIds) || cat.itemIds.length > 1000)
        throw Error('Library category itemIds must be a bounded string array')
      const seenItem = new Set<string>()
      for (const itemId of cat.itemIds) {
        if (typeof itemId !== 'string' || !itemId.trim() || itemId.length > 200)
          throw Error('Library category itemIds must contain non-empty IDs')
        if (seenItem.has(itemId)) throw Error(`Duplicate item in library category ${cat.id}: ${itemId}`)
        seenItem.add(itemId)
      }
    }
  }
  const appearance = patch.viewAppearance
  if (appearance !== undefined) {
    if (
      !appearance ||
      typeof appearance !== 'object' ||
      Array.isArray(appearance) ||
      Object.keys(appearance).some((view) => !PRESENTATION_VIEWS.includes(view as any))
    )
      throw Error('Choose Library, Bots or Channels appearance')
    for (const change of Object.values(appearance)) {
      if (
        !change ||
        typeof change !== 'object' ||
        Array.isArray(change) ||
        Object.keys(change).some((key) => !['theme', 'themeColor'].includes(key))
      )
        throw Error('View appearance accepts theme and themeColor')
    }
  }
  const value = mergePreferences(getPreferences(), patch)
  if (!['default', 'acceptEdits', 'bypassPermissions'].includes(value.defaultPermissionMode))
    throw Error('Invalid default engine permission')
  if (typeof value.employeeWorkspacesRoot !== 'string')
    throw new Error('Unified workspaces root must be a path string')
  value.employeeWorkspacesRoot = value.employeeWorkspacesRoot.trim()
  if (value.employeeWorkspacesRoot) {
    if (!isAbsolute(value.employeeWorkspacesRoot))
      throw new Error('统一工作空间根目录必须是绝对路径')
    const candidate = canonicalPath(value.employeeWorkspacesRoot)
    const appHome = canonicalPath(APP_HOME)
    const sourceRoot = canonicalPath(applicationRoot())
    if (candidate === appHome || inside(appHome, candidate))
      throw new Error('统一工作空间根目录不能设在系统数据目录中')
    if (candidate === sourceRoot || inside(sourceRoot, candidate))
      throw new Error('统一工作空间根目录不能设在程序安装目录中')
  }
  if (!LANGUAGES.includes(value.language)) throw new Error('Interface language must be en or zh-CN')
  for (const chosen of [patch, ...Object.values(appearance ?? {}), ...Object.values(value.viewAppearance)]) {
    if (chosen.theme !== undefined && !THEMES.includes(chosen.theme)) throw Error('Unknown theme')
    if (
      chosen.themeColor !== undefined &&
      (typeof chosen.themeColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(chosen.themeColor))
    )
      throw Error('Theme color must be a six-digit hex color')
  }
  for (const key of ['inAppLinkColor', 'externalLinkColor'] as const) {
    if (typeof value[key] !== 'string' || !/^#[0-9a-f]{6}$/i.test(value[key]))
      throw Error(`${key} must be a six-digit hex color`)
  }
  if (!Number.isFinite(value.sidebarWidth) || value.sidebarWidth < SIDEBAR_MIN || value.sidebarWidth > SIDEBAR_MAX)
    throw new Error('Icon sidebar width must be between 56 and 96')
  if (!Number.isFinite(value.pageZoom) || value.pageZoom < 0.75 || value.pageZoom > 1.5)
    throw new Error('Page zoom must be between 0.75 and 1.5')
  if (!Number.isFinite(value.explorerWidth) || value.explorerWidth < 140 || value.explorerWidth > 520)
    throw new Error('Explorer width must be between 140 and 520')
  if (!Number.isFinite(value.assetDrawerWidth) || value.assetDrawerWidth < 260 || value.assetDrawerWidth > 600)
    throw new Error('Files drawer width must be between 260 and 600')
  if (!Number.isFinite(value.terminalHeight) || value.terminalHeight < 120 || value.terminalHeight > 600)
    throw new Error('Terminal height must be between 120 and 600')
  for (const key of ['explorerCollapsed', 'explorerTreeCollapsed', 'keepBackgroundTasksRunning'] as const) {
    if (typeof value[key] !== 'boolean') throw new Error(key + ' must be boolean')
  }
  for (const key of ['defaultCodexModel', 'defaultClaudeModel', 'defaultClineModel', 'defaultPiModel'] as const) {
    if (typeof value[key] !== 'string') throw new Error(key + ' must be a model ID')
    value[key] = value[key].trim()
  }

  const { ui: uiPatch, core: corePatch, hasUi, hasCore } = splitPreferencesPatch(patch)
  if (!hasUi && !hasCore) {
    return getPreferences()
  }

  // Persist high-frequency UI layout & appearance fields in ui-preferences.json,
  // completely decoupled from core employee records in sessions.json.
  let uiChanged = false
  if (hasUi) {
    const coreEntry = ensureCoreStoreCached(false)
    const uiResult = writeUiPreferencesPatch(uiPatch, coreEntry.parsed.preferences)
    uiChanged = uiResult.changed
  }

  if (hasCore) {
    const { store } = transactStore(
      (store) => {
        const merged = mergePreferences(store.preferences ?? mergePreferences(), corePatch)
        merged.employeeWorkspacesRoot = merged.employeeWorkspacesRoot.trim()
        for (const key of ['defaultCodexModel', 'defaultClaudeModel', 'defaultClineModel', 'defaultPiModel'] as const) {
          merged[key] = merged[key].trim()
        }
        store.preferences = merged
        return merged
      },
      MAX_STORE_RETRY_ATTEMPTS,
      { forcePreferenceChange: uiChanged },
    )
    return store.preferences ?? getPreferences()
  }

  // UI-only preference update: never touched sessions.json or bumped its revision.
  // Broadcast a lightweight non-authority preference change so desktop zoom and UI clients stay live-synced.
  const latestReadOnly = readStoreReadOnly()
  const rev = latestReadOnly.revision ?? 0
  if (hasStoreListeners()) {
    notifyStoreListeners(latestReadOnly as Store, {
      baseRevision: rev,
      revision: rev,
      fields: ['preferences'],
      employeeIds: [],
      authority: false,
      members: false,
      inbox: false,
    })
  }
  return latestReadOnly.preferences ? fastClonePlain(latestReadOnly.preferences) : mergePreferences()
}
