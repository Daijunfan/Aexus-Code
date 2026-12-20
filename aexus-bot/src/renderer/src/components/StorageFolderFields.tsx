import {useEffect,useMemo,useState} from 'react'
import {normalizeFolderSlug} from '../../../shared/directory-names'
import type {MigrationEntityKind} from '../../../shared/storage-migration'
import type {StorageFolderInput} from '../../../shared/storage-folder'
import {RemoteConnectionFields} from '../office/RemoteConnectionFields'
import {api} from '../api'
import {translate as t,useI18n} from '../i18n'
import {Icon} from './Icon'
import {useCatalog} from './useCatalog'
import type {CloudHost} from '../../../shared/remote'
import '../styles/shared-files.css'
import '../styles/storage-migration.css'

const containerSubdir=(kind:MigrationEntityKind)=>kind==='group'?'groups':kind==='bot-channel'?'bot-channels':kind==='channel'?'channels':''
const normalizeDir=(value?:string)=>(value??'').trim().replace(/[\\/]+$/,'')

/** A location and a folder label are separate choices, shared by group, bot-channel and channel creation. */
export function StorageFolderFields({value,onChange,name,location,localDefault='',entityKind='group',disabled=false}:{value:StorageFolderInput;onChange:(next:StorageFolderInput)=>void;name:string;location?:'local'|'remote';localDefault?:string;entityKind?:MigrationEntityKind;disabled?:boolean}){
 useI18n()
 const [cloud,setCloud]=useState(!!value.hostId),[error,setError]=useState(''),[unifiedRoot,setUnifiedRoot]=useState(''),[suggested,setSuggested]=useState('')
 const remote=location?location==='remote':cloud
 const fallbackSlug=entityKind==='group'?'group':entityKind==='employee'?'employee':'channel'
 const autoSlug=useMemo(()=>normalizeFolderSlug(name.trim()||fallbackSlug,fallbackSlug,64),[name,fallbackSlug])
 const customFolder=(value.folderName??'').trim()
 const {value:hosts}=useCatalog<CloudHost>('host.list',remote,event=>event.channel==='store:changed'||event.channel==='hosts:changed')
 const selectedHost=hosts.find(host=>host.id===value.hostId)
 const isCustomRemoteParent=remote&&Boolean(value.directory?.trim())&&(!selectedHost?.defaultDirectory||normalizeDir(value.directory)!==normalizeDir(selectedHost.defaultDirectory))
 useEffect(()=>{if(localDefault)return;let alive=true;void api.call<{workspacesRoot?:string}>('status').then(info=>{if(alive&&info.workspacesRoot)setUnifiedRoot(info.workspacesRoot)}).catch(()=>{});return()=>{alive=false}},[localDefault])
 useEffect(()=>{if(!remote||!value.hostId||value.directory)return;if(selectedHost)onChange({...value,directory:selectedHost.defaultDirectory})},[remote,value.hostId,value.directory,selectedHost])
 useEffect(()=>{
  if(value.mode==='bind'){setSuggested(value.directory??'');return}
  if(remote&&!value.hostId){setSuggested('');return}
  let alive=true
  void api.call<{path:string}>('workspace.suggest',{
   title:name.trim()||fallbackSlug,
   entityKind,
   ...(customFolder?{folderName:customFolder}:{}),
   ...(remote&&value.hostId?{hostId:value.hostId,...(isCustomRemoteParent?{remoteDir:value.directory!.trim()}:{})}:value.directory?.trim()?{path:value.directory.trim()}:{}),
   directoryMode:'default',
  }).then(result=>{if(alive&&result?.path)setSuggested(result.path)}).catch(()=>{if(alive)setSuggested('')})
  return()=>{alive=false}
 },[name,fallbackSlug,entityKind,customFolder,remote,isCustomRemoteParent,value.hostId,value.directory,value.mode])
 const separator=remote&&selectedHost?.os==='windows'||!remote&&api.platform==='windows'?'\\':'/'
 const subdir=containerSubdir(entityKind)
 const rootBase=(value.directory||(remote?selectedHost?.defaultDirectory:localDefault||unifiedRoot)||t('Default application storage')).replace(/[\\/]+$/,'')
 const useSubdir=Boolean(subdir)&&(!value.directory?.trim()||(remote&&Boolean(selectedHost?.defaultDirectory)&&normalizeDir(value.directory)===normalizeDir(selectedHost?.defaultDirectory)))
 const fallbackPreview=value.mode==='bind'?value.directory:[rootBase,...(useSubdir?[subdir]:[]),customFolder||autoSlug].filter(Boolean).join(separator)
 const preview=value.mode==='bind'?value.directory:(suggested||fallbackPreview)
 return <fieldset className="storage-folder-fields" disabled={disabled}><legend><Icon name="folder-opened"/>{t('Storage folder')}</legend>
  {!location&&<div className="directory-mode-options" role="group" aria-label={t('Storage location')}><button type="button" aria-pressed={!remote} onClick={()=>{setCloud(false);onChange({mode:value.mode,folderName:value.folderName})}}><Icon name="device-desktop"/>{t('Core host')}</button><button type="button" aria-pressed={remote} onClick={()=>{setCloud(true);onChange({mode:value.mode,folderName:value.folderName,hostId:''})}}><Icon name="server"/>{t('Cloud host')}</button></div>}
  <div className="directory-mode-options" role="group" aria-label={t('Storage folder mode')}><button type="button" aria-pressed={value.mode==='create'} onClick={()=>onChange({...value,mode:'create'})}>{t('Create a new folder')}</button><button type="button" aria-pressed={value.mode==='bind'} onClick={()=>onChange({...value,mode:'bind'})}>{t('Use an existing folder')}</button></div>
  {remote?<RemoteConnectionFields directoryLabel={value.mode==='create'?'Parent folder':'Existing folder'} value={{mode:'cloud',hostId:value.hostId,directory:value.directory}} onChange={next=>onChange({...value,hostId:next.hostId,directory:next.directory})}/>:<label>{t(value.mode==='create'?'Parent folder':'Existing folder')}<div className="folder-input"><input name="storage-directory" aria-label={t(value.mode==='create'?'Parent folder':'Existing folder')} value={value.directory??''} placeholder={localDefault||unifiedRoot||t('Default application storage')} onChange={event=>onChange({...value,directory:event.target.value||undefined})}/><button type="button" onClick={()=>{setError('');void api.call<{path:string|null}>('workspace.choose',{path:value.directory||localDefault||unifiedRoot}).then(result=>{if(result.path)onChange({...value,directory:result.path})}).catch(cause=>setError(cause.message))}}>{t('Browse')}</button></div></label>}
  {value.mode==='create'&&<label>{t('Folder name (optional)')}<input name="storage-folder-name" aria-label={t('Folder name')} value={value.folderName??''} placeholder={autoSlug} maxLength={120} onChange={event=>onChange({...value,folderName:event.target.value||undefined})}/></label>}
  <output className="storage-folder-preview" data-storage-path-preview="true" title={preview}><Icon name={remote?'server':'folder'}/><code>{preview||t('Choose a storage folder')}</code>{value.mode==='create'&&!customFolder&&<span className="storage-picker-slug-pill">{t('Auto English slug · no spaces')}</span>}</output>{error&&<p role="alert">{error}</p>}
 </fieldset>
}
