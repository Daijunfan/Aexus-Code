import type {Plugin} from 'unified'
import type {ChatComposerChoice} from './bot-skills'
/** Local message formatting; code and raw HTML stay literal and are never evaluated. */
export const BUILD_API_CAPABILITY='build-api' as const
export type CapabilityGrant=typeof BUILD_API_CAPABILITY
export const BUILD_API_MENTION_TOKEN='@Build-API'
const BUILD_API_MENTION_TEST_RE=/(?:^|(?<![A-Za-z0-9._%+-]))@Build-API(?![A-Za-z0-9_.-])/i
const BUILD_API_MENTION_SPLIT_RE=/(?<![A-Za-z0-9._%+-])(@Build-API)(?![A-Za-z0-9_.-])/gi
export function hasBuildApiMention(
 text?:string|null,
 composerSelections?:readonly Pick<ChatComposerChoice,'trigger'|'label'|'query'>[]|null,
 capabilityGrants?:readonly string[]|null,
):boolean{
 if(capabilityGrants?.includes(BUILD_API_CAPABILITY))return true
 if(composerSelections?.some(item=>item&&item.trigger==='@'&&(item.label.trim().toLowerCase()==='build-api'||item.query.trim().toLowerCase()==='build-api')))return true
 return typeof text==='string'&&text.includes('@')&&BUILD_API_MENTION_TEST_RE.test(text)
}
export type MessageInlineFormatOptions={buildApiMentions?:boolean}
type Node={position?:{start:{offset?:number};end:{offset?:number}};type:string;value?:string;children?:Node[];data?:{hName:string;hProperties?:Record<string,string>}}
const visibleText=(node:Node|undefined):string=>node?.value??node?.children?.map(visibleText).join('')??''
const splitBuildApiNodes=(value:string):Node[]=>{
 if(!value.includes('@'))return [{type:'text',value}]
 BUILD_API_MENTION_SPLIT_RE.lastIndex=0
 const nodes:Node[]=[];let last=0,match:RegExpExecArray|null
 while((match=BUILD_API_MENTION_SPLIT_RE.exec(value))){
  if(match.index>last)nodes.push({type:'text',value:value.slice(last,match.index)})
  nodes.push({type:'messageMention',children:[{type:'text',value:match[1]}],data:{hName:'span',hProperties:{className:'mention-pill is-build-api','data-capability':BUILD_API_CAPABILITY}}})
  last=match.index+match[1].length
 }
 if(last===0)return [{type:'text',value}]
 if(last<value.length)nodes.push({type:'text',value:value.slice(last)})
 return nodes
}
export const remarkMessageInline:Plugin<[MessageInlineFormatOptions?]>= (options)=> (tree,file)=>{
 const allowBuildApi=options?.buildApiMentions===true
 const applyMentions=(node:Node)=>{
  if(!allowBuildApi||!node.children||['code','inlineCode','html','math','inlineMath','link','linkReference','definition','messageMention'].includes(node.type))return
  const next:Node[]=[]
  for(const child of node.children){
   if(child.type==='text'){
    const raw=child.position?String(file?.value??'').slice(child.position.start.offset??0,child.position.end.offset??0):''
    if(/\\@Build-API/i.test(raw))next.push(child)
    else next.push(...splitBuildApiNodes(child.value??''))
   }else{
    applyMentions(child)
    next.push(child)
   }
  }
  node.children=next
 }
 const visit=(node:Node)=>{
  if(!node.children||['code','inlineCode','html','math','inlineMath'].includes(node.type))return
  node.children.forEach(visit)
  if(!['paragraph','heading','tableCell','strong','emphasis','delete'].includes(node.type))return
  const output:Node[]=[],buffer:Node[]=[];let marker:string|undefined
  const append=(value:Node)=>(marker?buffer:output).push(value)
  for(let index=0;index<node.children.length;index++){
   const child=node.children[index]
   if(child.type!=='text'){append(child);continue}
   const raw=String(file?.value??'').slice(child.position?.start.offset??0,child.position?.end.offset??0)
   if(raw.includes('\\|')||raw.includes('\\+')){append(child);continue}
   const value=child.value??'',pieces=value.split(/(\|\||\+\+)/);let offset=0
   for(const piece of pieces){
    if(!piece)continue
    const at=offset;offset+=piece.length
    if(piece==='||'||piece==='++'){
     const before=value[at-1]??visibleText(node.children[index-1]).at(-1),after=value[offset]??visibleText(node.children[index+1])[0],word=/[A-Za-z0-9_]/u
     // Preserve common technical prose such as C++ and a || b || c.
     if(!marker&&!word.test(before??'')&&after&&!/\s/u.test(after)){marker=piece;continue}
     if(marker===piece&&before&&!/\s/u.test(before)&&!word.test(after??'')){output.push({type:'messageInline',children:buffer.splice(0),data:{hName:piece==='++'?'u':'span',...(piece==='||'?{hProperties:{'data-message-spoiler':'true'}}:{})}});marker=undefined;continue}
    }
    append({type:'text',value:piece,position:child.position})
   }
  }
  if(marker)output.push({type:'text',value:marker},...buffer)
  node.children=output
  applyMentions(node)
 }
 visit(tree as Node)
}
