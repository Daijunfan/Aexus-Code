// The app's own record of which sessions it created and their centralized workspaces.
// Kept separate from anything the engines persist, so sessions started in an editor
// never show up here. High-frequency UI layout & appearance preferences live in a
// dedicated `ui-preferences.json` file so dragging panels or switching themes never
// contends with employee state writes (`sessions.json`).

export type { Engine, StoredSession, Store } from '../shared/types'
export type { StoreListener } from './store-cache'

export { invalidateStoreTickCache, onStoreChange, enqueueStoreWrite } from './store-cache'
export { readStoreReadOnly, readStore, storePath, uiPreferencesPath } from './store-io'
export {
  STORE_NO_WRITE,
  writeStore,
  transactStore,
  updateStore,
  migrateEmployeePermissionDefaults,
} from './store-transactions'
export { patchSession, removeSession, employeeFields, updateEmployee } from './store-sessions'
export { getPreferences, setPreferences } from './store-preferences'
