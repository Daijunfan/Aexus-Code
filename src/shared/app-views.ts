/** Presentation modes share the same employees, histories, receipts and Core APIs. */
export const APP_VIEWS = [
  {id:'library', label:'Library', icon:'library', kind:'library'},
  {id:'messages', label:'Bots', icon:'robot', kind:'messages'},
  {id:'news', label:'Channels', icon:'radio-tower', kind:'news'}
] as const
export type AppViewId = typeof APP_VIEWS[number]['id']
export const appView = (id:unknown) => APP_VIEWS.find(view=>view.id===id)
/** Serialize presentation writes while allowing reads and draft-flush operations to continue. */
export const VIEW_MUTATIONS=new Set(['view.select','view.open','view.close','view.navigation','view.tools','view.details','view.shared'])
