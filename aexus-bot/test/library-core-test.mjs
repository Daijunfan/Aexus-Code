// Library Core tests: legacy CloudHosts migration, decoupled Mac-local direct storage, 5-domain overview, 4-domain search & ACL enforcement. Disposable Core; 0 billed model calls.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {fixtureCore} from './fixtures/headless-core.mjs'

let f
try{
  f=await fixtureCore()
  const rpc=async(cmd,args={},token=null)=>{const r=await f.request(token,cmd,args);assert.ok(r.ok,cmd+': '+r.error);return r.data}
  const deny=async(cmd,args={},token=null)=>{const r=await f.request(token,cmd,args);assert.equal(r.ok,false,cmd+' must reject');return r}

  const a=await f.create('Library Alpha','employee')
  const b=await f.create('Library Beta','employee')
  const secretary=await f.create('Chief Secretary','secretary')

  // 1. Auto-migration of legacy CloudHosts plugin-access grants
  await f.stop()
  fs.rmSync(path.join(f.env.AEXUS_BOT_HOME,'host-access.json'),{force:true})
  fs.writeFileSync(path.join(f.env.AEXUS_BOT_HOME,'plugin-access.json'),JSON.stringify({
    'cloud-hosts':{
      plugin:'cloud-hosts',
      revision:2,
      grants:[{employeeId:a.id,resourceId:'@root',read:false,write:false,create:true}],
    },
  }))

  await f.start()
  const at=await f.token(a.id),bt=await f.token(b.id),st=await f.token(secretary.id)

  const hostAcl=await rpc('host.access')
  assert.ok(fs.existsSync(path.join(f.env.AEXUS_BOT_HOME,'host-access.json')),'host-access.json must be written')
  assert.ok(hostAcl.grants.some(g=>g.employeeId===a.id&&g.resourceId==='@root'&&g.create),'migrated host grant preserved')
  console.log('PASS legacy CloudHosts ACL migration preserved grants')

  // 2. Decoupled Mac-local private chat storage
  fs.writeFileSync(path.join(a.cwd,'workspace-keep.md'),'AGENT_WORKSPACE_STAY_INTACT')
  fs.writeFileSync(path.join(a.cwd,'DirectNote.txt'),'DIRECT_CHAT_ATTACHMENT_BYTES')
  const posted=await rpc('direct.post',{text:'PRIVATE_STORAGE_MSG_TOKEN',files:['DirectNote.txt'],clientMessageId:'lib-core-direct-1'},at)
  assert.equal(posted.sent,true)

  const dFiles=await rpc('direct.files',{employee:a.id})
  assert.equal(dFiles.storageLocation,'mac-local')
  assert.equal(dFiles.workspaceDecoupled,true)
  assert.equal(dFiles.total,1)

  const dStorage=await rpc('direct.storage',{employee:a.id})
  assert.equal(dStorage.storageLocation,'mac-local')
  assert.equal(dStorage.workspaceDecoupled,true)
  assert.equal(dStorage.messageCount,1)
  assert.equal(dStorage.fileCount,1)

  const cleared=await rpc('direct.clear',{employee:a.id,scope:'all'})
  assert.equal(cleared.cleared,true)
  assert.equal(cleared.workspaceUntouched,true)
  assert.equal(fs.readFileSync(path.join(a.cwd,'workspace-keep.md'),'utf8'),'AGENT_WORKSPACE_STAY_INTACT')
  assert.equal(fs.readFileSync(path.join(a.cwd,'DirectNote.txt'),'utf8'),'DIRECT_CHAT_ATTACHMENT_BYTES')
  assert.equal((await rpc('direct.storage',{employee:a.id})).messageCount,0)
  console.log('PASS direct private chat storage is Mac-local and completely decoupled from agent cwd')

  // 3. Seed Shared file & Cloud Host (0 SSH probes)
  fs.mkdirSync(f.env.AEXUS_BOT_SHARED_DIR,{recursive:true})
  fs.writeFileSync(path.join(f.env.AEXUS_BOT_SHARED_DIR,'SharedSpec.md'),'# Shared Spec\n\nSHARED_SPEC_CONTENT_TOKEN')

  const host=await rpc('host.create',{
    name:'Prod Linux',
    os:'linux',
    distribution:'ubuntu',
    host:'10.0.0.42',
    port:22,
    username:'ops',
    defaultDirectory:'/srv/app',
    notes:'PROD_HOST_SEARCH_TOKEN',
  })
  assert.equal(host.status,undefined,'Creating host must not trigger auto SSH probe')
  const listedHosts=await rpc('host.list')
  assert.equal(listedHosts.length,1)
  assert.equal(listedHosts[0].status,undefined)

  // 4. 5-domain library.overview & 4-domain library.search
  const overview=await rpc('library.overview')
  const domainIds=new Set(overview.domains.map(d=>d.id))
  for(const expected of ['employees','privateChats','groupsAndChannels','shared','hosts']){
    assert.ok(domainIds.has(expected),'missing overview domain: '+expected)
  }
  assert.equal(overview.domains.length,5)
  assert.equal(overview.hosts.total,1)

  const searchShared=await rpc('library.search',{query:'SHARED_SPEC_CONTENT_TOKEN'})
  assert.ok(searchShared.items.some(i=>i.domain==='content'||i.domain==='files'),'shared content hit missing')
  const searchHost=await rpc('library.search',{query:'Prod Linux'})
  assert.ok(searchHost.items.some(i=>i.domain==='hosts'&&i.hostId===host.id),'host hit missing')
  console.log('PASS 5-domain library.overview and library.search return accurate hits without SSH probes')

  // 5. ACL enforcement for Library & Cloud Hosts
  await deny('library.overview',{},at)
  await deny('library.search',{query:'Core'},at)
  await deny('host.access',{},at)
  await deny('host.get',{id:host.id},bt)

  // Secretary has automatic access
  const secHost=await rpc('host.get',{id:host.id},st)
  assert.equal(secHost.id,host.id)

  // Grant b access via host.access
  const hAcl=await rpc('host.access')
  await rpc('host.access',{
    resourceIds:[`host:${host.id}`],
    employees:[{employeeId:b.id,read:true,write:false,create:false}],
    expectedRevision:hAcl.revision,
  })
  const bHost=await rpc('host.get',{id:host.id},bt)
  assert.equal(bHost.id,host.id)
  console.log('PASS Library and Cloud Hosts ACLs enforce employee denial/allow, user-only boundaries, and Secretary auto-access')
}finally{
  await f?.close()
}
