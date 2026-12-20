import {memo,useEffect,useMemo,useState} from 'react'
import type {ConversationFolder} from '../../../shared/messenger'
import {translate as uiText,useI18n} from '../i18n'
import {Icon} from './Icon'
import {MessageMenu} from './MessageMenu'
import {useMessengerActions,useMessengerMeta} from './useMessenger'
import {orderedKeys} from '../../../shared/messenger-order'
import {builtinMessageCategoryPreset,isBuiltinMessageCategory} from '../../../shared/message-categories'
import {useSortableList} from '../chat/useSortableList'
import {useSelectionMotion} from '../chat/useSelectionMotion'
import {handleTelegramRippleClick,handleTelegramRipplePointerDown} from '../chat/telegramRipple'
import {isImeComposing} from '../utils/clientPlatform'
import '../styles/message-categories.css'

const compactBadge=(count:number)=>count>=1000?`${(count/1000).toFixed(count>=10000?0:1).replace(/\.0$/,'')}K`:String(count)
const EMPTY_CATEGORY_ORDER:string[]=[]

export const ConversationFolders=memo(function ConversationFolders({folders,selectedId,allSelected,allUnread=0,unreadCounts,orderScope='categories',idPrefix='message-folder',allLabel,groupLabel,onSelect,onAll,onCreate,onEdit}:{folders:ConversationFolder[];selectedId?:string;allSelected:boolean;allUnread?:number;unreadCounts?:Record<string,number>;orderScope?:'categories'|'news:categories';idPrefix?:string;allLabel?:string;groupLabel?:string;onSelect:(id:string)=>void;onAll:()=>void;onCreate:()=>void;onEdit:(folder:ConversationFolder)=>void}){
 const {language}=useI18n()
 const actions=useMessengerActions()!,meta=useMessengerMeta()!,[menu,setMenu]=useState<{id:string;x:number;y:number}|null>(null),[error,setError]=useState(''),[deleting,setDeleting]=useState(false)
 const rawSavedOrder=meta.state.orders?.[orderScope]??EMPTY_CATEGORY_ORDER
 const savedOrder=useMemo(()=>rawSavedOrder.map(id=>id==='type:private'?'type:local':id),[rawSavedOrder])
 const byId=useMemo(()=>new Map(folders.map(folder=>[folder.id,folder])),[folders])
 const orderedCategoryKeys=useMemo(()=>orderedKeys([...byId.keys()],savedOrder),[byId,savedOrder])
 const displayCategoryName=(folder:ConversationFolder)=>{const preset=builtinMessageCategoryPreset(folder.id);return preset&&folder.name===preset.name?uiText(folder.name):folder.name}
 const chipCategoryLabel=(folder:ConversationFolder)=>{
  const preset=builtinMessageCategoryPreset(folder.id)
  if(preset&&folder.name===preset.name&&'shortName' in preset){
   if(language==='zh-CN'){
    if(preset.id==='type:local')return '本地'
    if(preset.id==='type:outsource')return '云端'
    if(preset.id==='type:groups')return '群组'
    if(preset.id==='type:bot-channels')return '频道'
   }
   return preset.shortName
  }
  return displayCategoryName(folder)
 }
 const sorting=useSortableList({keys:orderedCategoryKeys,identity:orderScope,axis:'x',disabled:!meta.ready||!!menu||deleting,animate:meta.ready,label:id=>{const folder=byId.get(id);return folder?displayCategoryName(folder):id},save:order=>actions.reorder(orderScope,order,rawSavedOrder)}),tabs=sorting.root
 const motionIdentity=useMemo(()=>{
  if(!selectedId)return `:${language}:${sorting.keys.map(id=>id+'='+(byId.get(id)?.name??'')).join(',')}`
  const selectedIndex=sorting.keys.indexOf(selectedId)
  return `${selectedId}:${language}:${sorting.keys.map((id,idx)=>id+'='+(byId.get(id)?.name??'')+'#'+(idx<=selectedIndex?(unreadCounts?.[id]??0):0)).join(',')}`
 },[selectedId,language,sorting.keys,byId,unreadCounts])
 useSelectionMotion(tabs,'.message-category-chip[data-selected=true]',motionIdentity)
 useEffect(()=>{
  const el=tabs.current
  if(!el)return
  let raf=0
  const applyOverflow=()=>{
   raf=0
   const maxScroll=Math.max(0,el.scrollWidth-el.clientWidth)
   const left=el.scrollLeft>2?'true':'false'
   const right=maxScroll-el.scrollLeft>2?'true':'false'
   if(el.dataset.overflowLeft!==left)el.dataset.overflowLeft=left
   if(el.dataset.overflowRight!==right)el.dataset.overflowRight=right
  }
  const schedule=()=>{if(!raf)raf=requestAnimationFrame(applyOverflow)}
  applyOverflow()
  el.addEventListener('scroll',schedule,{passive:true})
  const ro=typeof ResizeObserver!=='undefined'?new ResizeObserver(schedule):null
  ro?.observe(el)
  return()=>{if(raf)cancelAnimationFrame(raf);el.removeEventListener('scroll',schedule);ro?.disconnect()}
 },[tabs,sorting.keys.length,language])
 useEffect(()=>{if(!selectedId||sorting.phase==='dragging')return;const frame=requestAnimationFrame(()=>document.getElementById(`${idPrefix}-${selectedId}`)?.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'}));return()=>cancelAnimationFrame(frame)},[selectedId,folders.length,idPrefix])
 const current=folders.find(folder=>folder.id===menu?.id)
 const open=(folder:ConversationFolder,button:HTMLElement)=>{const box=button.getBoundingClientRect();setError('');setMenu({id:folder.id,x:box.left,y:box.bottom+6})}
 const remove=async()=>{if(!current||deleting)return;setDeleting(true);setError('');try{await actions.deleteFolder(current.id,current.revision);setMenu(null);document.getElementById(`${idPrefix}-add`)?.focus()}catch(cause){setError((cause as Error).message)}finally{setDeleting(false)}}
 const move=(event:React.KeyboardEvent,index:number)=>{if(isImeComposing(event)||event.altKey||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const ids=sorting.keys,next=event.key==='Home'?0:event.key==='End'?ids.length-1:(index+(event.key==='ArrowRight'?1:-1)+ids.length)%ids.length;const button=tabs.current?.querySelectorAll<HTMLButtonElement>('.message-category-select')[next];button?.focus();button?.scrollIntoView({block:'nearest',inline:'nearest'})}
 const resolvedAllLabel=allLabel??uiText('All conversations')
 const resolvedGroupLabel=groupLabel??uiText('Conversation categories')
 return <div className="message-category-bar" onPointerDownCapture={event=>handleTelegramRipplePointerDown(event,'.message-category-all, .message-category-select')} onClickCapture={event=>handleTelegramRippleClick(event,'.message-category-all, .message-category-select')}>
 <button className="message-category-all" type="button" aria-label={resolvedAllLabel} title={resolvedAllLabel} aria-pressed={allSelected} onClick={onAll}><span>{uiText('All')}</span>{allUnread>0&&<i className="message-category-badge" aria-hidden="true">{compactBadge(allUnread)}</i>}</button>
 <div ref={tabs} {...sorting.bindings} className="message-category-tabs message-sortable" role="group" aria-label={resolvedGroupLabel} aria-busy={sorting.phase==='saving'} onWheel={event=>{const target=event.currentTarget;if(target.scrollWidth>target.clientWidth&&Math.abs(event.deltaY)>Math.abs(event.deltaX)){target.scrollLeft+=event.deltaY}}}>
  {sorting.keys.map((id,index)=>{const folder=byId.get(id)!,builtin=isBuiltinMessageCategory(id),title=displayCategoryName(folder),label=chipCategoryLabel(folder),count=unreadCounts?.[id]??0,isSelected=selectedId===id;return <div className="message-category-chip" data-sort-key={id} data-builtin={builtin||undefined} key={id} data-selected={isSelected} onContextMenu={event=>{event.preventDefault();open(folder,event.currentTarget)}}>
   <button type="button" className="message-category-select" data-sort-start id={`${idPrefix}-${id}`} aria-pressed={isSelected} aria-label={title} aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight" aria-description={uiText('Drag to reorder. On touch screens, hold before dragging.')} title={title} onClick={()=>onSelect(id)} onKeyDown={event=>{if(isImeComposing(event))return;if(event.key==='ArrowDown'&&!event.altKey){event.preventDefault();open(folder,event.currentTarget)}else move(event,index)}}><span>{label}</span>{count>0&&<i className="message-category-badge" aria-hidden="true">{compactBadge(count)}</i>}</button>
  </div>})}
 </div><span className="message-sort-status" role="status" aria-live="polite">{sorting.announcement}</span><button id={`${idPrefix}-add`} className="message-category-add" aria-label={uiText('Create category')} title={uiText('Create category')} onClick={onCreate}><Icon name="add"/></button>
 {menu&&current&&<MessageMenu anchor={menu} label={uiText('Category options')} onClose={()=>setMenu(null)}><span className="messenger-menu-label">{displayCategoryName(current)}</span><button role="menuitem" disabled={deleting} onClick={()=>{setMenu(null);onEdit(current)}}><Icon name="edit"/>{uiText('Edit category')}</button>{!isBuiltinMessageCategory(current.id)&&<><button role="menuitem" disabled={deleting} onClick={()=>void remove()}><Icon name="trash"/>{uiText('Delete category')}</button><small className="messenger-menu-note">{uiText('Conversations remain when a category is deleted.')}</small></>}{error&&<p className="message-folder-error" role="alert">{uiText(error)}</p>}</MessageMenu>}
 </div>
})
