import {DEMON_AVATARS} from '../shared/demon-slayer-avatars'
import {KARA_AVATARS} from '../shared/garden-of-sinners-avatars'
import {ANIME_COLLECTION,ANIME_COLLECTION_EDITION,AVATAR_CATALOG,displayAvatar,distributePortraits,enabledAvatarIds,listAvatars,type AvatarCatalogState} from '../shared/avatars'
import {AVATARS,DEFAULT_AVATAR,SELECTABLE_AVATARS,isAnimeAvatar,currentAvatar,type AvatarKind} from '../shared/office'
import {readStoreReadOnly,transactStore,STORE_NO_WRITE} from './store'

export const activeAvatarIds=()=>enabledAvatarIds(readStoreReadOnly().avatarCatalog)
export function migrateAvatarCollection(){
 transactStore(store=>{
  const catalog=store.avatarCatalog
  const validEnabled=(ids?:AvatarKind[])=>{const filtered=(ids??[]).filter(id=>AVATARS.includes(id));return filtered.length?filtered:[...SELECTABLE_AVATARS]}
  if(catalog?.collection===ANIME_COLLECTION){
   const cleanedEnabled=validEnabled(catalog.enabled)
   const enabledChanged=cleanedEnabled.length!==catalog.enabled.length
   const hasStaleSession=store.sessions.some(employee=>!employee.deleting&&employee.avatar&&!AVATARS.includes(employee.avatar))
   const hasStaleTemplate=Boolean(store.lastEmployeeTemplate?.avatar&&!AVATARS.includes(store.lastEmployeeTemplate.avatar))
   if(catalog.edition===ANIME_COLLECTION_EDITION&&!enabledChanged&&!hasStaleSession&&!hasStaleTemplate)return STORE_NO_WRITE
   const added=catalog.edition===ANIME_COLLECTION_EDITION?[]:catalog.edition===2?KARA_AVATARS:[...DEMON_AVATARS,...KARA_AVATARS]
   const enabled=[...new Set([...cleanedEnabled,...added])]
   if(hasStaleSession){
    const next=distributePortraits(enabled,store.sessions.filter(employee=>!employee.deleting&&employee.avatar&&AVATARS.includes(employee.avatar)).map(employee=>employee.avatar))
    for(const employee of store.sessions)if(!employee.deleting&&employee.avatar&&!AVATARS.includes(employee.avatar))employee.avatar=next()
   }
   if(hasStaleTemplate&&store.lastEmployeeTemplate)store.lastEmployeeTemplate.avatar=DEFAULT_AVATAR
   store.avatarCatalog={...catalog,enabled,edition:ANIME_COLLECTION_EDITION,revision:catalog.revision+1}
   return true
  }
  const enabled=[...SELECTABLE_AVATARS]
  const next=distributePortraits(enabled,store.sessions.filter(employee=>!employee.deleting).map(employee=>employee.avatar))
  for(const employee of store.sessions){
   if(!employee.deleting&&!isAnimeAvatar(employee.avatar))employee.avatar=next()
  }
  const template=store.lastEmployeeTemplate
  if(template?.avatar&&!isAnimeAvatar(template.avatar))template.avatar=DEFAULT_AVATAR
  store.avatarCatalog={enabled,revision:(catalog?.revision??0)+1,collection:ANIME_COLLECTION,edition:ANIME_COLLECTION_EDITION}
  return true
 })
}

export function avatarCatalog(args:{id?:string;query?:string;style?:string;status?:string;all?:boolean}={}){
 if(args.id&&!AVATARS.includes(args.id as AvatarKind))return []
 const store=readStoreReadOnly(),enabled=enabledAvatarIds(store.avatarCatalog),revision=store.avatarCatalog?.revision??0
 const status=args.status??(args.all?'all':'active')
 if(!['active','archived','all'].includes(status))throw Error('status must be active, archived or all')
 const assigned=new Map<string,number>(),usage=new Map<string,number>()
 for(const avatar of store.sessions.filter(c=>!c.deleting).map(c=>c.avatar??DEFAULT_AVATAR)){
  const id=currentAvatar(avatar),display=displayAvatar(avatar,enabled);assigned.set(id,(assigned.get(id)??0)+1);usage.set(display,(usage.get(display)??0)+1)
 }
 return listAvatars({query:args.query,style:args.style,all:true,enabled}).filter(item=>(!args.id||item.id===currentAvatar(args.id as AvatarKind))&&(status==='all'||enabled.includes(item.id)===(status==='active'))).map(item=>({...item,enabled:item.selectable,status:item.selectable?'active':'archived',displayId:displayAvatar(item.id,enabled),assignedCount:assigned.get(item.id)??0,usageCount:usage.get(item.id)??0,inUse:!!usage.get(item.id),revision}))
}
export function getAvatar(id:string){
 if(!id)throw Error('Character ID is required; discover IDs with avatar.list')
 const item=avatarCatalog({id,status:'all'})[0]
 if(!item)throw Error('Unknown character; discover current IDs with avatar.list --all')
 return item
}
export function updateAvatar(args:{id:string;enabled:boolean;expectedRevision?:number}){
 if(typeof args.enabled!=='boolean')throw Error('enabled must be true or false')
 const item=AVATARS.includes(args.id as AvatarKind)&&AVATAR_CATALOG.find(item=>item.id===currentAvatar(args.id as AvatarKind))
 if(!item)throw Error('Unknown character; discover current IDs with avatar.list --all')
 transactStore(store=>{
  const before=enabledAvatarIds(store.avatarCatalog),revision=store.avatarCatalog?.revision??0
  if(args.expectedRevision!==undefined&&args.expectedRevision!==revision)throw Error('Character catalog changed; read avatar.get and retry with its revision')
  if(before.includes(item.id)===args.enabled)return STORE_NO_WRITE
  const enabled=args.enabled?[...before,item.id]:before.filter(id=>id!==item.id)
  if(!enabled.length)throw Error('Keep at least one enabled character; enable its replacement before archiving this one')
  store.avatarCatalog={revision:revision+1,enabled,collection:ANIME_COLLECTION,edition:ANIME_COLLECTION_EDITION} satisfies AvatarCatalogState
  return true
 })
 return getAvatar(item.id)
}
