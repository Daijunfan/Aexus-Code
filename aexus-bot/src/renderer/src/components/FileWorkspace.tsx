import '../styles/conversation-workspaces.css'
import '../styles/employee-workbench.css'
import {interfaceLanguage,translate as uiText,useI18n} from '../i18n'
import {imageDragAttrs} from '../chat/nativeImageDrag'
import {Fragment,useEffect,useLayoutEffect,useRef,useState,type CSSProperties,type ReactNode,type DragEvent,type KeyboardEvent as ReactKeyboardEvent} from 'react'
import {createPortal} from 'react-dom'
import {retainEqual} from '../snapshot'
import {PanelDivider} from './PanelDivider'
import {Icon} from './Icon'
import {api} from '../api'
import {revealFile,downloadFile} from '../file-actions'
import {copyFile,dragFile,dropFiles,hasFileDrop,pasteFile,uploadFiles} from '../file-transfers'
import {onPluginFlush} from '../plugins'
import {isOsWindowHidden} from '../chat/surfaceMotion'
import {isSurfaceNodeActive} from '../chat/useMessageSurfaceVisible'
import {RichMessageText} from '../chat/RichMessageText'
import {emitAmbientFeedback} from '../chat/ambientFeedback'
import {resolveScopedPortalContainer,resolveScopedRoot,useHostRuntime,usePortalContainer} from '../runtime/hostContext'

type Entry={name:string;path:string;directory:boolean;symlink:boolean;bytes:number;modifiedAt:number;managed?:boolean;writable?:boolean}
type Document={path:string;name?:string;content?:string;hash?:string;bytes:number;binary:boolean;mimeType?:string;data?:string}
type OpenTab={path:string;name:string;document:Document;draft:string}
export function FileWorkspace({readOnly=false,revealAvailable=true,folderName,flat=false,hostId,assetRoot,initialFileName,initialFile='',team,employee:employeeId,worker,conversation,initialFolder='',shared=false,children,onAttachImage,explorerWidth=230,settingsRevision,explorerCollapsed=false,explorerTreeCollapsed=false,bottomPanel,active=true}:{readOnly?:boolean;revealAvailable?:boolean;folderName?:string;flat?:boolean;hostId?:string;assetRoot?:string;initialFileName?:string;initialFile?:string;conversation?:string;initialFolder?:string;shared?:boolean;explorerWidth?:number;settingsRevision?:number;explorerCollapsed?:boolean;explorerTreeCollapsed?:boolean;bottomPanel?:ReactNode;active?:boolean;team?:string;employee?:string;worker?:string;children?:ReactNode;onAttachImage?:(path:string)=>void}) {
  useI18n()
  const host=useHostRuntime()
  const defaultPortalContainer=usePortalContainer()
  const openInEditor=host.callbacks.onOpenFileInEditor
  const openInEditorLabel=interfaceLanguage()==='zh-CN'?'在编辑器中打开':'Open in Editor'
  const triggerOpenInEditor=(targetPath:string)=>openInEditor?.({path:targetPath,...(hostId?{hostId}:{})})

  const employee=employeeId??(worker?'worker:'+worker:undefined)
  // Compact workbenches reveal files on demand without changing the shared desktop layout.
  const workspace=useRef<HTMLDivElement>(null),[workspaceWidth,setWorkspaceWidth]=useState(0),[compactExplorerOpen,setCompactExplorerOpen]=useState(false)
  const compact=!!employee&&workspaceWidth>0&&workspaceWidth<640
  const sidebarHidden=compact?!compactExplorerOpen:explorerCollapsed
  const treeInert=Boolean(explorerTreeCollapsed||(employee&&sidebarHidden))
  useLayoutEffect(()=>{if(!employee||!workspace.current)return;const measure=(width:number)=>{if(width)setWorkspaceWidth(Math.round(width))};measure(workspace.current.clientWidth);const observer=new ResizeObserver(([entry])=>measure(entry.contentRect.width));observer.observe(workspace.current);return()=>observer.disconnect()},[employee])
  const hideCompactExplorer=()=>{setCompactExplorerOpen(false);requestAnimationFrame(()=>workspace.current?.querySelector<HTMLButtonElement>('.explorer-visibility')?.focus())}

  const scope=worker?{worker}:hostId?{hostId}:assetRoot?{asset:assetRoot}:conversation?{conversation}:shared?{shared:true}:{team,employee}
  const fileInput=useRef<HTMLInputElement>(null)
  const receive=(e:DragEvent,path:string)=>{if(readOnly||!hasFileDrop(e.dataTransfer))return;e.preventDefault();e.stopPropagation();setDropActive(false);setDropFolder('');setError('');void dropFiles(e.dataTransfer,{...scope,path:path||'.'}).then(()=>refresh()).catch(e=>setError(e.message))}
  const allowDrop=(e:DragEvent)=>{if(hasFileDrop(e.dataTransfer)){e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect='copy'}}
  const [dropActive,setDropActive]=useState(false),[dropFolder,setDropFolder]=useState('')
  const [widthDraft,setWidthDraft]=useState<number>()
  const [folder,setFolder]=useState(initialFolder),[entries,setEntries]=useState<Entry[]>([]),[selected,setSelected]=useState('')
  const [openTabs,setOpenTabs]=useState<OpenTab[]>([])
  const [document,setDocument]=useState<Document|null>(null),[draft,setDraftState]=useState(''),[error,setError]=useState(''),[loadError,setLoadError]=useState(''),[hidden,setHidden]=useState(false)
  const [mdMode,setMdMode]=useState<'preview'|'edit'>('edit')
  const [rowMenu,setRowMenu]=useState<{entry:Entry;top:number;left:number}|null>(null)
  const [create,setCreate]=useState<{kind:'file'|'folder'|'rename';path?:string;parent?:string}|null>(null),[name,setName]=useState('')
  const trash=useRef<{id:string;path:string}|null>(null)
  const deletion=useRef({})
  const latestDeletedRef=useRef<object|undefined>(undefined)
  const committing=useRef(false)
  const fileRead=useRef(0),[reading,setReading]=useState(false)
  const mountedRef=useRef(true)
  useEffect(()=>()=>{fileRead.current++},[])
  const [saving,setSaving]=useState(false),[showFile,setShowFile]=useState(false)
  const [expanded,setExpanded]=useState(new Set(['',...(initialFolder?[initialFolder]:[])])),[branches,setBranches]=useState<Record<string,Entry[]>>({})
  const openTabsRef=useRef<OpenTab[]>(openTabs)
  openTabsRef.current=openTabs
  const commitOpenTabs=(updater:OpenTab[]|((previous:OpenTab[])=>OpenTab[]))=>{
    const next=typeof updater==='function'?updater(openTabsRef.current):updater
    openTabsRef.current=next
    if(mountedRef.current)setOpenTabs(next)
  }
  const dirty=!readOnly&&!!document&&!document.binary&&draft!==document.content
  const latestPreview=useRef({document,draft,dirty,readOnly})
  latestPreview.current={document,draft,dirty,readOnly}
  const setDraft=(nextDraft:string)=>{
    const activeDoc=latestPreview.current.document??document
    latestPreview.current={...latestPreview.current,draft:nextDraft,dirty:!readOnly&&!!activeDoc&&!activeDoc.binary&&nextDraft!==activeDoc.content}
    setDraftState(nextDraft)
    if(activeDoc){
      const activePath=activeDoc.path
      commitOpenTabs(previous=>previous.map(tab=>tab.path===activePath?{...tab,draft:nextDraft}:tab))
    }
  }
  const upsertTab=(doc:Document,nextDraft:string)=>{
    const tabName=doc.name??doc.path.split('/').at(-1)??doc.path
    commitOpenTabs(previous=>{
      const exists=previous.some(tab=>tab.path===doc.path)
      if(exists)return previous.map(tab=>tab.path===doc.path?{...tab,name:tabName,document:doc,draft:nextDraft}:tab)
      return [...previous,{path:doc.path,name:tabName,document:doc,draft:nextDraft}]
    })
  }
  useEffect(()=>{
    if(!rowMenu)return
    const close=(event:Event)=>{
      if(event.type==='pointerdown'&&event.target instanceof Element&&event.target.closest('.file-row-menu,.file-row-more-trigger'))return
      if(event.type==='keydown'&&(event as KeyboardEvent).key!=='Escape')return
      setRowMenu(null)
    }
    window.addEventListener('pointerdown',close,true)
    window.addEventListener('keydown',close,true)
    window.addEventListener('scroll',close,true)
    return()=>{
      window.removeEventListener('pointerdown',close,true)
      window.removeEventListener('keydown',close,true)
      window.removeEventListener('scroll',close,true)
    }
  },[rowMenu])
  const call=(op:string,args:Record<string,unknown>={})=>worker?api.call('worker.file',{...args,id:worker,operation:op,...(args.id?{trashId:args.id}:{})}):hostId?api.call('host.files',{...args,id:hostId,operation:op,...(args.id?{trashId:args.id}:{})}):assetRoot?api.call('assets.file',{...args,id:assetRoot,operation:op,...(args.id?{trashId:args.id}:{})}):conversation?api.call('conversation.file',{conversation,operation:op,...args}):api.call('workspace.'+op,{...scope,...args})
  const paused=!active||!!employee&&(sidebarHidden||explorerTreeCollapsed)
  const load=async()=>{const paths=employee?[...expanded].filter(value=>!value||value.split('/').slice(0,-1).every((_,index)=>expanded.has(value.split('/').slice(0,index+1).join('/')))):[folder];return Promise.all(paths.map(async value=>[value,(await call('list',{path:value||'.',hidden})).entries] as const))}
  const refresh=async()=>{const result=await load();setLoadError('');if(employee)setBranches(previous=>retainEqual(previous,Object.fromEntries(result)));else setEntries(previous=>retainEqual(previous,result[0][1]))}
  useEffect(()=>{if(paused)return;let alive=true,pending=false,rerun=false,deferred:ReturnType<typeof setTimeout>|undefined;const canPoll=()=>host.visible!==false&&!globalThis.document.hidden&&resolveScopedRoot(workspace.current).dataset.windowHidden!=='true'&&!isOsWindowHidden()&&(!workspace.current||isSurfaceNodeActive(workspace.current));const poll=async()=>{if(pending){rerun=true;return}pending=true;try{const result=await load();if(alive){setLoadError('');if(employee)setBranches(previous=>retainEqual(previous,Object.fromEntries(result)));else setEntries(previous=>retainEqual(previous,result[0][1]))}}catch(e){if(alive)setLoadError((e as Error).message)}finally{pending=false;if(alive&&rerun){rerun=false;if(canPoll())void poll()}}};void poll();const tick=()=>{if(canPoll())void poll()};const timer=setInterval(tick,5000);globalThis.document.addEventListener('visibilitychange',tick);const off=conversation?api.onEvent(event=>{if(event.channel!=='conversation:files-changed'||event.payload?.conversation!==conversation||deferred)return;deferred=setTimeout(()=>{deferred=undefined;void poll()},120)}):undefined;return()=>{alive=false;clearInterval(timer);globalThis.document.removeEventListener('visibilitychange',tick);if(deferred)clearTimeout(deferred);off?.()}},[folder,team,employee,hostId,assetRoot,conversation,shared,hidden,expanded,paused,host.visible])
  const toggle=(entry:Entry)=>{setFolder(expanded.has(entry.path)?entry.path.split('/').slice(0,-1).join('/'):entry.path);setExpanded(previous=>{const next=new Set(previous);if(next.has(entry.path))next.delete(entry.path);else next.add(entry.path);return next})}
  const locked=(entry:Entry)=>readOnly||!!entry.managed||entry.writable===false
  const droppable=(entry:Entry)=>entry.directory&&!readOnly&&entry.writable!==false
  useEffect(()=>{
    if(!treeInert)return
    setRowMenu(null)
    const activeEl=globalThis.document?.activeElement
    const listEl=workspace.current?.querySelector('.file-list')
    if(activeEl instanceof HTMLElement&&listEl?.contains(activeEl))activeEl.blur()
  },[treeInert])
  const pendingSave=useRef<{key:string;promise:Promise<void>}|undefined>(undefined)
  const reportSaveFailure=(cause:unknown)=>{
    const msg=cause instanceof Error?cause.message:String(cause)
    if(mountedRef.current)setError(msg)
    emitAmbientFeedback({icon:'warning',tone:'error',role:'alert',label:uiText('Failed to save file'),detail:msg})
    return msg
  }
  const saveTab=async(snapshot:Document|null,content:string,opts?:{unmounting?:boolean})=>{
    if(readOnly||!snapshot||snapshot.binary||content===snapshot.content)return
    const saveKey=`${snapshot.path}:${content}`
    if(pendingSave.current){
      if(pendingSave.current.key===saveKey)return pendingSave.current.promise
      await pendingSave.current.promise.catch(()=>{})
      const latestTab=openTabsRef.current.find(tab=>tab.path===snapshot!.path)
      if(latestTab&&latestTab.document.content===content)return
      if(latestTab)snapshot=latestTab.document
    }
    const targetDoc=snapshot!
    if(mountedRef.current&&!opts?.unmounting)setSaving(true)
    const work=(async()=>{
      try{
        await call('write',{path:targetDoc.path,content,hash:targetDoc.hash})
        if(!mountedRef.current||opts?.unmounting){
          const optimistic:Document={...targetDoc,content,bytes:content.length,hash:undefined}
          openTabsRef.current=openTabsRef.current.map(tab=>tab.path===targetDoc.path?{...tab,document:optimistic,draft:tab.draft===content?content:tab.draft}:tab)
          if(latestPreview.current.document?.path===targetDoc.path){
            const nextDraft=latestPreview.current.draft===content?content:latestPreview.current.draft
            latestPreview.current={...latestPreview.current,document:optimistic,draft:nextDraft,dirty:!latestPreview.current.readOnly&&!optimistic.binary&&nextDraft!==optimistic.content}
          }
          return
        }
        const fresh=await call('read',{path:targetDoc.path})
        const updated:Document={...fresh,path:targetDoc.path,name:targetDoc.name}
        const savedContent=updated.content??content
        if(latestPreview.current.document?.path===targetDoc.path){
          const nextActiveDraft=latestPreview.current.draft===content?savedContent:latestPreview.current.draft
          latestPreview.current={...latestPreview.current,document:updated,draft:nextActiveDraft,dirty:!latestPreview.current.readOnly&&!updated.binary&&nextActiveDraft!==updated.content}
        }
        if(mountedRef.current){
          setDocument(current=>current?.path===targetDoc.path?updated:current)
          if(latestPreview.current.document?.path===targetDoc.path&&latestPreview.current.draft===savedContent)setDraftState(savedContent)
          commitOpenTabs(previous=>previous.map(tab=>tab.path===targetDoc.path?{...tab,document:updated,draft:tab.draft===content?savedContent:tab.draft}:tab))
          setError('')
          await refresh()
        }else{
          openTabsRef.current=openTabsRef.current.map(tab=>tab.path===targetDoc.path?{...tab,document:updated,draft:tab.draft===content?savedContent:tab.draft}:tab)
        }
      }catch(e){
        if(mountedRef.current&&!opts?.unmounting)setError((e as Error).message||String(e))
        throw e
      }finally{
        if(mountedRef.current&&!opts?.unmounting)setSaving(false)
      }
    })()
    pendingSave.current={key:saveKey,promise:work}
    try{await work}finally{if(pendingSave.current?.promise===work)pendingSave.current=undefined}
  }
  const save=async()=>saveTab(document,draft)
  const collectDirtyTabs=():OpenTab[]=>{
    const preview=latestPreview.current
    if(preview.readOnly)return []
    const targets:OpenTab[]=[]
    const seen=new Set<string>()
    for(const tab of openTabsRef.current){
      seen.add(tab.path)
      const isActive=preview.document?.path===tab.path
      const doc=isActive&&preview.document?preview.document:tab.document
      const tabDraft=isActive?preview.draft:tab.draft
      if(!doc.binary&&tabDraft!==doc.content)targets.push({path:tab.path,name:tab.name,document:doc,draft:tabDraft})
    }
    if(preview.document&&!seen.has(preview.document.path)&&!preview.document.binary&&preview.draft!==preview.document.content){
      const doc=preview.document
      targets.push({path:doc.path,name:doc.name??doc.path.split('/').at(-1)??doc.path,document:doc,draft:preview.draft})
    }
    return targets
  }
  const saveAllDirtyTabs=async(opts?:{unmounting?:boolean})=>{
    const dirtyTabs=collectDirtyTabs()
    if(!dirtyTabs.length)return
    let firstError:unknown
    const failedDetails:string[]=[]
    for(const tab of dirtyTabs){
      try{
        await saveTab(tab.document,tab.draft,opts)
      }catch(e){
        if(firstError===undefined)firstError=e
        const msg=e instanceof Error?e.message:String(e)
        failedDetails.push(dirtyTabs.length>1?`${tab.name}: ${msg}`:msg)
      }
    }
    if(firstError!==undefined){
      const detail=failedDetails.join('; ')
      if(mountedRef.current&&!opts?.unmounting)setError(detail)
      emitAmbientFeedback({icon:'warning',tone:'error',role:'alert',label:uiText('Failed to save file'),detail})
      throw firstError
    }
  }
  const tabs=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{const list=tabs.current;if(!list)return;const reveal=()=>{const tab=list.querySelector<HTMLElement>('[role=tab][aria-selected=true]');if(!tab)return;const target=tab.closest('.workbench-file-tab')??tab,a=target.getBoundingClientRect(),b=list.getBoundingClientRect();if(a.right>b.right)list.scrollLeft+=a.right-b.right;else if(a.left<b.left)list.scrollLeft+=a.left-b.left};reveal();const observer=new ResizeObserver(reveal);observer.observe(list);return()=>observer.disconnect()},[document?.path,showFile,openTabs.length])
  const closeTab=async(targetPath?:string)=>{
    const pathToClose=targetPath??document?.path
    if(!pathToClose)return
    const focus=globalThis.document.activeElement,pane=focus?.closest('.file-workspace')
    const tabToClose=openTabsRef.current.find(tab=>tab.path===pathToClose)
    try{
      if(tabToClose)await saveTab(tabToClose.document,tabToClose.draft)
      else if(document?.path===pathToClose)await save()
      fileRead.current++;setReading(false);setError('')
      const currentTabs=openTabsRef.current
      const idx=currentTabs.findIndex(tab=>tab.path===pathToClose)
      const remaining=currentTabs.filter(tab=>tab.path!==pathToClose)
      commitOpenTabs(remaining)
      if(document?.path===pathToClose){
        const fallback=remaining[Math.min(idx,remaining.length-1)]??null
        if(fallback){
          latestPreview.current={document:fallback.document,draft:fallback.draft,dirty:!readOnly&&!fallback.document.binary&&fallback.draft!==fallback.document.content,readOnly}
          setDocument(fallback.document)
          setDraftState(fallback.draft)
          setSelected(fallback.path)
          setShowFile(true)
        }else{
          latestPreview.current={document:null,draft:'',dirty:false,readOnly}
          setDocument(null)
          setDraftState('')
          setSelected('')
          setShowFile(false)
          requestAnimationFrame(()=>{if(globalThis.document.activeElement===focus||!focus?.isConnected)pane?.querySelector<HTMLButtonElement>('[role=tab]')?.focus()})
        }
      }
    }catch(e){
      if(tabToClose&&document?.path!==pathToClose){
        latestPreview.current={document:tabToClose.document,draft:tabToClose.draft,dirty:!readOnly&&!tabToClose.document.binary&&tabToClose.draft!==tabToClose.document.content,readOnly}
        setSelected(tabToClose.path)
        setDocument(tabToClose.document)
        setDraftState(tabToClose.draft)
        setShowFile(true)
      }
      reportSaveFailure(e)
    }
  }
  // A Board card can resume after the full workbench edited the same file.
  useEffect(()=>{if(!active||!document||dirty)return;let current=true;const ticket=++fileRead.current;void call(document.mimeType&&document.data?'image':'read',{path:document.path}).then(data=>{if(current&&ticket===fileRead.current&&!latestPreview.current.dirty&&latestPreview.current.document?.path===document.path){const updated={...data,path:document.path,name:document.name};const nextDraft=data.content||'';latestPreview.current={document:updated,draft:nextDraft,dirty:false,readOnly};setDocument(updated);setDraftState(nextDraft);upsertTab(updated,nextDraft)}}).catch(cause=>{if(current)setError(cause.message)});return()=>{current=false}},[active])
  const latestSaveAll=useRef(saveAllDirtyTabs);latestSaveAll.current=saveAllDirtyTabs
  useEffect(()=>onPluginFlush(()=>latestSaveAll.current()),[])
  useEffect(()=>()=>{mountedRef.current=false;void latestSaveAll.current({unmounting:true}).catch(()=>{})},[])
  const activateTab=(tab:OpenTab)=>{
    if(reading){fileRead.current++;setReading(false)}
    const currentTab=openTabsRef.current.find(item=>item.path===tab.path)??tab
    latestPreview.current={document:currentTab.document,draft:currentTab.draft,dirty:!readOnly&&!currentTab.document.binary&&currentTab.draft!==currentTab.document.content,readOnly}
    setSelected(currentTab.path)
    setDocument(currentTab.document)
    setDraftState(currentTab.draft)
    setShowFile(true)
    setError('')
    if(compact)hideCompactExplorer()
  }
  const open=async(entry:Entry)=>{
    if(!entry.directory){
      const existing=openTabsRef.current.find(tab=>tab.path===entry.path)
      if(existing){activateTab(existing);return}
    }
    const ticket=++fileRead.current;setReading(true);if(!entry.directory)setShowFile(true)
    try{
      if(entry.directory){
        await save();if(ticket!==fileRead.current)return
        latestPreview.current={document:null,draft:'',dirty:false,readOnly}
        setError('');setFolder(entry.path);setSelected('');setDocument(null)
      }else{
        setError('')
        const data=await call(/\.(png|jpe?g|gif|webp)$/i.test(entry.name||entry.path)?'image':'read',{path:entry.path})
        if(ticket!==fileRead.current)return
        if(!flat)setFolder(entry.path.split('/').slice(0,-1).join('/'))
        const doc={...data,path:entry.path,name:entry.name}
        const nextDraft=data.content||''
        latestPreview.current={document:doc,draft:nextDraft,dirty:false,readOnly}
        setSelected(entry.path);setDocument(doc);setDraftState(nextDraft);upsertTab(doc,nextDraft)
        if(compact)hideCompactExplorer()
      }
    }catch(e){if(ticket===fileRead.current)setError((e as Error).message)}finally{if(ticket===fileRead.current)setReading(false)}
  }
  useEffect(()=>{if(initialFile)void open({name:initialFileName??initialFile.split('/').at(-1)!,path:initialFile,directory:false,symlink:false,bytes:0,modifiedAt:0})},[assetRoot,hostId,initialFile])
  const up=async(value:string)=>{const ticket=++fileRead.current;setReading(true);try{await save();if(ticket!==fileRead.current)return;latestPreview.current={document:null,draft:'',dirty:false,readOnly};setFolder(value);setSelected('');setDocument(null);setError('')}catch(e){if(ticket===fileRead.current)reportSaveFailure(e)}finally{if(ticket===fileRead.current)setReading(false)}}
  const mutate=async(action:()=>Promise<void>)=>{try{setError('');await save();await action();if(employee)setExpanded(previous=>new Set(previous));else await refresh()}catch(e){setError((e as Error).message)}}
  const undo=()=>{if(!trash.current)return;void mutate(async()=>{await call('restore',{id:trash.current!.id});trash.current=null;latestDeletedRef.current=undefined})}
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(!(e.metaKey||e.ctrlKey)||e.key.toLowerCase()!=='z'||e.shiftKey||latestDeletedRef.current!==deletion.current||e.target instanceof Element&&e.target.closest('input,textarea,[contenteditable="true"]'))return
      if(workspace.current&&!isSurfaceNodeActive(workspace.current))return
      if(host.mode==='embedded'){
        if(host.visible===false)return
        const scopeEl=host.rootElement??workspace.current??resolveScopedRoot(workspace.current)
        const activeEl=globalThis.document.activeElement
        const inScope=(e.target instanceof Node&&e.target!==globalThis.document.body&&scopeEl.contains(e.target))||Boolean(activeEl&&activeEl!==globalThis.document.body&&scopeEl.contains(activeEl))
        if(!inScope)return
      }
      e.preventDefault();undo()
    }
    globalThis.document.addEventListener('keydown',key);return()=>globalThis.document.removeEventListener('keydown',key)
  },[team,employee,hostId,shared,document,host.mode,host.visible,host.rootElement])
  const fileKeys=(e:ReactKeyboardEvent)=>{
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='w'&&children&&showFile&&document){e.preventDefault();e.stopPropagation();void closeTab(document.path);return}
    if(employee&&!(e.metaKey||e.ctrlKey||e.altKey)&&!(e.target as Element).closest('input,textarea,[contenteditable=true]')){
      const row=(e.target as Element).closest<HTMLElement>('.file-row'),list=row?.closest('.file-list'),items=list?Array.from(list.querySelectorAll<HTMLElement>('.file-row')):[],index=row?items.indexOf(row):-1
      if(row&&['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','F2'].includes(e.key)){
        e.preventDefault();e.stopPropagation();const entry=Object.values(branches).flat().find(entry=>entry.path===row.dataset.file)
        if(e.key==='F2'&&entry&&!locked(entry)){setCreate({kind:'rename',path:entry.path});setName(entry.name);return}
        if((e.key==='ArrowRight'&&entry?.directory&&!expanded.has(entry.path))||(e.key==='ArrowLeft'&&entry?.directory&&expanded.has(entry.path))){toggle(entry!);return}
        const target=e.key==='Home'?items[0]:e.key==='End'?items.at(-1):e.key==='ArrowDown'||e.key==='ArrowRight'?items[index+1]:e.key==='ArrowUp'?items[index-1]:e.key==='ArrowLeft'?items.find(item=>item.dataset.file===entry?.path.split('/').slice(0,-1).join('/')):undefined
        target?.focus({preventScroll:true});target?.scrollIntoView({block:'nearest',inline:'nearest'});return
      }
      if(row&&e.target===row&&e.key==='Enter'){e.preventDefault();row.querySelector<HTMLButtonElement>('.file-open')?.click();return}
    }
    if(!(e.metaKey||e.ctrlKey)||e.target instanceof Element&&e.target.closest('input,textarea,[contenteditable="true"]'))return
    const target=e.target instanceof Element?e.target.closest<HTMLElement>('[data-file]'):null
    if(e.key.toLowerCase()==='c'&&target&&!target.dataset.symlink){e.preventDefault();copyFile({...scope,path:target.dataset.file!})}
    if(e.key.toLowerCase()==='v'&&!readOnly){e.preventDefault();setError('');const destination=e.target instanceof Element?e.target.closest<HTMLElement>('[data-drop-folder]')?.dataset.dropFolder:undefined;void pasteFile({...scope,path:destination||folder||'.'}).then(()=>refresh()).catch(error=>setError(error.message))}
  }
  const submit=async()=>{
    if(committing.current||!create)return
    if(!name.trim()){setCreate(null);return}
    committing.current=true;setReading(true);fileRead.current++
    await mutate(async()=>{
    const value=name.trim();if(!value||value.includes('/')||value==='.'||value==='..')throw new Error(uiText('Enter a valid file name'))
    const parent=create?.kind==='rename'?create.path?.split('/').slice(0,-1).join('/')??'':create?.parent??''
    let next=[parent,value].filter(Boolean).join('/')
    if(create?.kind==='rename'){const result=await call('move',{path:create.path,to:next});next=result.path??next;const old=create.path!;if(employee){setExpanded(previous=>new Set([...previous].map(p=>p===old||p.startsWith(old+'/')?next+p.slice(old.length):p)));setFolder(previous=>previous===old||previous.startsWith(old+'/')?next+previous.slice(old.length):previous)};commitOpenTabs(previous=>previous.map(tab=>tab.path===old||tab.path.startsWith(old+'/')?{...tab,path:next+tab.path.slice(old.length),name:(next+tab.path.slice(old.length)).split('/').at(-1)??tab.name,document:{...tab.document,path:next+tab.path.slice(old.length),name:(next+tab.path.slice(old.length)).split('/').at(-1)??tab.name}}:tab));if(selected===old||selected.startsWith(old+'/')){const moved=next+selected.slice(old.length);const fresh=await call('read',{path:moved});const updated={...fresh,path:moved,name:moved.split('/').at(-1)};const movedDraft=updated.content||'';latestPreview.current={document:updated,draft:movedDraft,dirty:false,readOnly};setSelected(moved);setDocument(updated);setDraftState(movedDraft);upsertTab(updated,movedDraft)}}
    else if(create?.kind==='folder')await call('mkdir',{path:next})
    else {await call('write',{path:next,content:'',create:true});const fresh=await call('read',{path:next});const createdDoc={...fresh,path:next,name:value};latestPreview.current={document:createdDoc,draft:'',dirty:false,readOnly};setSelected(next);setDocument(createdDoc);setDraftState('');upsertTab(createdDoc,'');setShowFile(true)}
    setCreate(null);setName('')
    });committing.current=false;setReading(false)
  }
  const beginCreate=(kind:'file'|'folder')=>{setCreate({kind,parent:folder});setName('');if(employee)setExpanded(previous=>new Set([...previous,folder]))}
  const inlineEditor=(depth:number)=><form className="file-inline-editor" style={{paddingLeft:depth*12+4}} onSubmit={e=>{e.preventDefault();void submit()}}><Icon name={create?.kind==='folder'?'folder':'file'}/><input autoFocus name="file-name" aria-label={uiText("File name")} placeholder={create?.kind==='folder'?uiText("Folder name"):uiText("File name")} value={name} onChange={e=>setName(e.target.value)} onFocus={e=>{if(create?.kind==='rename')e.target.select()}} onBlur={()=>{if(!committing.current)setCreate(null)}} onKeyDown={e=>{if(e.key==='Escape'&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229){e.preventDefault();e.stopPropagation();setCreate(null)}}}/></form>
  const pieces=folder.split('/').filter(Boolean)
  const paneSetting=(patch:Record<string,boolean>)=>{if(compact&&'explorerCollapsed' in patch){if(patch.explorerCollapsed)hideCompactExplorer();else {setCompactExplorerOpen(true);requestAnimationFrame(()=>workspace.current?.querySelector<HTMLElement>('.file-list')?.focus())};return}void api.call('settings.set',patch).catch(cause=>setError(cause.message))}
  const rowMenuPortal=host.portalContainer??(workspace.current?resolveScopedPortalContainer(workspace.current):defaultPortalContainer)
  const deleteEntry=(entry:Entry)=>void mutate(async()=>{trash.current=await call('trash',{path:entry.path});latestDeletedRef.current=deletion.current;if(entry.directory&&employee){setExpanded(previous=>new Set([...previous].filter(p=>p!==entry.path&&!p.startsWith(entry.path+'/'))));setFolder(previous=>previous===entry.path||previous.startsWith(entry.path+'/')?entry.path.split('/').slice(0,-1).join('/'):previous)};const remaining=openTabsRef.current.filter(tab=>tab.path!==entry.path&&!tab.path.startsWith(entry.path+'/'));commitOpenTabs(remaining);if(selected===entry.path||selected.startsWith(entry.path+'/')){const fallback=remaining.at(-1)??null;if(fallback){latestPreview.current={document:fallback.document,draft:fallback.draft,dirty:!readOnly&&!fallback.document.binary&&fallback.draft!==fallback.document.content,readOnly};setSelected(fallback.path);setDocument(fallback.document);setDraftState(fallback.draft)}else{latestPreview.current={document:null,draft:'',dirty:false,readOnly};setSelected('');setDocument(null);setDraftState('');setShowFile(false)}}})
  const rows=(items:Entry[],depth=0,parent=employee?'':folder):ReactNode=><>{create&&create.kind!=='rename'&&create.parent===parent&&inlineEditor(depth)}{items.map(entry=><Fragment key={entry.path}><div className={`file-row ${selected===entry.path?'selected':''}`} data-file={entry.path} title={entry.path} data-symlink={entry.symlink||undefined} data-drop-folder={entry.directory?entry.path:undefined} data-drop-active={dropFolder===entry.path||undefined} role={employee?'treeitem':undefined} aria-level={employee?depth+1:undefined} aria-expanded={employee&&entry.directory?expanded.has(entry.path):undefined} aria-selected={employee?selected===entry.path:undefined} tabIndex={0} draggable={!entry.symlink&&create?.path!==entry.path} onDragStart={e=>dragFile(e.dataTransfer,{...scope,path:entry.path})} onDragOver={droppable(entry)?e=>{allowDrop(e);if(hasFileDrop(e.dataTransfer))setDropFolder(entry.path)}:undefined} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDropFolder('')}} onDragEnd={()=>setDropFolder('')} onDrop={droppable(entry)?e=>receive(e,entry.path):undefined} style={{paddingLeft:depth*12}}>{create?.kind==='rename'&&create.path===entry.path?inlineEditor(0):<button className="file-open" onClick={()=>employee&&entry.directory?toggle(entry):void open(entry)}><Icon name={entry.directory?(expanded.has(entry.path)?'chevron-down':'chevron-right'):entry.symlink?'link':/\.(png|jpe?g|gif|webp|svg)$/i.test(entry.name)?'file-media':/\.md$/i.test(entry.name)?'markdown':'file-text'}/><span>{entry.name}<small>{entry.directory?uiText("Folder"):entry.bytes<1024?uiText("{0} B",[entry.bytes]):uiText("{0} KB",[Math.round(entry.bytes/1024)])}</small></span></button>}<div className="file-row-actions">{onAttachImage&&!entry.directory&&/\.(png|jpe?g|gif|webp)$/i.test(entry.path)&&<button type="button" className="file-action" aria-label={uiText("Attach image {0}",[entry.name])} title={uiText("Attach to message")} onClick={()=>{onAttachImage(entry.path);setShowFile(false)}}><Icon name="add"/></button>}<button type="button" className="file-action file-row-more-trigger" aria-label={uiText("More actions for {0}",[entry.name])} title={uiText("More actions")} aria-haspopup="menu" aria-expanded={rowMenu?.entry.path===entry.path} onClick={event=>{event.stopPropagation();const rect=event.currentTarget.getBoundingClientRect();const pRect=host.mode==='embedded'&&rowMenuPortal&&rowMenuPortal!==globalThis.document.body?rowMenuPortal.getBoundingClientRect():null;const baseLeft=pRect?pRect.left:0,baseTop=pRect?pRect.top:0,maxW=pRect&&pRect.width>0?pRect.width:window.innerWidth,maxH=pRect&&pRect.height>0?pRect.height:window.innerHeight;setRowMenu(previous=>previous?.entry.path===entry.path?null:{entry,top:Math.max(8,Math.min(maxH-170,rect.bottom-baseTop+4)),left:Math.min(maxW-184,Math.max(8,rect.right-baseLeft-168))})}}><Icon name="ellipsis"/></button></div></div>{employee&&entry.directory&&expanded.has(entry.path)&&rows(branches[entry.path]??[],depth+1,entry.path)}</Fragment>)}</>
  const isBinaryOrImage=Boolean(document&&(document.binary||(document.mimeType&&document.data)))
  const isMarkdown=Boolean(document&&!isBinaryOrImage&&/\.(md|markdown|mdx)$/i.test(document.path))
  const headerSegments=document?document.path.split('/').filter(Boolean):[]
  const importButton=<button className="explorer-action" title={uiText("Import files from this device")} aria-label={uiText("Import files from this device")} onClick={()=>fileInput.current?.click()}><Icon name="add"/></button>
  return <div ref={workspace} className={`file-workspace ${employee?'employee-files':''} ${shared?'shared-files':''} ${conversation?'conversation-files':''} ${shared&&document?'shared-preview-open':''}`} data-explorer-hidden={employee&&sidebarHidden||undefined} data-explorer-overlay={employee&&compact&&!sidebarHidden||undefined} data-tree-collapsed={explorerTreeCollapsed||undefined} onKeyDown={event=>{if(compact&&compactExplorerOpen&&event.key==='Escape'&&!event.defaultPrevented&&!event.nativeEvent.isComposing&&!create){event.preventDefault();event.stopPropagation();hideCompactExplorer();return}fileKeys(event)}} style={{'--explorer-width':`${widthDraft??explorerWidth}px`,'--pane-width':employee&&sidebarHidden?'0px':compact?'clamp(140px,var(--explorer-width),calc(100% - 44px))':'clamp(140px,var(--explorer-width),45%)'} as CSSProperties}>
    {employee&&compact&&!sidebarHidden&&<button className="explorer-backdrop" aria-label={uiText('Hide file sidebar')} tabIndex={-1} onClick={hideCompactExplorer}/>}
    {employee&&!sidebarHidden&&<PanelDivider axis="x" value={explorerWidth} revision={settingsRevision} min={140} max={compact?Math.max(140,workspaceWidth-44):520} label={uiText("Resize file sidebar")} onDraft={setWidthDraft} onCommit={value=>api.call('settings.set',{explorerWidth:value})}/>}
    <div className="file-toolbar">{employee&&<div className="explorer-heading"><button className="explorer-section-toggle" aria-label={uiText(explorerTreeCollapsed?'Expand project files':'Collapse project files')} aria-expanded={!explorerTreeCollapsed} onClick={()=>paneSetting({explorerTreeCollapsed:!explorerTreeCollapsed})}><Icon name={explorerTreeCollapsed?'chevron-right':'chevron-down'}/><span>{uiText('Files')}</span></button><button className="explorer-action" title={uiText('Hide file sidebar')} aria-label={uiText('Hide file sidebar')} onClick={()=>paneSetting({explorerCollapsed:true})}><Icon name="layout-sidebar-left-off"/></button></div>}<nav aria-label={uiText("Current folder")}><button data-drop-folder="." onDragOver={allowDrop} onDrop={e=>receive(e,'.')} onClick={()=>void up('')}><Icon name="files"/> {folderName??(conversation?uiText("Shared workspace"):shared?uiText("Shared files"):uiText("Project"))}</button>{pieces.map((piece,index)=><span key={index}> / <button data-drop-folder={pieces.slice(0,index+1).join('/')} onDragOver={allowDrop} onDrop={e=>receive(e,pieces.slice(0,index+1).join('/'))} onClick={()=>void up(pieces.slice(0,index+1).join('/'))}>{piece}</button></span>)}</nav><div><input ref={fileInput} type="file" multiple hidden aria-label={uiText("Choose local files to upload")} onChange={e=>{const files=[...(e.target.files??[])];e.target.value='';setError('');void uploadFiles(files,{...scope,path:folder||'.'}).then(()=>refresh()).catch(e=>setError(e.message))}}/>{!shared&&!readOnly&&importButton}{revealAvailable&&<button className="explorer-action" title={uiText('Open in Finder')} aria-label={uiText('Open current folder in Finder')} onClick={()=>{setError('');void revealFile({...scope,path:folder||'.'}).catch(error=>setError(error.message))}}><Icon name="folder-opened"/></button>}<button disabled={readOnly} className="explorer-action" title={uiText("New folder")} aria-label={employee?uiText("New folder"):uiText("＋ Folder")} onClick={()=>beginCreate('folder')}><Icon name="new-folder"/></button><button disabled={readOnly} className="explorer-action" title={uiText("New file")} aria-label={employee?uiText("New file"):uiText("＋ File")} onClick={()=>beginCreate('file')}><Icon name="new-file"/></button><button className="explorer-action" title={uiText("Hidden files")} aria-label={uiText("Hidden files")} onClick={()=>setHidden(!hidden)} aria-pressed={hidden}><Icon name="eye"/></button><button onClick={()=>void refresh().catch(e=>setLoadError(e.message))} aria-label={uiText("Refresh directory")}><Icon name="refresh"/></button>{employee&&<button className="explorer-action" title={uiText('Collapse all folders')} aria-label={uiText('Collapse all folders')} onClick={()=>{setExpanded(new Set(['']));setFolder('')}}><Icon name="collapse-all"/></button>}{shared&&!readOnly&&importButton}</div></div>

    {(error||loadError)&&<div className="workspace-error" role="alert">{error||loadError}</div>}
    <div className="file-split"><div className="file-list" role={employee?'tree':'list'} tabIndex={treeInert?-1:0} inert={treeInert||undefined} aria-hidden={treeInert||undefined} data-drop-folder={folder||'.'} data-drop-active={dropActive||undefined} onDragOver={e=>{if(hasFileDrop(e.dataTransfer)){allowDrop(e);setDropActive(true)}}} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDropActive(false)}} onDragEnd={()=>setDropActive(false)} onDrop={e=>receive(e,folder)} aria-label={shared?uiText("Shared files"):uiText("Project files")}>
      {!create&&!error&&!loadError&&!(employee?branches['']:entries)?.length&&<p className="file-empty">{shared?<>{uiText("Drop files or folders to save them on this host.")}<br/>{uiText("You can drag them into other workspaces from here.")}</>:<>{uiText("This folder is empty.")}<br/>{uiText("Create a file, or ask an employee to start working.")}</>}</p>}
      {rows(employee?(branches['']??[]):entries)}
    </div><div className="file-main-column"><div className="file-preview">{children&&<div className="workbench-tabs">{employee&&<button className="explorer-visibility" aria-label={uiText(sidebarHidden?'Show file sidebar':'Hide file sidebar')} title={uiText(sidebarHidden?'Show file sidebar':'Hide file sidebar')} aria-expanded={!sidebarHidden} onClick={()=>paneSetting({explorerCollapsed:!sidebarHidden})}><Icon name="layout-sidebar-left"/></button>}<div ref={tabs} className="workbench-tab-list" role="tablist" aria-label={uiText('Workspace tabs')} onKeyDown={event=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;const tabs=Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')),index=tabs.indexOf(event.target as HTMLButtonElement);if(index<0)return;event.preventDefault();const next=event.key==='Home'?0:event.key==='End'?tabs.length-1:(index+(event.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;tabs[next].click();tabs[next].focus()}}><button role="tab" aria-selected={!showFile||!document} tabIndex={!showFile||!document?0:-1} className={`workbench-tab ${!showFile||!document?'active':''}`} onClick={()=>setShowFile(false)}><Icon name="comment-discussion"/><span>{uiText("Conversations")}</span></button>{openTabs.map(tab=>{const isSelected=showFile&&document?.path===tab.path;const tabDirty=!readOnly&&!tab.document.binary&&tab.draft!==tab.document.content;return <div key={tab.path} className="workbench-file-tab" data-selected={isSelected}><button role="tab" aria-selected={isSelected} tabIndex={isSelected?0:-1} className={`workbench-tab ${isSelected?'active':''}`} title={tab.path} onClick={()=>activateTab(tab)}><Icon name={/\.(png|jpe?g|gif|webp|svg)$/i.test(tab.path)?'file-media':/\.md$/i.test(tab.path)?'markdown':'file-text'}/><span>{tab.name}</span>{tabDirty&&<i className="file-tab-dirty" aria-label={uiText('Unsaved changes')}/>}</button><button className="workbench-tab-close" aria-label={uiText('Close file {0}',[tab.name])} title={uiText('Save and close file')} disabled={saving||reading} onClick={()=>void closeTab(tab.path)}><Icon name="close"/></button></div>})}</div>{reading&&<span className="workbench-tab-loading" role="status" aria-label={uiText('Loading file…')}><span className="spinner"/></span>}</div>}{children&&<div className="conversation-chat" hidden={showFile&&!!document}>{children}</div>}{(!children||showFile)&&(document?<><header>{shared&&<button aria-label={uiText("Back to shared files")} onClick={()=>void save().then(()=>{latestPreview.current={document:null,draft:'',dirty:false,readOnly};setDocument(null);setSelected('')}).catch(e=>reportSaveFailure(e))}><Icon name="arrow-left"/></button>}<strong className="file-header-breadcrumb" title={document.path}>{headerSegments.length>0?headerSegments.map((seg,i)=><Fragment key={`${seg}-${i}`}>{i>0&&<span className="file-breadcrumb-sep" aria-hidden="true">/</span>}<span className={i===headerSegments.length-1?'file-breadcrumb-leaf':undefined}>{seg}</span></Fragment>):(document.name??document.path)}</strong><span className="file-header-actions">{isMarkdown&&<span className="file-mode-toggle" role="group" aria-label={uiText('Markdown view mode')}><button type="button" className={mdMode==='preview'?'active':undefined} aria-pressed={mdMode==='preview'} onClick={()=>setMdMode('preview')}>{uiText('Preview')}</button><button type="button" className={mdMode==='edit'?'active':undefined} aria-pressed={mdMode==='edit'} onClick={()=>setMdMode('edit')}>{uiText('Edit')}</button></span>}{!isBinaryOrImage&&<small className="file-save-state">{readOnly?uiText("Read only"):dirty?uiText("Unsaved changes"):uiText("All changes saved")}</small>}{openInEditor&&<button type="button" data-file-action="open-in-editor" title={openInEditorLabel} aria-label={openInEditorLabel} onClick={()=>triggerOpenInEditor(document.path)}>{openInEditorLabel}</button>}<button title={uiText("Discard unsaved changes and reload the file")} onClick={async()=>{const ticket=++fileRead.current;setReading(true);try{const data=await call(document.mimeType&&document.data?'image':'read',{path:document.path});if(ticket!==fileRead.current)return;const reloaded={...data,path:document.path,name:document.name};const reloadedDraft=data.content||'';latestPreview.current={document:reloaded,draft:reloadedDraft,dirty:false,readOnly};setDocument(reloaded);setDraftState(reloadedDraft);upsertTab(reloaded,reloadedDraft);setError('')}catch(e){if(ticket===fileRead.current)setError((e as Error).message)}finally{if(ticket===fileRead.current)setReading(false)}}}>{uiText("Reload file")}</button>{!isBinaryOrImage&&!readOnly&&<button disabled={!dirty||saving||reading} onClick={()=>void save().catch(e=>reportSaveFailure(e))}>{saving?uiText("Saving…"):uiText("Save file")}</button>}</span></header>{document.mimeType&&document.data?<img className="file-preview-image" alt={document.path} src={`data:${document.mimeType};base64,${document.data}`} {...imageDragAttrs({name:document.name??document.path.split(/[\\/]/).at(-1)??'image',location:{...scope,path:document.path}})}/>:document.binary?<div className="file-empty">{uiText("Text preview is not available for this file.")}<br/>{document.bytes.toLocaleString()}  {uiText("bytes · The file stays in its original directory.")}</div>:isMarkdown&&mdMode==='preview'?<div className="file-markdown-preview"><RichMessageText text={draft}/></div>:<textarea readOnly={readOnly||reading||saving} aria-busy={reading||saving||undefined} aria-label={uiText("File content")} autoFocus={shared} placeholder={shared?uiText("Enter text here…"):undefined} spellCheck={false} value={draft} onChange={e=>setDraft(e.target.value)} onKeyDown={e=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='s'){e.preventDefault();void save().catch(e=>reportSaveFailure(e))}}}/>}</>:conversation?<section className="shared-file-overview"><header><span><Icon name="files"/></span><div><h3>{uiText('Shared files')}</h3><p>{uiText('Open a file to preview or edit. Upload changes for everyone to use.')}</p></div><b>{uiText('{0} files',[entries.filter(entry=>!entry.directory).length])}</b></header><div className="shared-file-cards">{entries.filter(entry=>!entry.directory).map(entry=><button key={entry.path} aria-label={uiText('Open shared file {0}',[entry.name])} onClick={()=>void open(entry)}><Icon name={/\.(png|jpg|jpeg|gif|webp)$/i.test(entry.name)?'file-media':'file-text'}/><strong>{entry.name}</strong><small>{entry.bytes<1024?uiText('{0} B',[entry.bytes]):uiText('{0} KB',[Math.round(entry.bytes/1024)])}</small><Icon name="arrow-up-right"/></button>)}{!entries.some(entry=>!entry.directory)&&<p>{uiText('Drop files or folders to save them on this host.')}</p>}</div>{entries.some(entry=>entry.directory)&&<><h4>{uiText('Folder')}</h4><div className="shared-folder-cards">{entries.filter(entry=>entry.directory).map(entry=><button key={entry.path} onClick={()=>void open(entry)}><Icon name="folder"/><span>{entry.name}</span><Icon name="chevron-right"/></button>)}</div></>}</section>:<div className="file-empty"><span className="file-empty-icon">▰</span><h3>{uiText("Build your next idea.")}</h3><p>{uiText("This is your project folder.")}<br/>{uiText("Choose a file to edit, or open an employee’s conversation.")}</p></div>)}</div>{bottomPanel}</div></div>
    {rowMenu&&createPortal(<div className="file-row-menu" role="menu" style={{top:rowMenu.top,left:rowMenu.left}}>
      {openInEditor&&!rowMenu.entry.directory&&<button type="button" role="menuitem" data-file-action="open-in-editor" onClick={()=>{const target=rowMenu.entry;setRowMenu(null);triggerOpenInEditor(target.path)}}><Icon name="file-code"/><span>{openInEditorLabel}</span></button>}
      {revealAvailable&&<button type="button" role="menuitem" onClick={()=>{const target=rowMenu.entry;setRowMenu(null);setError('');void revealFile({...scope,path:target.path}).catch(error=>setError(error.message))}}><Icon name="folder-opened"/><span>{uiText('Open in Finder')}</span></button>}
      {!rowMenu.entry.directory&&!rowMenu.entry.symlink&&<button type="button" role="menuitem" onClick={()=>{const target=rowMenu.entry;setRowMenu(null);setError('');void downloadFile({...scope,path:target.path}).catch(error=>setError(error.message))}}><Icon name="cloud-download"/><span>{uiText('Download file')}</span></button>}
      <button type="button" role="menuitem" disabled={locked(rowMenu.entry)} onClick={()=>{const target=rowMenu.entry;setRowMenu(null);setCreate({kind:'rename',path:target.path});setName(target.name)}}><Icon name="edit"/><span>{uiText('Rename')}</span></button>
      <button type="button" role="menuitem" className="danger" disabled={locked(rowMenu.entry)} onClick={()=>{const target=rowMenu.entry;setRowMenu(null);deleteEntry(target)}}><Icon name="trash"/><span>{uiText('Delete')}</span></button>
    </div>,rowMenuPortal)}
  </div>
}
