import {booleanSchema,nonemptySchema,objectSchema} from './api-schema.ts'
// Machine-readable inputs shared by Core discovery and API documentation.
const string=nonemptySchema,zone={...string,description:'IANA time zone, for example Asia/Shanghai; never a floating browser local time'}
const clock={type:'string',pattern:'^([01][0-9]|2[0-3]):[0-5][0-9]$'}
const newsPlatforms={type:'array',minItems:1,maxItems:8,uniqueItems:true,items:{enum:['telegram','x','youtube','zhihu','linkedin','reddit','employee','process']},description:'Platforms to match (OR)'}
const newsWords={type:'array',minItems:1,maxItems:32,uniqueItems:true,items:{type:'string',minLength:1,maxLength:200}}
const newsConditionProps={
 label:{type:'string',minLength:1,maxLength:80,description:'Optional label shown in live radar UI and trigger summaries'},
 channelIds:{type:'array',minItems:1,maxItems:100,uniqueItems:true,items:string,description:'Specific channel IDs to watch (OR); omit for all currently authorized channels'},
 platforms:newsPlatforms,
 sourceIds:{type:'array',minItems:1,maxItems:200,uniqueItems:true,items:string,description:'Specific subscription source IDs (OR) from channel.sources'},
 authors:{type:'array',minItems:1,maxItems:64,uniqueItems:true,items:{type:'string',minLength:1,maxLength:120},description:'Author names, @handles, or profile locators (OR, case-insensitive)'},
 keywordsAny:{...newsWords,description:'Post title/body must match at least one keyword'},
 keywordsAll:{...newsWords,description:'Post title/body must match every keyword'},
 excludeKeywords:{...newsWords,description:'Skip posts matching any excluded keyword'},
 hasMedia:{...booleanSchema,description:'Require posts with (true) or without (false) images/media'},
 hasLinks:{...booleanSchema,description:'Require posts with (true) or without (false) HTTP(S) links'},
 minCount:{type:'integer',minimum:1,maximum:500,default:1,description:'Accumulate at least N matching new posts per bucket before waking the employee'},
 countBy:{enum:['total','channel','platform','source'],default:'total',description:'Bucket dimension: total (global sum), channel (per channel), platform (per platform), or source (per author/source)'},
 maxWaitSeconds:{type:'integer',minimum:0,maximum:86400,default:0,description:'Optional smart flush deadline in seconds; flushes >=1 buffered post once oldest waiting post ages past this window'},
 dedupeBy:{enum:['post','title'],default:'post',description:'Deduplicate buffered posts by post ID or normalized headline across reposts'}
}
export const SCHEDULE_RULE_SCHEMA={oneOf:[
 objectSchema({kind:{const:'once'},at:{...string,description:'Absolute ISO 8601 instant with Z or numeric UTC offset'}},['kind','at']),
 objectSchema({kind:{const:'interval'},everySeconds:{type:'integer',minimum:1,maximum:31536000},anchor:{...string,description:'Absolute ISO instant; omitted means first occurrence one interval after acceptance'}},['kind','everySeconds']),
 objectSchema({kind:{const:'weekly'},time:clock,days:{type:'array',minItems:1,uniqueItems:true,items:{type:'integer',minimum:1,maximum:7},description:'1=Monday through 7=Sunday; all seven days means daily'},timezone:zone},['kind','time','days','timezone']),
 objectSchema({kind:{const:'monthly'},time:clock,day:{oneOf:[{type:'integer',minimum:1,maximum:31},{const:'last'}]},timezone:zone},['kind','time','day','timezone']),
 objectSchema({kind:{const:'event'},event:{enum:['signal','channel.posted','news.arrived','message.received','session.completed','monitor.output','monitor.exited']},conversation:{...string,description:'Required for message.received: canonical group:ID or employee:ID from the conversation API'},employeeId:{...string,description:'Required for session.completed: authorized employee ID'},monitorId:{...string,description:'Required for monitor.output/monitor.exited: monitor.list ID'},channelId:{...string,description:'Required only for channel.posted; both the caller and target must have current channel access'},cooldownSeconds:{type:'integer',minimum:0,maximum:86400,default:60},...newsConditionProps,matchMode:{enum:['any','all','pool'],default:'any',description:'For news.arrived branches: any (OR — first satisfied branch wakes), all (AND — cross-source resonance where every branch must be satisfied), or pool (UNION — combine posts matching ANY branch into one shared counter governed by top-level minCount/countBy/dedupeBy/maxWaitSeconds)'},branches:{type:'array',minItems:1,maxItems:8,items:objectSchema(newsConditionProps),description:'Optional 1–8 composable news.arrived condition branches'}},['kind','event'])
]}
export const SCHEDULE_SPEC_SCHEMA={type:'object',required:['name','action'],additionalProperties:false,properties:{
 name:{...string,maxLength:160},action:objectSchema({type:{const:'agent'},employeeId:{...string,description:'Stable employee ID; self resolves from authenticated Agent identity, not a display name'},engine:{enum:['codex','claude','cline','pi','opencode','kilo','deepseek','antigravity']},prompt:{...string,maxLength:64000},channelId:{...string,description:'Employee-engine publishing channel; the target must remain a publisher'},groupId:{...string,description:'Publish completed work to this group as the scheduled employee'},requirePost:{type:'boolean',description:'With groupId, require a matching explicit chat.post receipt, never auto-post transcript text.'},model:string,effort:{enum:['none','low','medium','high','xhigh','max']},thinking:booleanSchema},['type','employeeId','prompt']),
 rule:SCHEDULE_RULE_SCHEMA,afterSeconds:{type:'integer',minimum:1,maximum:31536000,description:'One-time delay from Core acceptance; mutually exclusive with rule'},
 window:{type:['object','null'],required:['start','end','timezone'],additionalProperties:false,properties:{start:clock,end:clock,timezone:zone,days:{type:'array',minItems:1,items:{type:'integer',minimum:1,maximum:7}}}},
 until:{type:['string','null'],description:'Exclusive absolute end instant'},maxOccurrences:{type:['integer','null'],minimum:1,maximum:1000000,description:'Scheduled occurrences, including skips; manual runs do not consume this limit'},timeoutSeconds:{type:'integer',minimum:1,maximum:86400,default:1800},graceSeconds:{type:'integer',minimum:1,maximum:86400,default:60,description:'Late-start catch-up grace in seconds; defaults to 43200 (12h) for weekly/monthly calendar rules and 60 for once/interval'},enabled:{type:'boolean',default:true},source:string,
 plan:objectSchema({priority:{enum:['low','normal','high','urgent'],default:'normal'},tags:{type:'array',maxItems:20,uniqueItems:true,items:{type:'string',minLength:1,maxLength:40}},notes:{type:'string',maxLength:16000},durationMinutes:{type:'integer',minimum:1,maximum:43200,description:'Optional planned duration for timeline display; independent of timeout and actual run duration'}})
},oneOf:[{required:['rule'],not:{required:['afterSeconds']}},{required:['afterSeconds'],not:{required:['rule']}}]}
