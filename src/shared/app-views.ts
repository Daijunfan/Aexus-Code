/** Presentation modes share the same employees, histories, receipts and Core APIs. */
export const APP_VIEWS = [
  {id:'messages', label:'Bots', icon:'robot', kind:'messages'},
] as const
const LEGACY_APP_VIEWS = [
  {id:'chats', label:'Chats', icon:'comment-discussion', kind:'chats'},
  {id:'news', label:'Channels', icon:'radio-tower', kind:'news'},
] as const
export type AppViewId = typeof APP_VIEWS[number]['id'] | typeof LEGACY_APP_VIEWS[number]['id']
export const appView = (id:unknown) => id==='library'?{id:'library' as const,kind:'library' as const}:(APP_VIEWS.find(view=>view.id===id)??LEGACY_APP_VIEWS.find(view=>view.id===id))
/** Serialize presentation writes while allowing reads and draft-flush operations to continue. */
export const VIEW_MUTATIONS=new Set(['conversation.file-open','view.select','view.open','view.close','view.navigation','view.tools','view.details','view.shared'])
