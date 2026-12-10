import path from 'node:path'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import spawn from 'cross-spawn'
const root=path.resolve(import.meta.dirname,'..'),development=process.argv.includes('--development'),directory=process.argv.includes('--dir')
const platform=process.argv.includes('--win')?'win':process.argv.includes('--linux')?'linux':process.argv.includes('--mac')?'mac':process.platform==='darwin'?'mac':process.platform==='win32'?'win':'linux'
function run(command,args,env={}){const result=spawn.sync(command,args,{cwd:root,stdio:'inherit',env:{...process.env,...env}});if(result.error)throw result.error;if(result.status!==0)process.exit(result.status??1)}
function sleepSync(ms){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)}
const MACHO_MAGICS=new Set([0xfeedface,0xcefaedfe,0xfeedfacf,0xcffaedfe,0xcafebabe,0xbebafeca])
function isMachOFile(filePath){
  let fd
  try{
    fd=fs.openSync(filePath,'r')
    const buf=Buffer.alloc(4)
    const n=fs.readSync(fd,buf,0,4,0)
    if(n<4)return false
    return MACHO_MAGICS.has(buf.readUInt32BE(0))||MACHO_MAGICS.has(buf.readUInt32LE(0))
  }catch{return false}finally{if(fd!==undefined)try{fs.closeSync(fd)}catch{}}
}
// Surgical Mach-O-only sequential ad-hoc signer: avoids @electron/osx-sign signing 400+ non-Mach-O
// assets (app.asar, images, .pak) which triggers macOS syspolicyd process storms and desktop freezes.
function signMacAppSafely(appPath,entitlementsPath){
  const contentsDir=path.join(appPath,'Contents')
  const targets=[]
  const walk=(dir)=>{
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      if(entry.isSymbolicLink())continue
      const full=path.join(dir,entry.name)
      if(entry.isDirectory()){
        walk(full)
        if(full.endsWith('.framework')||full.endsWith('.app'))targets.push(full)
      }else if(entry.isFile()&&isMachOFile(full)){
        targets.push(full)
      }
    }
  }
  walk(contentsDir)
  // Sign deepest nested binaries/bundles first, strictly sequentially with gentle pacing for syspolicyd.
  targets.sort((a,b)=>b.split(path.sep).length-a.split(path.sep).length)
  for(const target of targets){
    execFileSync('/usr/bin/codesign',['--force','--sign','-','--timestamp=none',target],{stdio:'pipe'})
    sleepSync(25)
  }
  const appSignArgs=['--force','--sign','-','--timestamp=none']
  if(entitlementsPath&&fs.existsSync(entitlementsPath))appSignArgs.push('--entitlements',entitlementsPath)
  appSignArgs.push(appPath)
  execFileSync('/usr/bin/codesign',appSignArgs,{stdio:'pipe'})
  execFileSync('/usr/bin/codesign',['--verify',appPath],{stdio:'pipe'})
  console.log(`Signed ${targets.length + 1} Mach-O binaries/bundles sequentially (0 non-Mach-O assets touched)`)
}
const nativePlatform=process.platform==='darwin'?'mac':process.platform==='win32'?'win':'linux'
if(platform!==nativePlatform)throw Error('Build the desktop package on its target OS so native engine and terminal dependencies match; use the platform CI runner.')
// Clean any leftover release directory from prior builds before creating fresh artifacts.
fs.rmSync(path.join(root,'release'),{recursive:true,force:true})
run(process.execPath,['scripts/release-check.mjs',...(development?['--technical']:[])])
const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'))
const review=JSON.parse(fs.readFileSync(path.join(root,'licenses/release-review.json'),'utf8'))
fs.mkdirSync(path.join(root,'build'),{recursive:true})
fs.writeFileSync(path.join(root,'build/DISTRIBUTION.json'),JSON.stringify({version:pkg.version,platform:process.platform,arch:process.arch,candidate:development,plugins:JSON.parse(fs.readFileSync(path.join(root,'plugins.lock.json'),'utf8')).plugins,pendingReviews:review.reviews.filter(item=>item.status!=='approved').map(item=>item.id)},null,2)+'\n')
run(process.execPath,['scripts/build-icon.mjs'])
run(process.execPath,['scripts/build-avatar-portraits.mjs'])
// A private candidate bypasses only pending redistribution reviews, not portability.
run(process.execPath,['scripts/build-plugins.mjs','--release'])
run('npx',['--no-install','electron-vite','build'],{AEXUS_BOT_RELEASE:'1'})
// Do not ship a developer-specific global CLI wrapper; regenerate a portable one.
fs.mkdirSync(path.join(root,'build/cli'),{recursive:true})
const cliRoot=path.join(root,'build/cli')
for(const name of ['agents','agents.cmd','aexus-bot','aexus-bot.cmd','avalon','avalon.cmd','anexus','anexus.cmd'])fs.rmSync(path.join(cliRoot,name),{force:true})
if(platform==='win'){
  for(const name of ['agents.cmd','aexus-bot.cmd','avalon.cmd','anexus.cmd'])fs.writeFileSync(path.join(cliRoot,name),'@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"%~dp0..\\..\\Avalon.exe" "%~dp0..\\app.asar\\bin\\agents" %*\r\n'.replace('Avalon.exe',pkg.productName+'.exe'))
}else{
  const program=platform==='mac'?'$ROOT/MacOS/'+pkg.productName:'$ROOT/aexus-bot'
  const script=platform==='mac'?'$ROOT/Resources/app.asar/bin/agents':'$ROOT/resources/app.asar/bin/agents'
  const cli=`#!/bin/sh\nROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"\nexec env ELECTRON_RUN_AS_NODE=1 "${program}" "${script}" "$@"\n`
  for(const name of ['agents','aexus-bot','avalon','anexus'])fs.writeFileSync(path.join(cliRoot,name),cli,{mode:0o755})
}
const nativeOptions=[]
// Skip @electron/osx-sign on local macOS dev builds and run our surgical Mach-O-only sequential signer below.
if(platform==='mac'&&development)nativeOptions.push('--config.mac.identity=null')
if(platform==='win'){
  // node-pty 1.1 uses N-API prebuilds. Verify the actual Electron runtime before
  // skipping the redundant rebuild; a missing or incompatible module stops packaging.
  run(path.join(root,'node_modules/electron/dist/electron.exe'),[path.join(root,'scripts/check-desktop-native.cjs')],{ELECTRON_RUN_AS_NODE:'1'})
  nativeOptions.push('--config.npmRebuild=false')
}
// Packaging never publishes implicitly when CI is set; publication is a separate action.
if(platform==='mac'&&development){
  // Stage unpacked .app first, run our surgical Mach-O-only sequential ad-hoc signer, then
  // package the already-signed .app into .dmg/.zip (when not --dir) so Apple Silicon never
  // receives unsigned Mach-O binaries inside the installer.
  run('npx',['--no-install','electron-builder','--mac','--publish','never',...nativeOptions,'--dir'])
  const appName=pkg.productName+'.app'
  const archDir=path.join(root,'release',process.arch==='arm64'?'mac-arm64':'mac')
  const builtApp=path.join(archDir,appName)
  if(fs.existsSync(builtApp)){
    signMacAppSafely(builtApp,path.join(root,'build/entitlements.mac.plist'))
  }
  if(!directory&&fs.existsSync(builtApp)){
    run('npx',['--no-install','electron-builder','--mac','--publish','never',...nativeOptions,'--prepackaged',builtApp])
    fs.rmSync(archDir,{recursive:true,force:true})
  }
}else{
  run('npx',['--no-install','electron-builder','--'+platform,'--publish','never',...nativeOptions,...(directory?['--dir']:[])])
}
