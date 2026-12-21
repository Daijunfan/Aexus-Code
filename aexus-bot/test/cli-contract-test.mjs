// Frozen pre-refactor parse-only payloads include historical defaults and remote @file handling.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import Ajv2020 from 'ajv/dist/2020.js'
import {CLI_COMMANDS,COMMAND_BY_NAME} from '../src/shared/api-registry.ts'
import {compileCliInputs} from '../src/shared/cli-contract.ts'
const root=path.resolve(import.meta.dirname,'..'),read=name=>JSON.parse(fs.readFileSync(path.join(root,name),'utf8'))
const compiled=compileCliInputs(CLI_COMMANDS),cases=[...read('test/fixtures/cli-input-cases.json'),...read('test/fixtures/cli-team-cases.json'),...read('test/fixtures/cli-board-categories-cases.json'),...read('test/fixtures/cli-worker-conversation-cases.json'),...read('test/fixtures/cli-mcp-cases.json'),...read('test/fixtures/cli-group-collaboration-cases.json'),...read('test/fixtures/cli-magazine-cases.json'),...read('test/fixtures/cli-bot-management-cases.json'),...read('test/fixtures/cli-visual-governance-cases.json'),...read('test/fixtures/cli-library-agent-cases.json'),...read('test/fixtures/cli-notebook-agent-cases.json')]
assert.deepEqual(compiled,read('bin/command-inputs.json'),'generated CLI inputs must match canonical schemas')

const largeOptions=Array.from({length:80},(_,i)=>({id:'choice-'+i,label:'需要完整保留的选项内容。'.repeat(60)})),largeQuestion={conversation:'employee:employee-1',question:'Choose the complete result',options:largeOptions,timeoutSeconds:null,clientRequestId:'large-question'}
cases.push({args:['question','ask','--conversation',largeQuestion.conversation,'--question',largeQuestion.question,'--options','@/remote/choices.json','--timeout-seconds','null','--client-request-id',largeQuestion.clientRequestId],input:{'/remote/choices.json':JSON.stringify(largeOptions)},expected:{cmd:'question.ask',args:largeQuestion}})

const messageCases=read('test/fixtures/cli-message-cases.json')
const navigationCases=read('test/fixtures/cli-navigation-cases.json')
const preferenceCases=[
  {args:['settings','set','--explorer-collapsed','on','--explorer-tree-collapsed','off'],expected:{cmd:'settings.set',args:{explorerCollapsed:true,explorerTreeCollapsed:false}}},
  {args:['settings','set','--library-item-order','{"workspaces":["shared","plan"],"messages":["channel:tg","group:g1"]}'],expected:{cmd:'settings.set',args:{libraryItemOrder:{workspaces:['shared','plan'],messages:['channel:tg','group:g1']}}}},
  {args:['notebook','guide','--topic','workflows'],expected:{cmd:'notebook.guide',args:{topic:'workflows'}}},
  {args:['notebook','methods','--query=page.blocks'],expected:{cmd:'notebook.methods',args:{query:'page.blocks'}}},
  {args:['reader','guide','--topic=access'],expected:{cmd:'reader.guide',args:{topic:'access'}}},
  {args:['reader','methods','--query','mindmap'],expected:{cmd:'reader.methods',args:{query:'mindmap'}}},
  {args:['reader','call','--method=study.list','--params={}'],expected:{cmd:'reader.call',args:{method:'study.list',params:{}}}}
]
const richPublishCases=[
  {
    args:['direct','post','--text','Summary','--image','a.png','--image=b.png','--images','["lead.png"]','--file','r.pdf','--file=t.log','--grid','mosaic','--columns','3','--aspect','square','--captions','["Lead","A","B"]','--blocks','[{"kind":"callout","tone":"success","title":"Tests","text":"All passed"},{"kind":"kv","columns":2,"items":[{"label":"Pass","value":"42/42","tone":"success"}]},{"kind":"checklist","items":[{"text":"Lint","checked":true}]},{"kind":"files","files":[1,"t.log"]},{"kind":"divider","label":"Details"},{"kind":"media","preset":"mosaic","images":[1,2,3]}]','--client-message-id','rich-direct-1'],
    expected:{cmd:'direct.post',args:{text:'Summary',images:['lead.png','a.png','b.png'],files:['r.pdf','t.log'],layout:{preset:'mosaic',columns:3,aspect:'square',captions:['Lead','A','B'],blocks:[{kind:'callout',tone:'success',title:'Tests',text:'All passed'},{kind:'kv',columns:2,items:[{label:'Pass',value:'42/42',tone:'success'}]},{kind:'checklist',items:[{text:'Lint',checked:true}]},{kind:'files',files:[1,'t.log']},{kind:'divider',label:'Details'},{kind:'media',preset:'mosaic',images:[1,2,3]}]},clientMessageId:'rich-direct-1'}},
  },
  {
    args:['direct','send','--employee','emp_1','--text','Hello @Build-API','--image','one.png','--file','spec.md','--preset','grid-2x2','--layout','{"preset":"hero","columns":2}','--aspect','16:9','--capability-grants','["build-api"]','--client-message-id','rich-send-1'],
    expected:{cmd:'direct.send',args:{employee:'emp_1',text:'Hello @Build-API',images:['one.png'],files:['spec.md'],layout:{preset:'hero',columns:2,aspect:'16:9'},capabilityGrants:['build-api'],clientMessageId:'rich-send-1'}},
  },
  {
    args:['chat','post','grp_1','--text','Release report','--image','@workspace/a.png','--image','@workspace/b.png','--file','@workspace/report.pdf','--grid','grid-2x3','--aspect','square','--kind','summary','--client-message-id','rich-chat-post-1'],
    expected:{cmd:'chat.post',args:{id:'grp_1',text:'Release report',images:['@workspace/a.png','@workspace/b.png'],files:['@workspace/report.pdf'],layout:{preset:'grid-2x3',aspect:'square'},kind:'summary',clientMessageId:'rich-chat-post-1'}},
  },
  {
    args:['chat','send','grp_1','--text','Check files','--image','@workspace/1.png','--file','@workspace/a.txt','--file','@workspace/b.txt','--mentions','all','--columns','2','--layout','{"gallery":{"preset":"mosaic"}}','--client-message-id','rich-chat-send-1'],
    expected:{cmd:'chat.send',args:{id:'grp_1',text:'Check files',images:['@workspace/1.png'],files:['@workspace/a.txt','@workspace/b.txt'],layout:{gallery:{preset:'mosaic',columns:2}},mentions:'all',clientMessageId:'rich-chat-send-1'}},
  },
  {
    args:['chat','edit','grp_1','--message','msg_1','--file','/remote/caption.txt','--expected-revision','0'],
    input:{'/remote/caption.txt':'Edited caption'},
    expected:{cmd:'chat.edit',args:{id:'grp_1',messageId:'msg_1',text:'Edited caption',expectedRevision:0}},
  },
  {
    args:['direct','post','--text','Conflict','--grid','mosaic','--preset','hero'],
    expected:{ok:false,error:'Conflicting --grid and --preset options'},
  },
  {
    args:['direct','post','--text','Missing','--image'],
    expected:{ok:false,error:'--image requires a file path'},
  },
]
const ajv=new Ajv2020({strict:false,allErrors:true,validateFormats:false})
for(const {args,input,expected} of [...cases,...messageCases,...preferenceCases,...navigationCases,...richPublishCases]){
 const result=spawnSync(process.execPath,[path.join(root,'bin/agents'),...args,'--json'],{cwd:root,env:{...process.env,AEXUS_BOT_PARSE_ONLY:'1'},input:JSON.stringify(input??{}),encoding:'utf8'})
 assert.ok(result.stdout,result.stderr)
 const actual=JSON.parse(result.stdout);if(actual.cmd)actual.args??={}
 assert.deepEqual(actual,expected,args.join(' '))
 if(actual.cmd&&richPublishCases.some(c=>c.expected.cmd===actual.cmd&&c.expected.args===expected.args)){
  const schema=COMMAND_BY_NAME.get(actual.cmd)?.inputSchema
  if(schema){
   const validate=ajv.compile(schema)
   assert.equal(validate(actual.args),true,`Ajv schema validation failed for ${actual.cmd}: ${JSON.stringify(validate.errors)}`)
  }
 }
}
for(const autoArgs of [['direct','post','--text','Auto ID','--image','a.png'],['chat','post','grp_1','--text','Auto ID','--file','@workspace/a.txt']]){
 const result=spawnSync(process.execPath,[path.join(root,'bin/agents'),...autoArgs,'--json'],{cwd:root,env:{...process.env,AEXUS_BOT_PARSE_ONLY:'1'},input:'{}',encoding:'utf8'})
 assert.ok(result.stdout,result.stderr)
 const actual=JSON.parse(result.stdout)
 assert.match(actual.args.clientMessageId,/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
 const validate=ajv.compile(COMMAND_BY_NAME.get(actual.cmd).inputSchema)
 assert.equal(validate(actual.args),true,JSON.stringify(validate.errors))
}
const coveredRoutes=new Set([...cases,...navigationCases].map(({args})=>args.slice(0,2).join('.')))
for(const command of Object.keys(compiled))assert.ok(coveredRoutes.has(command),'Missing CLI payload fixture: '+command)
const unknown=JSON.parse(spawnSync(process.execPath,[path.join(root,'bin/agents'),'unknown-command','--json'],{cwd:root,env:{...process.env,AEXUS_BOT_PARSE_ONLY:'1'},encoding:'utf8'}).stdout)
assert.match(unknown.error,/unknown command: unknown-command/);assert.doesNotMatch(unknown.error,/not defined/)
console.log(`PASS ${cases.length+messageCases.length+preferenceCases.length+navigationCases.length+richPublishCases.length+2} CLI payloads; ${Object.keys(compiled).length} schema-owned routes, remote input and failure parity`)
