import {ENGINE_DEFINITIONS} from './engines'
import {PERMISSION_MODES,type Engine,type ModelInfo,type SlashCommand} from './types'

/** UI commands backed by the same Core operations as their CLI entrypoints. */
export const engineCommands:SlashCommand[]=[
  {name:'fork',description:'Clone this conversation into a new employee',argumentHint:'<new employee name>'},
  {name:'plan',description:'Switch to Plan mode',argumentHint:'[prompt]'},
  {name:'normal',description:'Switch to Act mode',argumentHint:''},
  {name:'help',description:'Show available commands',argumentHint:''},
  {name:'model',description:'Switch model and reasoning effort',argumentHint:'[model] [effort]'},
  {name:'effort',description:'Adjust reasoning effort',argumentHint:'[level|default]'},
  {name:'fast',description:'Toggle Fast mode (higher usage)',argumentHint:'[on|off|status]'},
  {name:'permissions',description:'Change workspace permissions',argumentHint:'[mode]',aliases:['approvals']},
  {name:'status',description:'Show session status',argumentHint:''},
]
export function activeModel(models:ModelInfo[],model?:string){return models.find(m=>m.value===model||m.resolvedModel===model)??(model===undefined||model==='default'?models.find(m=>m.isDefault||m.value==='default'):undefined)}
export function modelEfforts(engine:Engine,model?:ModelInfo):string[]{return !ENGINE_DEFINITIONS[engine].capabilities.effort?[]:model?.supportedEffortLevels??(engine==='claude'?(model&&!model.supportsEffort?[]:['low','medium','high','xhigh','max']):engine==='codex'?['low','medium','high','xhigh']:['low','medium','high'])}
export function fastTier(model?:ModelInfo){return model?.serviceTiers?.find(t=>t.name.toLowerCase()==='fast'||t.id==='fast'||t.id==='priority')}
export function supportsFast(engine:Engine,model?:ModelInfo){return engine==='codex'?!!fastTier(model):model?.supportsFastMode===true}
export function mergeCommands(commands:SlashCommand[],engine:Engine,model?:ModelInfo){
  const merged=new Map(commands.map(c=>[c.name,c]))
  for(const c of engineCommands)if(c.name!=='fast'||supportsFast(engine,model))merged.set(c.name,c)
  if(!supportsFast(engine,model))merged.delete('fast')
  if(!ENGINE_DEFINITIONS[engine].capabilities.clone&&!ENGINE_DEFINITIONS[engine].capabilities.portableClone)merged.delete('fork')
  if(!ENGINE_DEFINITIONS[engine].capabilities.effort)merged.delete('effort')
  if(!ENGINE_DEFINITIONS[engine].capabilities.plan){merged.delete('plan');merged.delete('normal')}
  if(engine==='codex')for(const c of [{name:'ps',description:'Show background terminals for this employee',argumentHint:''},{name:'stop',description:'Stop background terminals for this employee',argumentHint:''},{name:'skills',description:'List available Skills in this workspace',argumentHint:''},{name:'mcp',description:'Show MCP server status',argumentHint:''},{name:'account',description:'Show engine account info',argumentHint:''},{name:'usage',description:'Show quota and session usage',argumentHint:''},{name:'new',description:'Start a new context in this workspace',argumentHint:'',aliases:['clear']},{name:'compact',description:'Compact the current context',argumentHint:''},{name:'review',description:'Review changes with Codex',argumentHint:'[review instructions]'}])merged.set(c.name,c)
  return [...merged.values()]
}

export function enginePermissionModes(engine:Engine){
 if(engine==='codex'||engine==='deepseek')return [
  {value:'default',label:'Read only',hint:'Inspect files; no file changes'},
  {value:'acceptEdits',label:'Workspace write',hint:'Allow edits within this workspace'},
  {value:'bypassPermissions',label:'Full access',hint:'Run without sandbox restrictions'}
 ] as typeof PERMISSION_MODES
 return PERMISSION_MODES.filter(mode=>engine==='claude'||mode.value!=='auto'&&(mode.value!=='plan'||ENGINE_DEFINITIONS[engine].capabilities.plan))
}
