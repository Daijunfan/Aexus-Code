// Fast, deterministic regression coverage for Core and Study Reader reliability fixes.
// Isolated temp state only: no paid model calls, no native child Agents, no UI windows.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {Worker} from 'node:worker_threads'
import {DatabaseSync} from 'node:sqlite'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'
import {fixtureCore} from './fixtures/headless-core.mjs'

const root=path.resolve(import.meta.dirname,'..')
const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-proactive-core-')))
const require=createRequire(import.meta.url)
const checks=[]
let f

// Bundled CJS written under temp needs to resolve the repository's external packages.
fs.symlinkSync(path.join(root,'node_modules'),path.join(temp,'node_modules'),'dir')

const esbuildOptions=entry=>({
 entryPoints:[entry],
 outfile:path.join(temp,path.basename(entry).replace(/\.tsx?$/,'.cjs')),
 bundle:true,
 platform:'node',
 format:'cjs',
 target:'node22',
 packages:'external',
 define:{__AGENTS_PROJECT_ROOT__:JSON.stringify(root)},
 logLevel:'silent',
})

const illegalXml=/[\x00-\x08\x0b\x0c\x0e-\x1f]/
const parseXml=(xml,label)=>{
 assert.equal(illegalXml.test(xml),false,label+' contains illegal XML 1.0 control characters')
 const {window}=new JSDOM(xml,{contentType:'text/xml'})
 assert.equal(window.document.querySelectorAll('parsererror').length,0,label+' does not parse as clean XML')
 return window.document
}

const runExportWorker=payload=>new Promise((resolve,reject)=>{
 const worker=new Worker(path.join(root,'resources/library-reader/lib/export-worker.cjs'),{workerData:payload})
 let settled=false
 const finish=(fn,value)=>{
  if(settled)return
  settled=true
  Promise.resolve(worker.terminate()).then(()=>fn(value),()=>fn(value))
 }
 worker.once('message',message=>{
  if(message?.error)finish(reject,Object.assign(Error(message.error.message),{code:message.error.code}))
  else finish(resolve,message.result)
 })
 worker.once('error',error=>finish(reject,error))
 worker.once('exit',code=>{if(!settled&&code!==0)finish(reject,Error('Export worker exited with code '+code))})
})

try{
 // ---------------------------------------------------------------------------
 // 1. workspacePath: a symlinked ancestor is allowed; an escaping inner link is not.
 // ---------------------------------------------------------------------------
 const filesOptions=esbuildOptions(path.join(root,'src/main/files.ts'))
 await build(filesOptions)
 const {workspacePath}=require(filesOptions.outfile)

 const symlinkRoot=path.join(temp,'symlink-root')
 const realDir=path.join(symlinkRoot,'real')
 const linkDir=path.join(symlinkRoot,'link')
 const outsideDir=path.join(symlinkRoot,'outside')
 fs.mkdirSync(realDir,{recursive:true})
 fs.mkdirSync(outsideDir)
 fs.writeFileSync(path.join(outsideDir,'secret.txt'),'outside')
 fs.symlinkSync(realDir,linkDir,'dir')
 fs.writeFileSync(path.join(realDir,'notes.txt'),'inside')
 assert.equal(workspacePath(linkDir,'notes.txt'),path.join(linkDir,'notes.txt'),'symlinked workspace ancestor is accepted')
 fs.symlinkSync(outsideDir,path.join(realDir,'escape'),'dir')
 assert.throws(
  ()=>workspacePath(linkDir,'escape/leak.txt'),
  error=>error instanceof Error&&/软链接指向工作目录外部/.test(error.message),
  'a symlink inside the real workspace that escapes it is rejected',
 )
 checks.push('workspacePath accepts a symlinked ancestor but rejects an escaping inner symlink')

 // ---------------------------------------------------------------------------
 // 2. Concurrent channel.download of two posts sharing one title keeps both files.
 // ---------------------------------------------------------------------------
 const daemon=path.join(temp,'daemon.cjs')
 if(!process.env.AEXUS_BOT_TEST_CORE_ENTRY){
  await build({entryPoints:[path.join(root,'src/main/daemon.ts')],outfile:daemon,bundle:true,platform:'node',format:'cjs',packages:'external',define:{__AGENTS_PROJECT_ROOT__:JSON.stringify(root)},logLevel:'silent'})
 }
 f=await fixtureCore({},process.env.AEXUS_BOT_TEST_CORE_ENTRY??daemon)
 const rpc=async(cmd,args={})=>{
  const result=await f.request(null,cmd,args)
  assert.ok(result.ok,cmd+': '+result.error)
  return result.data
 }

 const source=await rpc('channel.source-add',{plugin:'x',locator:'@proberel',name:'Reliability Source'})
 const publishedAt=Date.now()-60000
 const postA=await rpc('channel.publish',{sourceId:source.id,externalId:'proactive-a',publishedAt,title:'Daily Wrap',body:'PROACTIVE_BODY_A distinct article body'})
 const postB=await rpc('channel.publish',{sourceId:source.id,externalId:'proactive-b',publishedAt:publishedAt+1,title:'Daily Wrap',body:'PROACTIVE_BODY_B distinct article body'})
 assert.notEqual(postA.id,postB.id)

 const [downloadA,downloadB]=await Promise.all([
  f.request(null,'channel.download',{id:postA.id}),
  f.request(null,'channel.download',{id:postB.id}),
 ])
 assert.ok(downloadA.ok,downloadA.error)
 assert.ok(downloadB.ok,downloadB.error)
 const mdNameA=downloadA.data.files.find(name=>name.endsWith('.md'))
 const mdNameB=downloadB.data.files.find(name=>name.endsWith('.md'))
 assert.ok(mdNameA&&mdNameB,'both concurrent downloads report a Markdown file')
 assert.notEqual(mdNameA,mdNameB,'identical post titles must not overwrite one another')

 const workspace=await rpc('conversation.workspace',{conversation:'channel:'+source.channelId})
 const onDisk=fs.readdirSync(workspace.root).filter(name=>name.endsWith('.md')).sort()
 assert.equal(onDisk.length,2,'exactly two Markdown files remain')
 assert.deepEqual(onDisk,[mdNameA,mdNameB].sort())
 const bodyA=fs.readFileSync(path.join(workspace.root,mdNameA),'utf8')
 const bodyB=fs.readFileSync(path.join(workspace.root,mdNameB),'utf8')
 assert.ok(bodyA.includes('# Daily Wrap')&&bodyA.includes('PROACTIVE_BODY_A')&&!bodyA.includes('PROACTIVE_BODY_B'),'first article body is intact')
 assert.ok(bodyB.includes('# Daily Wrap')&&bodyB.includes('PROACTIVE_BODY_B')&&!bodyB.includes('PROACTIVE_BODY_A'),'second article body is intact')
 checks.push('concurrent channel.download keeps two distinct, intact files for identical post titles')

 // ---------------------------------------------------------------------------
 // 3a. Word export strips XML-illegal control characters and stays parseable.
 // ---------------------------------------------------------------------------
 const {wordDocument}=require(path.join(root,'resources/library-reader/lib/export-docx.cjs'))
 const controlCard={
  id:'control-card',
  title:'Title\x0b\x0c',
  text:'Body\x01with\x1fcontrols & <tags>',
  note:'每日简报',
  tags:['每日简报'],
 }
 const docx=await wordDocument({id:'control-set',title:'每日简报',description:'控制字符\x00导出测试',cards:[controlCard]})
 const JSZip=require('jszip')
 const docxZip=await JSZip.loadAsync(docx.bytes)
 const documentXml=await docxZip.file('word/document.xml').async('string')
 const documentDom=parseXml(documentXml,'word/document.xml')
 assert.ok(documentXml.includes('每日简报'),'Word output retains Chinese text')
 assert.ok(documentDom.documentElement.textContent.includes('Body with controls & <tags>'),'control characters become safe separators')
 checks.push('DOCX export emits zero illegal C0 characters and parses as valid XML')

 // ---------------------------------------------------------------------------
 // 3b. OPML export strips the same characters and stays parseable.
 // ---------------------------------------------------------------------------
 const opmlSet={id:'control-set',title:'每日简报',description:'控制字符\x00导出测试',cards:[{...controlCard,parentId:undefined}]}
 const opmlResult=await runExportWorker({set:opmlSet,p:{format:'opml'},workspace:path.join(temp,'reader-workspace')})
 const opml=Buffer.from(opmlResult.bytes).toString('utf8')
 const opmlDom=parseXml(opml,'OPML export')
 assert.ok(opml.includes('每日简报'),'OPML output retains Chinese text')
 assert.equal(opmlDom.documentElement.tagName.toLowerCase(),'opml')
 assert.ok(opmlDom.querySelectorAll('outline').length>=1,'OPML keeps the card hierarchy')
 checks.push('OPML export emits zero illegal C0 characters and parses as valid XML')

 // ---------------------------------------------------------------------------
 // 3c. Anki .apkg keeps four \x1f-delimited fields despite literal control chars.
 // ---------------------------------------------------------------------------
 const {packageDeck}=require(path.join(root,'resources/library-reader/lib/export-anki.cjs'))
 const readerWorkspace=path.join(temp,'reader-workspace')
 fs.mkdirSync(path.join(readerWorkspace,'cache'),{recursive:true})
 const store={meta:async rel=>{
  const file=path.join(readerWorkspace,rel)
  fs.mkdirSync(path.dirname(file),{recursive:true})
  return file
 }}
 const apkg=await packageDeck(store,{
  id:'anki-control-set',
  title:'Anki \x1f control deck',
  updatedAt:new Date().toISOString(),
  cards:[{id:'anki-control-card',title:'Anki \x1f control title',text:'alpha \x1f beta \x00 gamma',tags:['control']}],
 })
 const apkgZip=await JSZip.loadAsync(apkg.bytes)
 const collection=await apkgZip.file('collection.anki2').async('nodebuffer')
 const collectionFile=path.join(temp,'collection.anki2')
 fs.writeFileSync(collectionFile,collection)
 const database=new DatabaseSync(collectionFile,{readOnly:true})
 let note
 try{note=database.prepare('SELECT flds FROM notes').get()}
 finally{database.close()}
 assert.ok(note&&typeof note.flds==='string','packaged deck contains one note')
 assert.equal(note.flds.split('\x1f').length,4,'Anki note must expose exactly Front/Back/Source/ReaderURI')
 assert.equal(note.flds.includes('\x00'),false,'Anki fields contain no NUL byte')
 checks.push('Anki .apkg survives literal \\x1f and \\x00 and keeps four fields')

 // ---------------------------------------------------------------------------
 // 3d. Study helpers: cloze c99 -> c100 and Anki TSV HTML escaping.
 // ---------------------------------------------------------------------------
 const stubRendererApi={
  name:'stub-renderer-api',
  setup(builder){
   builder.onResolve({filter:/^\.\.\/api$/},()=>({path:'stub-api',namespace:'stub-renderer'}))
   builder.onLoad({filter:/^stub-api$/,namespace:'stub-renderer'},()=>({
    contents:'export const api={mode:"desktop",call:async()=>{throw new Error("renderer API is unavailable in this core test")}};',
    loader:'js',
   }))
  },
 }
 const studyOptions={...esbuildOptions(path.join(root,'src/renderer/src/library/studyHelpers.ts')),plugins:[stubRendererApi]}
 await build(studyOptions)
 const study=require(studyOptions.outfile)

 const cloze=study.wrapSelectionWithCloze('{{c99::alpha}} beta',15,19,false)
 assert.ok(cloze,'selection wraps into a cloze')
 assert.equal(cloze.group,'c100','the next cloze group continues after c99 instead of repeating c99')
 assert.equal(cloze.next,'{{c99::alpha}} {{c100::beta}}')

 const tsv=study.buildAnkiTsv({
  cards:[{title:'<int> & sample',text:'Body & more',note:'Note & <detail>',tags:['control']}],
 })
 assert.ok(tsv.includes('&lt;int&gt;'),'Anki TSV escapes angle brackets')
 assert.ok(tsv.includes('&amp;'),'Anki TSV escapes ampersands')
 assert.ok(tsv.includes('<blockquote>')&&tsv.includes('</blockquote>'),'Anki TSV keeps the generated blockquote markup')
 checks.push('studyHelpers continues cloze numbering at c100 and escapes Anki TSV text only')

 // ---------------------------------------------------------------------------
 // 4. Status column options have exactly one owner (the optionEdit writer).
 // ---------------------------------------------------------------------------
 const optionOptions=esbuildOptions(path.join(root,'src/shared/mission-notebook/database/optionEdits.ts'))
 await build(optionOptions)
 const {applyOptionEdit}=require(optionOptions.outfile)
 const statusColumn={
  id:'status',
  name:'Status',
  type:'status',
  options:['Todo','Doing','Done'],
  statusGroups:{todo:['Todo'],doing:['Doing'],done:['Done']},
  optionColors:{Todo:'gray',Doing:'blue',Done:'green'},
  defaultStatus:'Todo',
 }
 const created=applyOptionEdit(statusColumn,{kind:'create',name:'Blocked',bucket:'doing',color:'red'})
 const flattened=created.changes.statusGroups&&['todo','doing','done'].flatMap(group=>created.changes.statusGroups[group])
 assert.ok(flattened,'status groups are rewritten atomically')
 assert.equal(new Set(flattened).size,flattened.length,'no option is owned by more than one status group')
 assert.ok(created.changes.statusGroups.doing.includes('Blocked'))
 assert.equal(created.changes.statusGroups.todo.includes('Blocked')||created.changes.statusGroups.done.includes('Blocked'),false)
 assert.deepEqual([...created.changes.options].sort(),['Blocked','Doing','Done','Todo'])
 assert.equal(new Set(created.changes.options).size,created.changes.options.length,'flat option list stays unique')
 assert.throws(
  ()=>applyOptionEdit(statusColumn,{kind:'create',name:'Todo',bucket:'done'}),
  error=>error?.code==='DUPLICATE_OPTION',
  'duplicate status names are rejected by the single writer',
 )
 const renamed=applyOptionEdit(statusColumn,{kind:'update',value:'Doing',name:'In Flight',bucket:'done'})
 const renamedGroups=renamed.changes.statusGroups
 const renamedFlat=['todo','doing','done'].flatMap(group=>renamedGroups[group])
 assert.equal(new Set(renamedFlat).size,renamedFlat.length,'renaming preserves single ownership')
 assert.equal(renamedGroups.done.includes('In Flight'),true)
 assert.equal(renamedGroups.doing.includes('Doing'),false,'the old name leaves its previous group')
 assert.deepEqual(renamed.optionRenames,{Doing:'In Flight'})

 const propertiesSource=fs.readFileSync(path.join(root,'src/renderer/src/mission-notebook/database/Properties.tsx'),'utf8')
 const statusBranchStart=propertiesSource.indexOf("if (column.type === 'status') {")
 assert.ok(statusBranchStart>=0,'Properties.tsx has the status option creation branch')
 const statusBranch=propertiesSource.slice(statusBranchStart,propertiesSource.indexOf('if (!onOptionsChange)',statusBranchStart))
 assert.match(statusBranch,/command\('property\.update'/,'status option creation uses the Core property.update writer')
 assert.match(statusBranch,/optionEdit:\s*\{ kind: 'create'/,'status option creation sends a single optionEdit operation')
 assert.equal(/onOptionsChange/.test(statusBranch),false,'status creation never patches only the local flat option list')
 const folderDocument=path.join(root,'src/renderer/src/mission-notebook/components/FolderDocument.tsx')
 assert.equal(fs.existsSync(folderDocument),true,'Mission Notebook FolderDocument remains the document surface')
 checks.push('status options have one atomic owner and Properties.tsx routes creation through optionEdit')

 console.log('PASS '+checks.length+' proactive reliability checks: '+checks.join('; '))
}finally{
 await f?.close()
 fs.rmSync(temp,{recursive:true,force:true})
}
console.log('PASS proactive-core-reliability-test')
