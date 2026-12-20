// Real local/remote migration protocol; explicitly selected group storage stays in place.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import {fixtureCore} from './fixtures/headless-core.mjs'
import {localTunnel} from './fixtures/local-tunnel.mjs'
const fixtureOS=process.platform==='win32'?'windows':process.platform==='darwin'?'macos':'linux',contains=(base,file)=>file===base||file.startsWith(base+path.sep)
const root=process.cwd(),temp=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ac-bound-naming-'))),shared=path.join(temp,'shared'),localParent=path.join(shared,'用户父目录'),local=path.join(localParent,'自定群文件'),remoteRoot=path.join(temp,'云端项目'),remote=path.join(remoteRoot,'自定云群文件')
for(const directory of [local,remote,path.join(shared,'可整理资料'),path.join(remoteRoot,'可整理资料')])fs.mkdirSync(directory,{recursive:true})
fs.writeFileSync(path.join(local,'原始.txt'),'Local original');fs.writeFileSync(path.join(remote,'原始.txt'),'Remote original');const foreign=JSON.stringify({owner:'An unrelated parent application',preserve:true});fs.writeFileSync(path.join(localParent,'workspace.json'),foreign);fs.writeFileSync(path.join(shared,'可整理资料','keep.txt'),'Unrelated local bytes');fs.writeFileSync(path.join(remoteRoot,'可整理资料','keep.txt'),'Unrelated remote bytes')
const home=path.join(temp,'home'),privateDir=path.join(home,'无关私人目录'),remotePrivate=path.join(remoteRoot,'未绑定资料')
for(const dir of [privateDir,remotePrivate])fs.mkdirSync(dir,{recursive:true})
const f=await fixtureCore({HOME:home,USERPROFILE:home,AEXUS_BOT_SHARED_DIR:shared,AEXUS_BOT_TUNNEL_DIR:localTunnel(path.join(temp,'tunnel'),root)}),rpc=async(cmd,args={},token=null)=>{const value=await f.request(token,cmd,args);assert.ok(value.ok,cmd+': '+value.error);return value.data}
try{
 const employee=await f.create('Member'),token=await f.token(employee.id),host=await rpc('host.create',{name:'Fixture host',host:'fixture',os:fixtureOS,defaultDirectory:remoteRoot})
 const editor=await f.cli('card','create','--title','Remote editor','--engine','codex','--host-id',host.id,'--remote-dir',remoteRoot,'--folder-name','remote-editor')
 assert.ok(contains(remoteRoot,editor.cwd)&&editor.cwd!==remoteRoot)
 const managed=path.join(editor.cwd,'待整理资料')
 fs.mkdirSync(managed,{recursive:true});fs.writeFileSync(path.join(managed,'keep.txt'),'Remote work')
 const localGroup=await rpc('chat.create',{name:'Local visible group',members:[employee.id],storage:{mode:'bind',directory:local}}),remoteGroup=await rpc('chat.create',{name:'Cloud visible group',members:[employee.id],storage:{mode:'bind',hostId:host.id,directory:remote}})
 assert.equal((await f.request(token,'assets.naming',{})).ok,false)
 const preview=await f.cli('assets','naming')
 assert.ok(!preview.local.some(item=>contains(item.from,privateDir)),'a host home is not a workspace')
 assert.ok(!preview.remote.some(item=>item.renames.some(rename=>contains(rename.from,remotePrivate))),'a host default directory is not a workspace')
 assert.ok(!preview.local.some(item=>contains(item.from,local)),'A naming plan must not move a chosen local group location or its ancestors');assert.ok(preview.preserved?.some(item=>item.id==='group:'+localGroup.id));assert.ok(preview.preserved?.some(item=>item.id==='group:'+remoteGroup.id));assert.ok(preview.remote.every(item=>item.renames.every(rename=>!contains(rename.from,remote))))
 const applied=await f.cli('assets','naming','--id',preview.id,'--apply')
 assert.ok(!fs.lstatSync(privateDir).isSymbolicLink()&&!fs.lstatSync(remotePrivate).isSymbolicLink())
 assert.equal(fs.readFileSync(path.join(managed,'keep.txt'),'utf8'),'Remote work')
 assert.equal(applied.applied,true);assert.ok(!fs.lstatSync(local).isSymbolicLink());assert.ok(!fs.lstatSync(remote).isSymbolicLink());assert.equal(fs.readFileSync(path.join(localParent,'workspace.json'),'utf8'),foreign)
 for(const [group,location,text]of [[localGroup,local,'Local original'],[remoteGroup,remote,'Remote original']]){const workspace=await rpc('conversation.workspace',{conversation:'group:'+group.id});assert.equal(workspace.root,location);assert.equal(workspace.folderName,path.basename(location));assert.equal((await rpc('conversation.file',{conversation:'group:'+group.id,operation:'read',path:'原始.txt'},token)).content,text)}
 assert.equal(fs.readFileSync(path.join(shared,'可整理资料','keep.txt'),'utf8'),'Unrelated local bytes');assert.equal(fs.readFileSync(path.join(remoteRoot,'可整理资料','keep.txt'),'utf8'),'Unrelated remote bytes');assert.ok(applied.local.renamed>0);assert.ok(applied.remote.some(item=>item.renamed>0))
 console.log('PASS local/cloud chosen group locations, ancestor paths, original bytes, membership access and unrelated parent metadata survive directory naming; explicit local and cloud workspaces migrate without touching unrelated host files')
 const another=await rpc('assets.naming');await rpc('host.update',{id:host.id,patch:{name:'Changed host configuration'}});assert.equal((await f.request(null,'assets.naming',{id:another.id,apply:true})).ok,false,'A host configuration change invalidates its old migration preview');console.log('PASS host changes invalidate stale migration plans before file operations; ordinary members cannot administer migration')
}finally{await f.close();fs.rmSync(temp,{recursive:true,force:true})}
