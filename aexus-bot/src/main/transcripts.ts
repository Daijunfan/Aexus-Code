import {createHistoryWriter} from './history-writer'
import {removeIndexedConversation} from './message-index-client'
import {fileVersion,ReadCache} from './read-cache'
import type {MessageAttachment} from '../shared/message-attachments'
import type {MessageQuote} from '../shared/message-quotes'
import type {PrincipalRef} from '../shared/management'
// A headless mirror of each session's conversation, built with the same
// reducers the GUI uses. This is what lets the CLI read a transcript for a
// session no window has open — and it is the reason the reducers live in
// shared/ rather than in the component.

import {messagePreview,messageReply,type MessagePreview} from '../shared/messages'
import type {StoredSession} from '../shared/types'
import {
  atomicWriteSerializedJson,
  clearBackgroundSync,
  invalidateCachedJsonFile,
  readJson,
  readJsonImmutable,
} from './atomic-file'
import { apply, applyCodex, applyAgent, renderTranscript,uid } from '../shared/transcript'
import type { Block, Item, Session, MessageReply } from '../shared/types'
import fs, { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { APP_HOME } from '../shared/protocol'

export const transcriptDirectory = join(APP_HOME, 'transcripts')
const directory = transcriptDirectory
const cards = new Map<string, string>()

export type TranscriptPersistMode = 'sync' | 'coalesced'

const itemJsonCache = new WeakMap<object, string>()
const blockJsonCache = new WeakMap<object, string>()

function serializeBlock(block: Block): string {
  let cached = blockJsonCache.get(block)
  if (cached !== undefined) return cached
  cached = JSON.stringify(block)
  blockJsonCache.set(block, cached)
  return cached
}

function serializeItem(item: Item): string {
  let cached = itemJsonCache.get(item)
  if (cached !== undefined) return cached
  if (item.role === 'assistant' && Array.isArray(item.blocks) && item.blocks.length > 0) {
    const blocksJson = '[' + item.blocks.map(serializeBlock).join(',') + ']'
    const { blocks: _ignored, ...rest } = item
    const envelope = JSON.stringify(rest)
    cached = envelope === '{}' ? `{"blocks":${blocksJson}}` : `${envelope.slice(0, -1)},"blocks":${blocksJson}}`
  } else {
    cached = JSON.stringify(item)
  }
  itemJsonCache.set(item, cached)
  return cached
}

export function serializeTranscriptItems(items: readonly Item[]): string {
  if (!items.length) return '[]\n'
  const parts = new Array<string>(items.length)
  for (let i = 0; i < items.length; i++) {
    parts[i] = serializeItem(items[i])
  }
  return '[' + parts.join(',') + ']\n'
}

type CardTranscriptRecord = {
  items: Item[]
  dirty: boolean
  diskVer: string
  memRevision: number
  generation: number
}

const cardRecords = new Map<string, CardTranscriptRecord>()
const cardGenerations = new Map<string, number>()
const lastDeletedCardGen = new Map<string, number>()
const transcriptWriter = createHistoryWriter({
  writeSync: (id, record) => writeCardTranscriptSync(id, record.items),
  records: cardRecords, file: transcriptFilePath, serialize: record => serializeTranscriptItems(record.items),
  generation: currentGeneration, deleted: isCardDeleted, deletedSince: wasCardDeletedSince,
})
const { timers: pendingSaveTimers, inFlight: inFlightWrites, cancel: cancelPendingSaveTimer, schedule: scheduleCardSaveByCardId } = transcriptWriter
let dirEnsuredFor: string | null = null
let nextCardMemRevision = 0

function ensureTranscriptDirectory(): void {
  if (dirEnsuredFor === directory && fs.existsSync(directory)) return
  mkdirSync(directory, { recursive: true })
  dirEnsuredFor = directory
}

export function transcriptFilePath(cardId: string): string {
  return join(directory, `${cardId}.json`)
}

function bumpGeneration(cardId: string): number {
  const next = (cardGenerations.get(cardId) ?? 0) + 1
  cardGenerations.set(cardId, next)
  return next
}

function currentGeneration(cardId: string): number {
  return cardGenerations.get(cardId) ?? 0
}

function isCardDeleted(cardId: string): boolean {
  const delGen = lastDeletedCardGen.get(cardId)
  return delGen !== undefined && delGen === currentGeneration(cardId)
}

function wasCardDeletedSince(cardId: string, gen: number): boolean {
  return (lastDeletedCardGen.get(cardId) ?? 0) > gen
}

function pruneCleanCardRecords(): void {
  if (cardRecords.size <= 48) return
  const liveCardIds = new Set(cards.values())
  for (const [cardId, rec] of cardRecords) {
    if (cardRecords.size <= 36) break
    if (rec.dirty || liveCardIds.has(cardId) || pendingSaveTimers.has(cardId) || inFlightWrites.has(cardId)) continue
    cardRecords.delete(cardId)
  }
}

function setAuthoritativeCardItems(cardId: string, items: Item[], markDirty: boolean, diskVer?: string, explicitGen?: number): void {
  const prev = cardRecords.get(cardId)
  const gen = explicitGen ?? (markDirty ? bumpGeneration(cardId) : currentGeneration(cardId))
  const rec: CardTranscriptRecord = {
    items,
    dirty: markDirty ? true : (prev?.dirty ?? false),
    diskVer: diskVer ?? prev?.diskVer ?? 'missing',
    memRevision: ++nextCardMemRevision,
    generation: gen,
  }
  cardRecords.delete(cardId)
  cardRecords.set(cardId, rec)
  pruneCleanCardRecords()
}

function syncCardItemsFromSession(sessionId: string, items: Item[]): void {
  const cardId = cards.get(sessionId)
  if (!cardId) return
  const prev = cardRecords.get(cardId)
  if (prev && prev.items === items) return
  setAuthoritativeCardItems(cardId, items, false, undefined, prev?.generation ?? currentGeneration(cardId))
}

function writeCardTranscriptSync(cardId: string, items: readonly Item[]): void {
  cancelPendingSaveTimer(cardId)
  const gen = bumpGeneration(cardId)
  lastDeletedCardGen.delete(cardId)
  ensureTranscriptDirectory()
  const file = transcriptFilePath(cardId)
  const contents = serializeTranscriptItems(items)
  const newVer = atomicWriteSerializedJson(file, contents, true, 'background')
  cardRecords.delete(cardId)
  cardRecords.set(cardId, {
    items: items as Item[],
    dirty: false,
    diskVer: newVer,
    memRevision: ++nextCardMemRevision,
    generation: gen,
  })
  pruneCleanCardRecords()
}

const TRANSCRIPT_COALESCE_MS = 16

function resolveCardIdForPersist(id: string): string | undefined {
  const mapped = cards.get(id)
  if (mapped) return mapped
  for (const [, owner] of cards) {
    if (owner === id) return id
  }
  if (cardRecords.has(id) || conversations.has(id)) return id
  return undefined
}

function isTinyInitialUserSeed(items: readonly Item[]): boolean {
  if (items.length === 0 || items.length > 4) return false
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.role !== 'user') return false
    if ((it.text?.length ?? 0) >= 512 || it.images?.length || it.files?.length) return false
  }
  return true
}

/** Coalesce high-frequency turn/streaming transcript persistence without blocking the main thread. */
export function scheduleTranscriptSave(id: string, delayMs = TRANSCRIPT_COALESCE_MS): void {
  const cardId = resolveCardIdForPersist(id)
  if (!cardId) return
  const items = transcriptItemsReadOnly(id) as Item[]
  setAuthoritativeCardItems(cardId, items, true)
  scheduleCardSaveByCardId(cardId, delayMs)
}

export function flushTranscriptIfNotInFlight(id: string): void {
  transcriptWriter.flushIfIdle(resolveCardIdForPersist(id) ?? id)
}

export function flushPendingTranscriptSavesSync(id?: string): void {
  transcriptWriter.flushSync(id ? resolveCardIdForPersist(id) ?? id : undefined)
}

export const flushAllPendingTranscripts = transcriptWriter.flush
export const flushTranscripts = flushAllPendingTranscripts
export const flushPendingTranscripts = flushAllPendingTranscripts


function readCardTranscriptAuthoritative(cardId: string, readonlyView: boolean): Item[] {
  const file = transcriptFilePath(cardId)
  let curVer: string | undefined
  const getVer = () => (curVer ??= fileVersion(file))
  if (isCardDeleted(cardId)) {
    if (inFlightWrites.has(cardId)) return []
    if (getVer() === 'missing') return []
    reviveTranscriptCache(cardId)
  }
  const cached = cardRecords.get(cardId)
  if (cached) {
    if (cached.dirty) return readonlyView ? cached.items : structuredClone(cached.items)
    if (getVer() === cached.diskVer) {
      return readonlyView ? cached.items : structuredClone(cached.items)
    }
    cardRecords.delete(cardId)
  }
  const ver = getVer()
  if (readonlyView) {
    const immutable = readJsonImmutable<Item[]>(file, () => [], Array.isArray)
    if (ver !== 'missing') {
      for (let i = 0; i < immutable.length; i++) serializeItem(immutable[i])
      cardRecords.set(cardId, {
        items: immutable as Item[],
        dirty: false,
        diskVer: ver,
        memRevision: ++nextCardMemRevision,
        generation: currentGeneration(cardId),
      })
      pruneCleanCardRecords()
    }
    return immutable as Item[]
  }
  const loaded = readJson<Item[]>(file, () => [], Array.isArray)
  if (ver !== 'missing') {
    for (let i = 0; i < loaded.length; i++) serializeItem(loaded[i])
  }
  return loaded
}

export function restoreTranscript(id: string, cardId: string, engine: import('../shared/types').Engine): void {
  const s = { ...empty(id), engine }
  const file = transcriptFilePath(cardId)
  let curVer: string | undefined
  const getVer = () => (curVer ??= fileVersion(file))
  if (isCardDeleted(cardId)) {
    if (inFlightWrites.has(cardId) || getVer() === 'missing') {
      bumpGeneration(cardId)
      s.items = []
      conversations.set(id, s)
      cards.set(id, cardId)
      return
    }
    reviveTranscriptCache(cardId)
  }
  const rec = cardRecords.get(cardId)
  if (rec && (rec.dirty || getVer() === rec.diskVer)) {
    s.items = [...rec.items]
  } else {
    const loaded = readJson<Item[]>(file, () => [], Array.isArray)
    const ver = getVer()
    for (let i = 0; i < loaded.length; i++) serializeItem(loaded[i])
    if (ver !== 'missing') {
      cardRecords.set(cardId, {
        items: loaded,
        dirty: false,
        diskVer: ver,
        memRevision: ++nextCardMemRevision,
        generation: currentGeneration(cardId),
      })
      pruneCleanCardRecords()
    }
    s.items = loaded
  }
  conversations.set(id, s)
  cards.set(id, cardId)
}

export function saveTranscript(id: string, mode?: TranscriptPersistMode): void {
  const cardId = resolveCardIdForPersist(id)
  if (!cardId) return
  if (mode === 'sync') {
    writeCardTranscriptSync(cardId, transcriptItemsReadOnly(id))
    return
  }
  const items = transcriptItemsReadOnly(id) as Item[]
  // Brand-new tiny <=4 user-only seed without an existing file creates initial <2KB file once;
  // all assistant/streaming/large/existing saves run 100% O(1) non-blocking coalesced async.
  if (
    mode === undefined &&
    (cardRecords.get(cardId)?.diskVer ?? 'missing') === 'missing' &&
    !inFlightWrites.has(cardId) &&
    !isCardDeleted(cardId) &&
    isTinyInitialUserSeed(items) &&
    fileVersion(transcriptFilePath(cardId)) === 'missing'
  ) {
    writeCardTranscriptSync(cardId, items)
    return
  }
  setAuthoritativeCardItems(cardId, items, true)
  scheduleCardSaveByCardId(cardId, TRANSCRIPT_COALESCE_MS)
}

export function copyTranscript(source:string,target:string):{count:number;lastItemId?:string}{
  ensureTranscriptDirectory()
  const copied = transcriptItemsReadOnly(source).map(item=>item.role==='assistant'?{...item,blocks:item.blocks.map(block=>block.kind==='tool'?{...block,running:false}:block.kind==='thinking'?{...block,done:true}:block)}:item)
  writeCardTranscriptSync(target, copied)
  return {count:copied.length,lastItemId:copied[copied.length-1]?.id}
}

/** Import a read-only native history once; ordinary turns continue through the same reducer. */
export function seedTranscript(cardId:string,items:Item[]){
  if(transcriptItemsReadOnly(cardId).length)throw new Error('员工已有会话历史，不能覆盖为另一条原生会话')
  writeCardTranscriptSync(cardId, items)
}

/** Append an audit/migration notice item to an employee's Core transcript without overwriting history. */
export function appendTranscriptNotice(cardId:string,item:Item):void{
  ensureTranscriptDirectory()
  writeCardTranscriptSync(cardId, [...transcriptItemsReadOnly(cardId), item])
}

export function conversation(id: string): Session { return conv(id) }

export function recordError(id: string, message: string): void {
  const s = conv(id)
  conversations.set(id, { ...s, busy: false, error: message, open: false })
}

const empty = (id: string): Session =>
  ({
    id,
    engine: 'claude',
    title: '',
    group: '',
    createdAt: Date.now(),
    items: [],
    commands: [],
    models: [],
    permissionMode: 'bypassPermissions',
    thinking: false,
    thinkingSupported: true,
    busy: false
  }) as Session

const conversations = new Map<string, Session>()
/** Preserve the exact application input without replacing the original user text. */
export function recordNativeInput(
  id:string,
  context:import('../shared/message-source').NativeInputContext,
  body?:{text:string;images?:string[];files?:MessageAttachment[];author?:PrincipalRef;reply?:MessageReply;taskId?:string;sourceView?:import('../shared/message-source').MessageSourceView},
  persist:TranscriptPersistMode='coalesced',
){
  const s=conv(id),index=s.items.map(item=>item.role).lastIndexOf('user'),last=s.items[index]
  if(last?.role==='user'&&!last.context&&(!body?.taskId||last.outbound?.taskId===body.taskId)){
    const items=[...s.items];items[index]={...last,context};conversations.set(id,{...s,items})
    syncCardItemsFromSession(id,items)
  }else{
    const input=recordUser(id,body?.text??(context.phase==='read'?'Read shared context':context.prompt),body?.images,body?.reply,body?.author,body?.files,body?.taskId,body?.sourceView)
    const next=conv(id)
    const items=next.items.map(item=>item.id===input.id?{...input,context}:item)
    conversations.set(id,{...next,items})
    syncCardItemsFromSession(id,items)
  }
  saveTranscript(id,persist)
}

function conv(sessionId: string): Session {
  let s = conversations.get(sessionId)
  if (!s) {
    s = empty(sessionId)
    conversations.set(sessionId, s)
  }
  return s
}

export function setEngine(sessionId: string, engine: import('../shared/types').Engine): void {
  conv(sessionId).engine = engine
}

/** Fold a Claude SDK message into the mirror. */
export function recordClaude(sessionId: string, message: unknown): void {
  recordUpdate(sessionId,apply(conv(sessionId), message))
}

/** Fold a Codex event into the mirror. */
export function recordCodex(sessionId: string, event: unknown): void {
  recordUpdate(sessionId,applyCodex(conv(sessionId), event))
}

export function recordAgent(sessionId:string,event:unknown){recordUpdate(sessionId,applyAgent(conv(sessionId),event))}

// Stamp only newly appended items. Streaming updates and restored histories retain metadata.
function recordUpdate(id:string,next:Session){
  const previous=conv(id)
  if(next.items.length>previous.items.length){const at=Date.now();next={...next,items:next.items.map((item,index)=>index>=previous.items.length?{...item,createdAt:at}:item)}}
  conversations.set(id,next)
  if(next.items!==previous.items)syncCardItemsFromSession(id,next.items)
}

export function resolveMessageReply(id:string,target:unknown,quote?:MessageQuote):MessageReply|undefined{
  if(target===undefined){if(quote!==undefined)throw Error('A selected quote requires a reply message');return}
  if(typeof target!=='string'||!target)throw Error('Provide a reply message ID')
  const item=transcriptItemsReadOnly(id).find(item=>item.id===target),reply=item&&messageReply(item,quote)
  if(!reply)throw Error('Reply target must be a public message in this conversation')
  return reply
}

/** Note the user's own turn, which the engines echo but the mirror needs at once. */
export function recordUser(sessionId: string, text: string,images?:string[],reply?:MessageReply,author?:PrincipalRef,files?:MessageAttachment[],taskId?:string,sourceView?:import('../shared/message-source').MessageSourceView,capabilityGrants?:Array<'build-api'>) {
  const s = conv(sessionId)
  const item:Extract<Item,{role:'user'}>={role:'user',id:'u'+uid(),createdAt:Date.now(),text,images,...(capabilityGrants?{capabilityGrants}:{}),...(sourceView?{sourceView}:{}),...(taskId?{outbound:{taskId}}:{}),...(files?.length?{files}:{}),...(author?{author}:{}),...(reply?{reply}:{})}
  const items=[...s.items,item]
  conversations.set(sessionId, {
    ...s,
    busy: true,
    error: undefined,
    open: false,
    items
  })
  syncCardItemsFromSession(sessionId,items)
  return item
}

/** Persist only first observed native milestones for the exact outbound task. */
export function recordOutboundReceipt(sessionId:string,taskId:string,stage:'delivered'|'read',persist:TranscriptPersistMode='coalesced'){
  const s=conv(sessionId),index=s.items.findIndex(item=>item.role==='user'&&item.outbound?.taskId===taskId)
  if(index<0)return false
  const item=s.items[index] as Extract<Item,{role:'user'}>,receipt=item.outbound!
  if(stage==='read'?receipt.readAt!==undefined:receipt.deliveredAt!==undefined)return false
  const at=Date.now(),items=[...s.items]
  items[index]={...item,outbound:{...receipt,deliveredAt:receipt.deliveredAt??at,...(stage==='read'?{readAt:at}:{})}}
  conversations.set(sessionId,{...s,items})
  syncCardItemsFromSession(sessionId,items)
  saveTranscript(sessionId,persist)
  return true
}

export function markTurnStart(sessionId: string): void {
  const s = conv(sessionId)
  conversations.set(sessionId, { ...s, busy: true })
}

export function markTurnEnd(sessionId: string): void {
  const s = conv(sessionId)
  conversations.set(sessionId, { ...s, busy: false, open: false })
}

const activeTranscript=(id:string)=>{
  const direct=conversations.get(id)
  if(direct)return direct
  for(const [sessId,owner] of cards){
    if(owner===id)return conversations.get(sessId)
  }
  return undefined
}
const itemVersions=new WeakMap<readonly Item[],number>()
let nextItemVersion=0
function versionForItems(items:readonly Item[]):number{
  let version=itemVersions.get(items)
  if(version===undefined){version=++nextItemVersion;itemVersions.set(items,version)}
  return version
}

/** Weak revision tokens do not retain old reducer arrays in the query cache. */
export function transcriptVersion(id:string):string|number {
  const active=activeTranscript(id)
  if(active)return versionForItems(active.items)
  if(!/^[a-z0-9_-]+$/i.test(id))throw new Error('无效的会话 ID')
  if(isCardDeleted(id)){
    if(inFlightWrites.has(id))return 'deleted'
    if(fileVersion(transcriptFilePath(id))==='missing')return 'missing'
    reviveTranscriptCache(id)
  }
  const rec=cardRecords.get(id)
  if(rec){
    if(rec.dirty)return `mem:${rec.memRevision}:${versionForItems(rec.items)}`
    const curVer=fileVersion(transcriptFilePath(id))
    if(curVer===rec.diskVer)return `mem:${rec.memRevision}:${versionForItems(rec.items)}`
  }
  return fileVersion(transcriptFilePath(id))
}

/** Zero-copy shared read-only transcript view for hot IPC/RPC read paths. */
export function transcriptItemsReadOnly(sessionId: string): readonly Item[] {
  const active=activeTranscript(sessionId)
  if(active)return active.items
  if(!/^[a-z0-9_-]+$/i.test(sessionId))throw new Error('无效的会话 ID')
  return readCardTranscriptAuthoritative(sessionId, true)
}

export function transcriptItems(sessionId: string): Item[] {
  const active=activeTranscript(sessionId)
  if(active)return active.items
  if(!/^[a-z0-9_-]+$/i.test(sessionId))throw new Error('无效的会话 ID')
  return readCardTranscriptAuthoritative(sessionId, false)
}

export function transcriptText(sessionId: string): string {
  return renderTranscript(transcriptItemsReadOnly(sessionId) as Item[])
}

export function isBusy(sessionId: string): boolean {
  return conversations.get(sessionId)?.busy ?? false
}

export function forget(sessionId: string): void {
  saveTranscript(sessionId, 'coalesced')
  conversations.delete(sessionId)
  cards.delete(sessionId)
}

// Inbox and full-message projections use the same revision and eviction policy.
const previewCache=new ReadCache<MessagePreview>(256,256*1024)

export function cancelTranscriptPersist(id: string): number {
  const cardId = cards.get(id) ?? id
  cancelPendingSaveTimer(cardId)
  clearBackgroundSync(transcriptFilePath(cardId))
  cardRecords.delete(cardId)
  previewCache.delete(cardId)
  return bumpGeneration(cardId)
}

export function deleteTranscriptFileSafe(id: string): void {
  const cardId = cards.get(id) ?? id
  void removeIndexedConversation('employee:' + cardId)
  const gen = bumpGeneration(cardId)
  lastDeletedCardGen.set(cardId, gen)
  cardRecords.delete(cardId)
  previewCache.delete(cardId)
  const directConv = conversations.get(cardId)
  if (directConv && directConv.items.length > 0) {
    conversations.set(cardId, { ...directConv, items: [] })
  }
  for (const [sessId, owner] of cards.entries()) {
    if (owner === cardId) {
      const sessConv = conversations.get(sessId)
      if (sessConv && sessConv.items.length > 0) {
        conversations.set(sessId, { ...sessConv, items: [] })
      }
    }
  }
  transcriptWriter.remove(cardId)
}

export function reviveTranscriptCache(id: string): number {
  const cardId = cards.get(id) ?? id
  cancelPendingSaveTimer(cardId)
  const file = transcriptFilePath(cardId)
  invalidateCachedJsonFile(file)
  cardRecords.delete(cardId)
  previewCache.delete(cardId)
  lastDeletedCardGen.delete(cardId)
  const gen = bumpGeneration(cardId)
  void removeIndexedConversation('employee:' + cardId)
  return gen
}

export function restoreTranscriptFromDisk(id: string): readonly Item[] {
  const cardId = cards.get(id) ?? id
  const gen = reviveTranscriptCache(cardId)
  const file = transcriptFilePath(cardId)
  const curVer = fileVersion(file)
  const immutable = readJsonImmutable<Item[]>(file, () => [], Array.isArray)
  for (let i = 0; i < immutable.length; i++) serializeItem(immutable[i])
  if (curVer !== 'missing') {
    cardRecords.set(cardId, {
      items: immutable as Item[],
      dirty: false,
      diskVer: curVer,
      memRevision: ++nextCardMemRevision,
      generation: gen,
    })
    pruneCleanCardRecords()
  }
  const directConv = conversations.get(cardId)
  if (directConv) {
    conversations.set(cardId, { ...directConv, items: structuredClone(immutable) as Item[] })
  }
  for (const [sessId, owner] of cards.entries()) {
    if (owner === cardId) {
      const sessConv = conversations.get(sessId)
      if (sessConv) {
        conversations.set(sessId, { ...sessConv, items: structuredClone(immutable) as Item[] })
      }
    }
  }
  return immutable
}

export function deleteTranscript(cardId:string):void {
  deleteTranscriptFileSafe(cardId)
  for(const [id,owner] of [...cards.entries()])if(owner===cardId){conversations.delete(id);cards.delete(id)}
  conversations.delete(cardId)
}

export function transcriptPreview(card:StoredSession):MessagePreview{
  const version=JSON.stringify([transcriptVersion(card.id),card.lastReply?.id,card.lastReply?.createdAt,card.lastReply?.itemId])
  const preview=previewCache.get(card.id,version,()=>messagePreview(transcriptItemsReadOnly(card.id) as Item[],card.lastReply),value=>Buffer.byteLength(JSON.stringify(value)))
  return {...preview,...(preview.author?{author:{...preview.author}}:{})}
}
