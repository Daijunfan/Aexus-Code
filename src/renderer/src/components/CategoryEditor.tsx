import {useEffect,useRef,useState,type ReactNode} from 'react'
import type {CategoryScope,ConversationFolder,MessengerState} from '../../../shared/messenger'
import {builtinMessageCategoryPreset,matchesCategory,inCategory,type CategoryInclude,type CategoryEntry} from '../../../shared/message-categories'
import {api} from '../api'
import {translate as uiText,useI18n} from '../i18n'
import {Icon} from './Icon'
import {MessageWorkspace,MessageWorkspaceNav} from './MessageWorkspace'
import {useMessenger} from './useMessenger'
import '../styles/group-chat.css'
export type FolderConversation={key:string;title:string;description:string;avatar?:ReactNode;archived?:boolean;kind?:CategoryEntry['kind'];chatKind?:CategoryEntry['chatKind'];platform?:string;enabled?:boolean;botKind?:CategoryEntry['botKind']}

export function ConversationFolderEditor({folder,initialConversationKey,conversations,excludeOutsource=false,categoryScope,onClose,onSaved}:{folder?:ConversationFolder;initialConversationKey?:string;conversations:FolderConversation[];excludeOutsource?:boolean;categoryScope?:CategoryScope;onClose:()=>void;onSaved:(id:string)=>void}){
 const {language}=useI18n()
 const isZh=language==='zh-CN'
 const isChannelsScope=categoryScope==='channels'
 const resolvedScope:CategoryScope|undefined=folder?.scope??categoryScope??(excludeOutsource?'bots':undefined)
 const messenger=useMessenger()!,alive=useRef(true),busy=useRef(false),named=useRef(!!folder)
 const builtinPreset=folder?builtinMessageCategoryPreset(folder.id):undefined
 const localizedDefaultName=builtinPreset&&folder?.name===builtinPreset.name?uiText(folder.name):folder?.name??''
 const initial=folder?.include,initialSelected=folder?.conversations??(initialConversationKey?[initialConversationKey]:[])
 const [id]=useState(()=>folder?.id??'mf_'+crypto.randomUUID()),[revision,setRevision]=useState(folder?.revision??0),[name,setName]=useState(localizedDefaultName),[nameEdited,setNameEdited]=useState(false),[selected,setSelected]=useState<string[]>(initialSelected),[excluded,setExcluded]=useState(folder?.excluded??[]),[include,setInclude]=useState<CategoryInclude|undefined>(initial)
 const [mode,setMode]=useState(initial&&!['telegram','x','youtube','zhihu','linkedin','reddit'].includes(initial)?initial:initial?'platform':'custom'),[platform,setPlatform]=useState<CategoryInclude>(initial&&['telegram','x','youtube','zhihu','linkedin','reddit'].includes(initial)?initial:'telegram'),[query,setQuery]=useState(''),[saving,setSaving]=useState(false),[error,setError]=useState('')
 useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
 const entry=(item:FolderConversation):CategoryEntry=>({key:item.key,kind:item.kind??item.key.split(':')[0] as CategoryEntry['kind'],chatKind:item.chatKind,platform:item.platform,enabled:item.enabled,botKind:item.botKind})
 const known=new Set(conversations.map(item=>item.key)),choices:FolderConversation[]=[...conversations,...selected.filter(key=>!known.has(key)).map(key=>({key,title:uiText('Unavailable conversation'),description:key,enabled:false}))]
 const selection={conversations:selected,include,excluded},checked=(item:FolderConversation)=>inCategory(selection,entry(item)),chosen=choices.filter(checked)
 const scope=choices.filter(item=>mode==='platform'?matchesCategory(platform,entry(item)):mode==='outsource'?matchesCategory('outsource',entry(item)):mode==='local'?matchesCategory('local',entry(item)):true),shown=scope.filter(item=>(item.title+' '+item.description).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
 const titleFor=(value:string)=>value==='local'?uiText('Local Bots'):value==='outsource'?uiText('Cloud Bots'):value==='bot-channels'?uiText('Employees'):value==='channels'?uiText('Social Media'):value==='private'?uiText('Private chats'):value==='groups'?uiText('Groups'):value==='telegram'?'Telegram':value==='youtube'?'YouTube':value==='x'?'X':value==='zhihu'?'知乎':value==='linkedin'?'LinkedIn':value==='reddit'?'Reddit':''
 const change=(next:string,nextPlatform=platform)=>{setMode(next);setQuery('');setSelected([]);setExcluded([]);setInclude(next==='custom'?undefined:next==='platform'?nextPlatform:next as CategoryInclude);if(!named.current)setName(titleFor(next==='platform'?nextPlatform:next))}
 const toggle=(item:FolderConversation)=>{const key=item.key;if(matchesCategory(include,entry(item))){setExcluded(previous=>checked(item)?[...new Set([...previous,key])]:previous.filter(value=>value!==key));setSelected(previous=>previous.filter(value=>value!==key))}else setSelected(previous=>previous.includes(key)?previous.filter(value=>value!==key):[...previous,key])}
 const selectAll=()=>{if((mode==='platform'||mode==='outsource'||mode==='local')&&!query){setInclude(mode==='platform'?platform:mode==='local'?'local':'outsource');setExcluded([]);setSelected([])}else{const extras=shown.filter(item=>!matchesCategory(include,entry(item))).map(item=>item.key);setSelected(previous=>[...new Set([...previous,...extras])]);setExcluded(previous=>previous.filter(key=>!shown.some(item=>item.key===key)))}}
 const clear=()=>{setInclude(undefined);setExcluded([]);setSelected([])}
 const save=async()=>{if(busy.current||!name.trim())return;busy.current=true;setSaving(true);setError('');try{const persistedName=builtinPreset&&!nameEdited&&folder?.name===builtinPreset.name?builtinPreset.name:name.trim();await messenger.saveFolder({id,name:persistedName,conversations:selected,include:include??null,excluded,...(resolvedScope?{scope:resolvedScope}:{}),expectedRevision:revision});if(alive.current)onSaved(id)}catch(cause){if(alive.current)setError((cause as Error).message)}finally{busy.current=false;if(alive.current)setSaving(false)}}
 const reload=async()=>{if(busy.current)return;busy.current=true;setSaving(true);try{const state=await api.call<MessengerState>('messenger.state'),current=state.categories?.find(value=>value.id===id)??state.folders?.find(value=>value.id===id);if(!current)throw Error('Unknown conversation folder');if(alive.current){const preset=builtinMessageCategoryPreset(current.id);setName(preset&&current.name===preset.name?uiText(current.name):current.name);setNameEdited(false);setSelected(current.conversations);setExcluded(current.excluded??[]);setInclude(current.include);setMode(current.include&&!['telegram','x','youtube','zhihu','linkedin','reddit'].includes(current.include)?current.include:current.include?'platform':'custom');if(current.include&&['telegram','x','youtube','zhihu','linkedin','reddit'].includes(current.include))setPlatform(current.include);setRevision(current.revision);setError('')}}catch(cause){if(alive.current)setError((cause as Error).message)}finally{busy.current=false;if(alive.current)setSaving(false)}}
 const [discard,setDiscard]=useState(false),baseline=useRef(JSON.stringify([localizedDefaultName,initialSelected,folder?.include,folder?.excluded??[]]))
 const dirty=JSON.stringify([name,selected,include,excluded])!==baseline.current,close=()=>{if(!busy.current){if(discard)setDiscard(false);else if(dirty)setDiscard(true);else onClose()}}
 const presets=isChannelsScope
  ?[['custom','Custom selection','checklist'],['channels','Social Media','globe'],['bot-channels','Employees','megaphone'],['platform','Social platform','radio-tower']]
  :excludeOutsource
   ?[['custom','Custom selection','checklist'],['local','Local Bots','robot'],['groups','All groups','organization']]
   :[['custom','Custom selection','checklist'],['local','Local Bots','robot'],['outsource','Cloud Bots','hubot'],['groups','All groups','organization']]
 return <MessageWorkspace size="sm" navLayout="tabs" className="conversation-folder-editor" title={uiText(folder?'Edit category':'Create category')} icon="tag" closeLabel={uiText('Close category editor')} onClose={close} busy={saving} dirty={dirty} scroll={false} initialFocus="[name=conversation-folder-name]" navigation={<MessageWorkspaceNav className="category-presets" label={uiText('Category type')} value={mode} disabled={saving||discard} items={presets.map(([id,label,icon])=>({id,label:uiText(label),icon}))} onChange={change}/>} footer={<><button disabled={saving} onClick={onClose}>{uiText('Cancel')}</button><button className="primary" disabled={saving||discard||!name.trim()} onClick={()=>void save()}>{uiText(saving?'Saving…':folder?'Save category':'Create category')}</button></>}>
  {discard&&<div className="message-workspace-discard" role="alert"><p>{uiText('Discard unsaved changes?')}</p><button onClick={()=>setDiscard(false)}>{uiText('Keep editing')}</button><button onClick={onClose}>{uiText('Discard changes')}</button></div>}
  {mode==='platform'&&<div className="category-platform"><span>{uiText('Platform')}</span><div className="category-platform-choices" role="group" aria-label={uiText('Social platform')}>{[['telegram','Telegram'],['x','X'],['youtube','YouTube'],['zhihu','知乎'],['linkedin','LinkedIn'],['reddit','Reddit']].map(([value,label])=><button type="button" key={value} disabled={saving} aria-pressed={platform===value} onClick={()=>{setPlatform(value as CategoryInclude);change('platform',value as CategoryInclude)}}>{label}</button>)}</div></div>}
  <label className="message-category-name">{uiText('Category name')}<input autoFocus name="conversation-folder-name" value={name} maxLength={80} disabled={saving} placeholder={isChannelsScope?(isZh?'例如：社交媒体、软件宣传':'e.g. Social Media, Product Promo'):uiText('e.g. Daily reading')} onChange={event=>{named.current=true;setNameEdited(true);setName(event.target.value)}} onKeyDown={event=>{if(event.key==='Enter'&&!event.nativeEvent.isComposing){event.preventDefault();void save()}}}/></label>
  <p className="group-editor-note">{isChannelsScope?(include?(isZh?'可自由手动增减任意频道；新增同类频道也会自动归入。':'Mix any channels manually; new matching channels are also included.'):(isZh?'将任意社交媒体或员工频道归为同一分类；同一频道可同时属于多个分类。':'Group any social media or employee channels together. A channel can belong to more than one category.')):(include?(isZh?'可自由手动增减任意私聊或群组；新增同类会话也会自动归入。':'Mix any private chats or groups manually; new matching conversations are also included.'):uiText('Mix any conversations in a category. A conversation can belong to more than one.'))}</p>
  <label className="group-member-search"><Icon name="search"/><input aria-label={uiText('Search category conversations')} placeholder={isChannelsScope?(isZh?'搜索频道…':'Search channels…'):uiText('Search conversations…')} value={query} onChange={event=>setQuery(event.target.value)}/></label>
  <div className="group-member-heading"><strong>{mode==='platform'?uiText('Social elements'):isChannelsScope?(isZh?'频道':'Channels'):uiText('Conversations')}</strong><span>{uiText('{0} selected',[chosen.length])}</span><button disabled={saving||!shown.length} onClick={selectAll}>{uiText(query?'Select shown':'Select all')}</button><button disabled={saving||!chosen.length} onClick={clear}>{uiText('Deselect all')}</button></div>
  <div className="group-member-options folder-conversation-options">{shown.map(item=><label key={item.key}><input type="checkbox" disabled={saving} aria-label={uiText('Include {0}',[item.title])} checked={checked(item)} onChange={()=>toggle(item)}/>{item.avatar&&<span className="folder-conversation-avatar">{item.avatar}</span>}<span><strong>{item.title}</strong><small>{item.description}{item.archived?' · '+uiText('Archived'):''}</small></span></label>)}{!shown.length&&<p>{uiText(mode==='platform'?'No followed social elements on this platform.':'No conversations found')}</p>}</div>
  {error&&<div className="message-folder-error" role="alert">{uiText(error)}{folder&&<button disabled={saving} onClick={()=>void reload()}>{uiText('Load latest')}</button>}</div>}
 </MessageWorkspace>
}

export function ConversationCategoryMembership({conversation,folders,categoryScope,onCreate,onClose}:{conversation:FolderConversation;folders:ConversationFolder[];categoryScope?:CategoryScope;onCreate:()=>void;onClose:()=>void}){
 const {language}=useI18n()
 const isZh=language==='zh-CN'
 const isChannelsScope=categoryScope==='channels'
 const messenger=useMessenger()!,alive=useRef(true),busy=useRef(false)
 useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
 const displayTitle=(folder:ConversationFolder)=>{const preset=builtinMessageCategoryPreset(folder.id);return preset&&folder.name===preset.name?uiText(folder.name):folder.name}
 const entry:CategoryEntry={key:conversation.key,kind:conversation.kind??conversation.key.split(':')[0] as CategoryEntry['kind'],chatKind:conversation.chatKind,platform:conversation.platform,enabled:conversation.enabled,botKind:conversation.botKind}
 const [selected,setSelected]=useState(()=>new Set(folders.filter(folder=>inCategory(folder,entry)).map(folder=>folder.id)))
 const [saving,setSaving]=useState(false),[error,setError]=useState('')

 const save=async()=>{
  if(busy.current)return
  busy.current=true;setSaving(true);setError('')
  try{
   for(const folder of folders){
    const wasIn=inCategory(folder,entry)
    const wantIn=selected.has(folder.id)
    if(wasIn===wantIn)continue
    const ruleMatches=matchesCategory(folder.include,entry)
    let nextConversations=folder.conversations
    let nextExcluded=folder.excluded??[]
    if(ruleMatches){
     nextConversations=nextConversations.filter(key=>key!==conversation.key)
     nextExcluded=wantIn?nextExcluded.filter(key=>key!==conversation.key):[...new Set([...nextExcluded,conversation.key])]
    }else{
     nextConversations=wantIn?[...new Set([...nextConversations,conversation.key])]:nextConversations.filter(key=>key!==conversation.key)
     nextExcluded=nextExcluded.filter(key=>key!==conversation.key)
    }
    await messenger.saveFolder({id:folder.id,name:folder.name,conversations:nextConversations,include:folder.include??null,excluded:nextExcluded,...(folder.scope||categoryScope?{scope:folder.scope??categoryScope}:{}),expectedRevision:folder.revision})
   }
   if(alive.current)onClose()
  }catch(cause){
   if(alive.current)setError((cause as Error).message)
  }finally{
   busy.current=false
   if(alive.current)setSaving(false)
  }
 }

 return <MessageWorkspace size="sm" className="conversation-folder-editor" title={isZh?'加入分类':'Add to category'} subtitle={conversation.title} icon="tag" closeLabel={uiText('Close category editor')} onClose={()=>{if(!busy.current)onClose()}} busy={saving} footer={<><button type="button" disabled={saving} onClick={onCreate}><Icon name="add"/>{uiText('Create category')}</button><button type="button" className="primary" disabled={saving} onClick={()=>void save()}>{saving?uiText('Saving…'):(isZh?'完成':'Done')}</button></>}>
  <div className="group-member-options folder-conversation-options">
   {folders.map(folder=>{const label=displayTitle(folder);return <label key={folder.id}><input type="checkbox" disabled={saving} aria-label={label} checked={selected.has(folder.id)} onChange={()=>setSelected(previous=>{const next=new Set(previous);if(next.has(folder.id))next.delete(folder.id);else next.add(folder.id);return next})}/><span><strong>{label}</strong><small>{folder.include?(isChannelsScope?(isZh?'可自由添加或移除任意频道':'Editable category · mix any channels'):(isZh?'可自由添加或移除任意会话':'Editable category · mix any conversations')):(isChannelsScope?(isZh?`${folder.conversations.length} 个频道`:`${folder.conversations.length} ${folder.conversations.length===1?'channel':'channels'}`):(isZh?`${folder.conversations.length} 个会话`:`${folder.conversations.length} ${folder.conversations.length===1?'conversation':'conversations'}`))}</small></span></label>})}
   {!folders.length&&<p>{isZh?'还没有分类，先创建一个吧。':'No categories yet.'}</p>}
  </div>
  {error&&<div className="message-folder-error" role="alert">{uiText(error)}</div>}
 </MessageWorkspace>
}
