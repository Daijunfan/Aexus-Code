import {unified} from 'unified'
import remarkParse from 'remark-parse'
import {parseInlineMediaQuery,type MediaStyleOptions,type MessageLayout} from './message-layout.ts'

type Node={type:string;url?:string;alt?:string;value?:string;identifier?:string;children?:Node[];position?:{start:{offset?:number};end:{offset?:number}}}
const parser=unified().use(remarkParse)

export type InlineMessageSegment=
  |{kind:'markdown';text:string}
  |{kind:'gallery';indices:number[];captions:(string|undefined)[]}

export type ParsedMessageImageRef={
  /** 0-based indices into `images` */
  indices:number[]
  /** Optional inline style/layout overrides parsed from query string (or merged with named group) */
  options?:MediaStyleOptions
  /** Named group key when referencing `attachment:group:NAME` */
  groupName?:string
  /** Original query string (without leading ?) for forwarding preservation */
  query?:string
}

function parseIndexList(spec:string):number[]|undefined{
  const parts=spec.split(',')
  if(!parts.length||parts.length>100)return undefined
  const out:number[]=[]
  for(const part of parts){
    const range=/^([1-9]\d*)-([1-9]\d*)$/.exec(part)
    if(range){
      const start=Number(range[1]),end=Number(range[2])
      if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||end<start||end-start>99)return undefined
      for(let n=start;n<=end;n++){
        out.push(n-1)
        if(out.length>100)return undefined
      }
      continue
    }
    const single=/^([1-9]\d*)$/.exec(part)
    if(!single)return undefined
    const n=Number(single[1])
    if(!Number.isSafeInteger(n))return undefined
    out.push(n-1)
    if(out.length>100)return undefined
  }
  return out.length?out:undefined
}

/**
 * Parse an inline attachment image URL:
 * - Classic single image: `attachment:1`
 * - Parameterized single image: `attachment:1?size=sm&maxHeight=300&align=center`
 * - Inline multi-image group / row / grid: `attachment:1,2,3?preset=row&columns=3`, `attachment:1-4?preset=grid-2x2`
 * - Named group from `layout.groups`: `attachment:group:hero` or `attachment:group:hero?size=md`
 */
export function parseMessageImageRef(url:string,layout?:MessageLayout,strict=false):ParsedMessageImageRef|undefined{
  if(!/^attachment:/i.test(url))return undefined
  const rest=url.slice('attachment:'.length)
  const qIdx=rest.indexOf('?')
  const target=qIdx>=0?rest.slice(0,qIdx):rest
  const query=qIdx>=0?rest.slice(qIdx+1):''
  const queryOptions=query?parseInlineMediaQuery(query,strict):undefined

  const groupMatch=/^group:([a-zA-Z0-9_-]{1,48})$/i.exec(target)
  if(groupMatch){
    const groupName=groupMatch[1]
    const spec=layout?.groups?.[groupName]
    if(!spec){
      if(strict)throw Error(`Inline image group attachment:group:${groupName} is not defined in layout.groups`)
      return {indices:[],groupName,options:queryOptions,query:query||undefined}
    }
    const {images,...groupStyle}=spec
    const merged:MediaStyleOptions={...groupStyle,...(queryOptions??{})}
    return {
      indices:images.map(n=>n-1),
      groupName,
      options:Object.keys(merged).length?merged:undefined,
      query:query||undefined,
    }
  }

  const indices=parseIndexList(target)
  if(!indices){
    if(strict)throw Error('Use attachment:1, attachment:1,2,3?preset=row&columns=3, attachment:1-4?preset=grid-2x2, or attachment:group:NAME; image numbering starts at 1')
    return undefined
  }
  return {
    indices,
    options:queryOptions&&Object.keys(queryOptions).length?queryOptions:undefined,
    query:query||undefined,
  }
}

/** Returns true if the URL is any syntactically valid `attachment:...` inline image reference (for Markdown urlTransform). */
export function isMessageImageUrl(url:string):boolean{
  if(!/^attachment:/i.test(url))return false
  const rest=url.slice('attachment:'.length)
  const qIdx=rest.indexOf('?')
  const target=qIdx>=0?rest.slice(0,qIdx):rest
  if(/^group:[a-zA-Z0-9_-]{1,48}$/i.test(target))return true
  return parseIndexList(target)!==undefined
}

/** Back-compat single-image 0-based index helper (`attachment:1` or `attachment:1?size=sm`). */
export function messageImageIndex(url:string){
  const parsed=parseMessageImageRef(url)
  if(!parsed||parsed.groupName||parsed.indices.length!==1)return undefined
  return parsed.indices[0]
}

function imageNodes(text:string,layout?:MessageLayout,strict=false){
  if(!/attachment:/i.test(text))return []
  const root=parser.parse(text) as Node,definitions=new Map<string,string>(),images:Node[]=[]
  const visit=(node:Node)=>{
    if(node.type==='definition'&&node.identifier&&node.url)definitions.set(node.identifier,node.url)
    if(node.type==='image'||node.type==='imageReference')images.push(node)
    node.children?.forEach(visit)
  }
  visit(root)
  const out:{node:Node;ref:ParsedMessageImageRef}[]=[]
  for(const node of images){
    const url=node.url??definitions.get(node.identifier??'')??''
    const ref=parseMessageImageRef(url,layout,strict)
    if(ref)out.push({node,ref})
  }
  return out
}

export function messageImageIndices(text:string,layout?:MessageLayout){
  const used=new Set<number>()
  for(const {ref} of imageNodes(text,layout))for(const idx of ref.indices)used.add(idx)
  return used
}

export function messageImageLabels(text:string,count:number,layout?:MessageLayout){
  const captions=new Map<number,string>()
  for(const {node,ref} of imageNodes(text,layout)){
    const perImg=ref.options?.captions
    ref.indices.forEach((imgIdx,pos)=>{
      if(!captions.has(imgIdx)){
        const label=perImg?.[pos]||(ref.indices.length===1?node.alt:node.alt)||''
        if(label)captions.set(imgIdx,label)
      }
    })
  }
  if(layout?.blocks){
    for(const block of layout.blocks){
      if(block.kind==='media'){
        block.images.forEach((n,pos)=>{
          const idx=n-1
          if(!captions.has(idx)){
            const label=block.captions?.[pos]??block.caption??''
            if(label)captions.set(idx,label)
          }
        })
      }
    }
  }
  if(layout?.gallery?.captions){
    layout.gallery.captions.forEach((label,idx)=>{
      if(label&&!captions.has(idx))captions.set(idx,label)
    })
  }
  return Array.from({length:count},(_,index)=>captions.size?captions.get(index)??'':text)
}

export function validateMessageImages(text:string,count:number,layout?:MessageLayout){
  for(const {ref} of imageNodes(text,layout,true)){
    for(const index of ref.indices){
      if(index>=count){
        throw Error('Inline image attachment:'+(index+1)+' has no matching images entry; use the distinct published image order, starting at 1')
      }
    }
  }
}

function serializeInlineQuery(options?:MediaStyleOptions):string{
  if(!options)return ''
  const params=new URLSearchParams()
  for(const key of ['preset','columns','size','maxWidth','maxHeight','aspect','fit','align','gap','radius'] as const){
    const val=options[key]
    if(val!==undefined)params.set(key,String(val))
  }
  return params.toString()
}

/** Forwarded images keep their positions and layout options; text-only forwards retain the image caption. */
export function remapMessageImages(text:string,offset:number|null,layout?:MessageLayout){
  const edits=imageNodes(text,layout).map(({node,ref})=>{
    const start=node.position?.start.offset,end=node.position?.end.offset
    if(start===undefined||end===undefined)return
    if(offset===null)return {start,end,value:node.alt??''}
    const escapedAlt=(node.alt??'').replace(/[\[\]\\]/g,'\\$&')
    const shifted=ref.indices.map(i=>i+offset+1).join(',')
    if(!shifted)return {start,end,value:node.alt??''}
    const qs=ref.groupName?serializeInlineQuery(ref.options):(ref.query??'')
    return {start,end,value:`![${escapedAlt}](attachment:${shifted}${qs?'?'+qs:''})`}
  }).filter((value):value is {start:number;end:number;value:string}=>!!value)
  for(const edit of edits.sort((a,b)=>b.start-a.start))text=text.slice(0,edit.start)+edit.value+text.slice(edit.end)
  return text
}

/**
 * Coalesce consecutive plain inline `![alt](attachment:N)` images (separated only by
 * whitespace or blank lines, with no prose in between) into unified multi-image gallery
 * segments so Markdown multi-photo replies automatically render as a clean Telegram-style
 * grid/album instead of giant vertical 1-by-1 stacks.
 *
 * Returns `null` when no coalescing is needed (fast path for standard single-image or prose text).
 */
export function segmentMessageWithInlineGalleries(
  text:string,
  layout?:MessageLayout,
):InlineMessageSegment[]|null{
  if(!/attachment:/i.test(text)||layout?.gallery?.preset==='stack')return null
  const root=parser.parse(text) as Node
  const children=root.children??[]
  if(!children.length)return null

  const definitions=new Map<string,string>()
  const collectDefs=(node:Node)=>{
    if(node.type==='definition'&&node.identifier&&node.url)definitions.set(node.identifier,node.url)
    node.children?.forEach(collectDefs)
  }
  collectDefs(root)

  const extractPlainImageRun=(node:Node):{index:number;alt?:string}[]|null=>{
    if(node.type!=='paragraph'||!node.children?.length)return null
    const items:{index:number;alt?:string}[]=[]
    for(const child of node.children){
      if(child.type==='text'){
        if((child.value??'').trim()!=='')return null
        continue
      }
      if(child.type==='break')continue
      if(child.type==='image'||child.type==='imageReference'){
        const url=child.url??definitions.get(child.identifier??'')??''
        const ref=parseMessageImageRef(url,layout)
        if(!ref||ref.groupName||ref.indices.length!==1)return null
        const opts=ref.options
        if(opts?.preset||opts?.size||opts?.maxWidth||opts?.maxHeight||opts?.align)return null
        items.push({index:ref.indices[0],alt:child.alt?.trim()||undefined})
        continue
      }
      return null
    }
    return items.length?items:null
  }

  const segments:InlineMessageSegment[]=[]
  let mdStart=0
  let runItems:{index:number;alt?:string}[]=[]
  let runStart=-1
  let runEnd=-1
  let coalesced=false

  const flushRun=()=>{
    if(runItems.length>=2&&runStart>=0&&runEnd>=runStart){
      const before=text.slice(mdStart,runStart)
      if(before.trim())segments.push({kind:'markdown',text:before})
      segments.push({
        kind:'gallery',
        indices:runItems.map(item=>item.index),
        captions:runItems.map(item=>item.alt),
      })
      mdStart=runEnd
      coalesced=true
    }
    runItems=[]
    runStart=-1
    runEnd=-1
  }

  for(const child of children){
    const start=child.position?.start.offset
    const end=child.position?.end.offset
    const extracted=start!==undefined&&end!==undefined?extractPlainImageRun(child):null
    if(extracted){
      if(runStart<0)runStart=start!
      runEnd=end!
      runItems.push(...extracted)
    }else{
      flushRun()
    }
  }
  flushRun()

  if(!coalesced)return null
  const tail=text.slice(mdStart)
  if(tail.trim())segments.push({kind:'markdown',text:tail})
  return segments
}
