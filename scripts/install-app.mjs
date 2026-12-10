#!/usr/bin/env node
// Never replace an ASAR at a path still used by an Electron process: archive offsets are cached.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
const require=createRequire(import.meta.url),asar=require('@electron/asar')
const bundleId='com.aexusbot.app'
const acceptedLegacyBundleIds=new Set(['com.'+'agents'+'company.app'])
const isOwnBundle=id=>id===bundleId||acceptedLegacyBundleIds.has(id)
const plist=(app,key)=>execFileSync('/usr/libexec/PlistBuddy',['-c','Print :'+key,path.join(app,'Contents/Info.plist')],{encoding:'utf8'}).trim()
export function runningAppPids(target) {
  return execFileSync('/bin/ps',['-axo','pid=,command='],{encoding:'utf8'})
    .split('\n')
    .map(line=>{
      const match=line.trim().match(/^(\d+)\s+(.*)$/)
      if(!match)return null
      const [,pid,cmd]=match
      return cmd.trim().startsWith(target+'/Contents/')?Number(pid):null
    })
    .filter(pid=>Number.isInteger(pid)&&pid>0&&pid!==process.pid)
}
export function runningApp(target) {
  return execFileSync('/bin/ps',['-axo','command='],{encoding:'utf8'}).split('\n').filter(line=>line.trim().startsWith(target+'/Contents/'))
}
function sleepSync(ms){
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)
}
export function stopRunningApps(apps,graceMs=2500){
  if(process.platform==='darwin'&&typeof process.getuid==='function'){
    try{execFileSync('/bin/launchctl',['bootout',`gui/${process.getuid()}/com.aexusbot.app.background`],{stdio:'ignore',timeout:4000})}catch{}
  }
  const unique=[...new Set(apps)]
  let pids=[...new Set(unique.flatMap(app=>runningAppPids(app)))]
  if(!pids.length)return []
  for(const pid of pids){try{process.kill(pid,'SIGTERM')}catch{}}
  const deadline=Date.now()+graceMs
  while(Date.now()<deadline){
    if(!unique.some(app=>runningAppPids(app).length))return pids
    sleepSync(100)
  }
  const stubborn=[...new Set(unique.flatMap(app=>runningAppPids(app)))]
  for(const pid of stubborn){try{process.kill(pid,'SIGKILL')}catch{}}
  const hardDeadline=Date.now()+2000
  while(Date.now()<hardDeadline&&unique.some(app=>runningAppPids(app).length))sleepSync(80)
  return pids
}
export function installApp({source,target='/Applications/Aexus Bot.app',home=process.env.AEXUS_BOT_HOME||(fs.existsSync(path.join(os.homedir(),'AgentsCompany'))?path.join(os.homedir(),'AgentsCompany'):path.join(os.homedir(),'.aexus-bot')),force=false}) {
  source=path.resolve(source);target=path.resolve(target)
  const sourceReal=fs.realpathSync(source),targetReal=fs.existsSync(target)?fs.realpathSync(target):target
  if(sourceReal===targetReal||sourceReal.startsWith(targetReal+path.sep)||targetReal.startsWith(sourceReal+path.sep))throw new Error('Source and target must differ and cannot contain one another')
  const backups=path.join(home,'backups')
  const historical=fs.existsSync(backups)?fs.readdirSync(backups,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&/\.(app|backup)$/.test(entry.name)).map(entry=>path.join(backups,entry.name)).filter(app=>fs.existsSync(path.join(app,'Contents/Info.plist'))&&isOwnBundle(plist(app,'CFBundleIdentifier'))):[]
  const legacyNames=path.basename(target)==='Aexus Bot.app'?['Avalon.app','Anexus.app','Agents'+' Company.app','Aexus.app']:path.basename(target)==='Avalon.app'?['Anexus.app','Agents'+' Company.app']:path.basename(target)==='Anexus.app'?['Agents'+' Company.app']:[]
  const legacies=legacyNames.map(name=>path.join(path.dirname(target),name))
  const replaced=[target,...legacies.filter(app=>app!==source)].filter(app=>fs.existsSync(app))
  const allBundles=[...new Set([source,target,...replaced,...historical])]
  const stopped=()=>{if(allBundles.some(app=>runningApp(app).length))throw new Error('Close Aexus Bot and legacy application versions before installing. Running applications cannot be replaced; no app files were changed.')}
  if(force)stopRunningApps(allBundles)
  stopped()
  if(plist(source,'CFBundleIdentifier')!==bundleId||replaced.some(app=>!isOwnBundle(plist(app,'CFBundleIdentifier'))))throw new Error('Unexpected application identity')
  const archive=path.join(source,'Contents/Resources/app.asar'),html=asar.extractFile(archive,'out/renderer/index.html').toString('utf8')
  if(!html.startsWith('<!doctype html>')||!html.includes('id="root"'))throw new Error('Invalid renderer HTML')
  for(const [,file] of html.matchAll(/(?:src|href)="\.\/([^"?#]+)"/g))if(!asar.extractFile(archive,'out/renderer/'+file).length)throw new Error('Empty renderer asset: '+file)
  const version=plist(source,'CFBundleShortVersionString'),stamp=Date.now().toString()
  const work=fs.mkdtempSync(path.join(path.dirname(target),'.Aexus-Bot-install-')),stage=path.join(work,'next'),moved=[]
  fs.mkdirSync(backups,{recursive:true})
  try {
    execFileSync('/usr/bin/ditto',[source,stage])
    if(!fs.readFileSync(path.join(stage,'Contents/Resources/app.asar')).equals(fs.readFileSync(archive)))throw new Error('Staged archive verification failed')
    if(force)stopRunningApps(allBundles)
    stopped()
    const data=path.join(home,'sessions.json')
    if(fs.existsSync(data))fs.copyFileSync(data,path.join(backups,'before-'+version+'-'+stamp+'.json'))
    const schedules=path.join(home,'schedules.json')
    if(fs.existsSync(schedules))fs.copyFileSync(schedules,path.join(backups,'schedules-before-'+version+'-'+stamp+'.json'))
    let installed=false
    try{
      // Old bundles exist only during this transaction, for failed-install rollback.
      for(const app of replaced){const backup=path.join(work,path.basename(app));fs.renameSync(app,backup);moved.push({app,backup})}
      fs.renameSync(stage,target)
      installed=true
      if(path.dirname(target)==='/Applications')execFileSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',['-f',target])
    }catch(error){if(installed)fs.rmSync(target,{recursive:true,force:true});for(const {app,backup} of moved.reverse())fs.renameSync(backup,app);throw error}
    for(const {backup} of moved)fs.rmSync(backup,{recursive:true,force:true})
    // A successful install consumes its candidate too; retaining it registers a second App.
    for(const app of new Set([source,...historical])){
      if(path.dirname(target)==='/Applications'){
        try{execFileSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',['-u',app],{stdio:'ignore'})}catch{}
      }
      fs.rmSync(app,{recursive:true,force:true})
    }
    // Clean up all leftover build/compile/release outputs on real /Applications installs
    // so no stale compiled bundles, out/ artifacts, or extra .app copies remain on disk.
    const repoRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')
    const releaseDir=path.join(repoRoot,'release')
    if(path.dirname(target)==='/Applications'&&source.startsWith(releaseDir+path.sep)){
      for(const tempDir of [
        releaseDir,
        path.join(repoRoot,'out'),
        path.join(repoRoot,'dist'),
        path.join(repoRoot,'build','cli'),
        path.join(repoRoot,'build','plugins'),
        path.join(repoRoot,'artifacts','cache'),
      ]){
        fs.rmSync(tempDir,{recursive:true,force:true})
      }
    }
    return {version,target,backup:null,legacyBackup:null}
  }finally{
    fs.rmSync(stage,{recursive:true,force:true})
    if(!moved.some(({backup})=>fs.existsSync(backup)))fs.rmSync(work,{recursive:true,force:true})
  }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2),value=key=>args[args.indexOf(key)+1]
  try{if(!args.includes('--source'))throw new Error('Usage: npm run install:mac -- --source "/path/Aexus Bot.app" [--target "/path/Aexus Bot.app"] [--force]');console.log(JSON.stringify(installApp({source:value('--source'),target:args.includes('--target')?value('--target'):undefined,force:args.includes('--force')}),null,2))}
  catch(error){console.error(error.message);process.exitCode=1}
}
