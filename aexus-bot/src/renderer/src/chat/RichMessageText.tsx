import {hasBuildApiMention,remarkMessageInline} from '../../../shared/message-inline-format'
import {hubEntityDomain,isHubEntityUri,parseHubEntityUri} from '../../../shared/hub-entity'
import {translate as t} from '../i18n'
import {createContext,memo,useContext,useMemo,useRef,useState,type ComponentProps,type ReactNode} from 'react'
import Markdown,{defaultUrlTransform,type ExtraProps} from 'react-markdown'
import {isMessageImageUrl} from '../../../shared/message-inline-images'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import {unified} from 'unified'
import {api} from '../api'
import {openHubQuickPeek} from '../navigation/hubActivityStore'
import {useHostRuntime} from '../runtime/hostContext'
import {MessageCodeBlock} from './MessageCodeBlock'
import {MathFormula} from './MathFormula'
import {BoundedLru} from '../utils/boundedLru'
import '../styles/rich-message-text.css'

const REMARK_PLUGINS=[remarkGfm,remarkMath,remarkMessageInline]
const PRIVATE_PLUGINS:NonNullable<Parameters<typeof Markdown>[0]['remarkPlugins']>=[remarkGfm,remarkMath,[remarkMessageInline,{buildApiMentions:true}]]
const PLAIN_PROSE_UNSAFE=/[*_`~[\]()<>\\$#|!&\n\t+]/
const PLAIN_PROSE_URL=/(?:https?|mailto|file|aexus|mission|mininotion):|www\./i
const PLAIN_PROSE_LIST=/^\s*(?:\d+\.|[-])\s/
const MAX_CACHEABLE_MARKDOWN_LENGTH=80_000
const STREAM_SPLIT_MIN_LENGTH=480
const REF_DEFINITION_OR_FOOTNOTE_RE=/^\s*\[[^\]]+\]:\s+|\[\^/m
const LIST_ITEM_START_RE=/^(?:[-*+]|\d+[.)])\s/

const mathDelimiterCache=new BoundedLru<string,string>(1500)
const richMarkdownTreeCache=new BoundedLru<string,ReactNode>(1500)
const recentTailTreeCache=new BoundedLru<string,ReactNode>(64)
const finalizedSegmentsCache=new BoundedLru<string,StreamSegment[]>(256)

const perfStats={
  fullParses:0,
  segmentParses:0,
  mathParses:0,
  splitCalls:0,
  splitLinesScanned:0,
}

export function getRichMarkdownPerfStats(){
  return {...perfStats}
}

export function resetRichMarkdownPerfStats(){
  perfStats.fullParses=0
  perfStats.segmentParses=0
  perfStats.mathParses=0
  perfStats.splitCalls=0
  perfStats.splitLinesScanned=0
}

type MarkdownNode={type:string;position?:{start:{offset?:number};end:{offset?:number}};children?:MarkdownNode[]}
const delimiterParser=unified().use(remarkParse).use(remarkGfm).use(remarkMath)

/** Adapt TeX delimiters only outside Markdown code, HTML, links and existing math. */
export function mathMarkdown(text:string):string{
  if(!/\\[([]/.test(text))return text
  if(text.length<=MAX_CACHEABLE_MARKDOWN_LENGTH){
    const cached=mathDelimiterCache.get(text)
    if(cached!==undefined)return cached
  }
  perfStats.mathParses++
  const protectedRanges:[number,number][]=[]
  const visit=(node:MarkdownNode)=>{
    if(['code','inlineCode','html','link','image','definition','math','inlineMath'].includes(node.type)){
      const start=node.position?.start.offset,end=node.position?.end.offset
      if(start!==undefined&&end!==undefined)protectedRanges.push([start,end])
    }else node.children?.forEach(visit)
  }
  visit(delimiterParser.parse(text) as MarkdownNode)
  const escaped=(at:number)=>{let count=0;while(at>0&&text[--at]==='\\')count++;return count%2===1}
  const adapted=text.replace(/\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]/g,(raw,inline:string|undefined,block:string|undefined,offset:number)=>{
    if(escaped(offset)||escaped(offset+raw.length-2)||protectedRanges.some(([start,end])=>start<offset+raw.length&&end>offset))return raw
    const value=inline??block??''
    // A dollar in the expression would introduce a second Markdown delimiter grammar.
    if(value.includes('$'))return raw
    return inline!==undefined?'$'+value+'$':'\n\n$$\n'+value.trim()+'\n$$\n\n'
  })
  if(text.length<=MAX_CACHEABLE_MARKDOWN_LENGTH)mathDelimiterCache.set(text,adapted)
  return adapted
}

export type StreamSegment={raw:string;offset:number;frozen:boolean}

export type StreamSplitCursor={
  text:string
  frozenSegments:StreamSegment[]
  scanFrom:number
  hasRefOrFootnote:boolean
  lastSegments:StreamSegment[]
}

export function createStreamSplitCursor():StreamSplitCursor{
  return {
    text:'',
    frozenSegments:[],
    scanFrom:0,
    hasRefOrFootnote:false,
    lastSegments:[],
  }
}

const defaultSplitCursor=createStreamSplitCursor()

/**
 * Splits streaming Markdown into closed, top-level prefix blocks + active tail block
 * using an incremental prefix boundary cursor so each new streaming token chunk scans
 * only the active tail in O(tail) rather than re-scanning settled prefix blocks.
 */
export function splitStreamingMarkdown(text:string,cursor:StreamSplitCursor=defaultSplitCursor):StreamSegment[]{
  perfStats.splitCalls++
  if(cursor.text===text&&cursor.lastSegments.length>0){
    return cursor.lastSegments
  }

  if(text.length<STREAM_SPLIT_MIN_LENGTH){
    const single=[{raw:text,offset:0,frozen:false}]
    cursor.text=text
    cursor.frozenSegments=[]
    cursor.scanFrom=0
    cursor.hasRefOrFootnote=REF_DEFINITION_OR_FOOTNOTE_RE.test(text)
    cursor.lastSegments=single
    return single
  }

  const canResume=
    cursor.text.length>0&&
    text.length>=cursor.text.length&&
    cursor.scanFrom<=cursor.text.length&&
    text.startsWith(cursor.text)

  if(canResume){
    if(cursor.hasRefOrFootnote){
      const single=[{raw:text,offset:0,frozen:false}]
      cursor.text=text
      cursor.lastSegments=single
      return single
    }
    const tailCheckStart=Math.max(0,cursor.text.length-80)
    const lineAlignedStart=tailCheckStart===0?0:text.lastIndexOf('\n',tailCheckStart)+1
    if(REF_DEFINITION_OR_FOOTNOTE_RE.test(text.slice(lineAlignedStart))){
      const single=[{raw:text,offset:0,frozen:false}]
      cursor.text=text
      cursor.frozenSegments=[]
      cursor.scanFrom=0
      cursor.hasRefOrFootnote=true
      cursor.lastSegments=single
      return single
    }
  }else if(REF_DEFINITION_OR_FOOTNOTE_RE.test(text)){
    const single=[{raw:text,offset:0,frozen:false}]
    cursor.text=text
    cursor.frozenSegments=[]
    cursor.scanFrom=0
    cursor.hasRefOrFootnote=true
    cursor.lastSegments=single
    return single
  }

  const frozenSegments:StreamSegment[]=canResume?cursor.frozenSegments.slice():[]
  let segStart=canResume?cursor.scanFrom:0
  let pos=segStart
  let fenceChar:''|'`'|'~'=''
  let fenceLen=0
  let inDollarMath=false
  let inBracketMath=false
  let prevWasBlank=false
  let blankRunStart=-1
  let segBlockKind:''|'list'|'blockquote'|'other'=''
  const len=text.length

  while(pos<len){
    perfStats.splitLinesScanned++
    const nl=text.indexOf('\n',pos)
    const lineEnd=nl===-1?len:nl
    const hasCr=lineEnd>pos&&text.charCodeAt(lineEnd-1)===13
    const line=text.slice(pos,hasCr?lineEnd-1:lineEnd)
    const trimmed=line.trim()

    if(fenceChar){
      const closeRe=fenceChar==='`'?/^ {0,3}(`{3,})\s*$/:/^ {0,3}(~{3,})\s*$/
      const m=closeRe.exec(line)
      if(m&&m[1].length>=fenceLen){
        fenceChar=''
        fenceLen=0
      }
      prevWasBlank=false
    }else if(inDollarMath){
      if(trimmed.endsWith('$$'))inDollarMath=false
      prevWasBlank=false
    }else if(inBracketMath){
      if(line.includes('\\]'))inBracketMath=false
      prevWasBlank=false
    }else if(trimmed.length===0){
      if(!prevWasBlank){
        prevWasBlank=true
        blankRunStart=pos
      }
    }else{
      const nextIsList=LIST_ITEM_START_RE.test(line)
      const nextIsQuote=line.charCodeAt(0)===62
      const continuesLooseBlock=(segBlockKind==='list'&&nextIsList)||(segBlockKind==='blockquote'&&nextIsQuote)
      // Safe boundary: after >=1 blank line, outside fences/math/loose-lists, next block starts at column 0 and is not a setext underline.
      if(
        prevWasBlank&&
        blankRunStart>segStart&&
        !continuesLooseBlock&&
        line.charCodeAt(0)!==32&&
        line.charCodeAt(0)!==9&&
        !/^(?:=+|-+)\s*$/.test(trimmed)
      ){
        frozenSegments.push({raw:text.slice(segStart,blankRunStart),offset:segStart,frozen:true})
        segStart=pos
        segBlockKind=''
      }
      prevWasBlank=false
      if(!segBlockKind){
        segBlockKind=nextIsList?'list':nextIsQuote?'blockquote':'other'
      }else if(!nextIsList&&!nextIsQuote&&line.charCodeAt(0)!==32&&line.charCodeAt(0)!==9){
        segBlockKind='other'
      }
      const openFence=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if(openFence){
        const ch=openFence[1][0] as '`'|'~'
        const rest=openFence[2]
        if(!(ch==='`'&&rest.includes('`'))){
          fenceChar=ch
          fenceLen=openFence[1].length
        }
      }else if(/^ {0,3}\$\$/.test(line)&&!(trimmed.length>4&&trimmed.endsWith('$$'))){
        inDollarMath=true
      }else if(line.includes('\\[')&&!line.includes('\\]')){
        inBracketMath=true
      }
    }

    if(nl===-1)break
    pos=nl+1
  }

  const segments:StreamSegment[]=[...frozenSegments,{raw:text.slice(segStart),offset:segStart,frozen:false}]
  cursor.text=text
  cursor.frozenSegments=frozenSegments
  cursor.scanFrom=segStart
  cursor.hasRefOrFootnote=false
  cursor.lastSegments=segments
  return segments
}

type RichRenderEnv={
  stateKey:string
  baseOffset:number
  images:boolean
  markdown:string
  onOpenLink?:(url:string)=>void
  renderImage?:(url:string,alt:string)=>ReactNode
}
const RichRenderContext=createContext<RichRenderEnv>({stateKey:'body',baseOffset:0,images:true,markdown:''})

function resolveSafeExternalHref(rawHref:string|undefined):string|null{
  if(!rawHref)return null
  const trimmed=rawHref.trim()
  if(!trimmed)return null
  try{
    const parsed=new URL(trimmed)
    if(parsed.protocol!=='http:'&&parsed.protocol!=='https:'&&parsed.protocol!=='mailto:')return null
    return trimmed
  }catch{
    return null
  }
}

export function parseEditorFileHref(rawHref:string|undefined):{path:string;line?:number}|null{
  if(!rawHref)return null
  const trimmed=rawHref.trim()
  if(!trimmed||!/^file:/i.test(trimmed))return null
  try{
    const parsed=new URL(trimmed)
    if(parsed.protocol!=='file:')return null
    if(parsed.hostname!==''&&parsed.hostname!=='localhost')return null
    let filePath=decodeURIComponent(parsed.pathname)
    if(/^\/[A-Za-z]:\//.test(filePath))filePath=filePath.slice(1)
    let line:number|undefined
    if(parsed.hash){
      const hashMatch=/^#(?:L)?(\d+)(?:C\d+|-\d+|-L\d+)?$/i.exec(parsed.hash)
      if(hashMatch){
        const n=Number(hashMatch[1])
        if(Number.isInteger(n)&&n>0)line=n
      }
    }
    if(line===undefined){
      const suffixMatch=/^(.*[^/\\]):(\d+)(?::\d+)?$/.exec(filePath)
      if(suffixMatch&&!/^[A-Za-z]$/.test(suffixMatch[1])){
        const n=Number(suffixMatch[2])
        if(Number.isInteger(n)&&n>0){
          filePath=suffixMatch[1]
          line=n
        }
      }
    }
    if(!filePath||/[\u0000-\u001f]/.test(filePath))return null
    return line!==undefined?{path:filePath,line}:{path:filePath}
  }catch{
    return null
  }
}

// Stable module-level components allow parsed Markdown element trees to be cached across virtualized remounts.
function MessageAnchor({href,title,children}:ComponentProps<'a'>){
  const {onOpenLink}=useContext(RichRenderContext)
  const host=useHostRuntime()
  const openInEditor=host.callbacks.onOpenFileInEditor
  if(href&&isHubEntityUri(href)){
    const parsed=parseHubEntityUri(href)
    if(parsed){
      const domain=hubEntityDomain(parsed)
      return (
        <a
          href={href}
          title={title}
          className="aexus-provenance-link aexus-inline-link is-inapp"
          data-source-view={domain}
          data-link-kind="inapp"
          data-aexus-uri={href}
          onClick={event=>{
            event.preventDefault()
            event.stopPropagation()
            if(onOpenLink){
              onOpenLink(href)
              return
            }
            const mode=event.altKey?'peek':'jump'
            if(mode==='peek')openHubQuickPeek({ref:parsed})
            void import('../navigation/hubRouter').then(mod=>mode==='jump'?mod.openHubEntity(parsed,{mode:'jump'}):mod.prefetchHubEntityPreview(parsed)).catch(()=>{})
          }}
          onKeyDown={event=>{
            if(event.defaultPrevented)return
            if(event.key==='Enter'||event.key===' '){
              event.preventDefault()
              event.stopPropagation()
              if(onOpenLink){onOpenLink(href);return}
              const mode=event.altKey?'peek':'jump'
              if(mode==='peek')openHubQuickPeek({ref:parsed})
              void import('../navigation/hubRouter').then(mod=>mode==='jump'?mod.openHubEntity(parsed,{mode:'jump'}):mod.prefetchHubEntityPreview(parsed)).catch(()=>{})
            }
          }}
        >
          {children}
        </a>
      )
    }
  }
  const editorTarget=openInEditor&&href?parseEditorFileHref(href):null
  if(openInEditor&&editorTarget){
    return (
      <a
        href={href}
        title={title??editorTarget.path}
        className="aexus-inline-link is-inapp"
        data-link-kind="editor-file"
        data-editor-path={editorTarget.path}
        data-editor-line={editorTarget.line}
        onClick={event=>{
          event.preventDefault()
          event.stopPropagation()
          openInEditor(editorTarget)
        }}
      >
        {children}
      </a>
    )
  }
  const safeHref=resolveSafeExternalHref(href)
  if(safeHref){
    const openExternal=(event:{preventDefault:()=>void})=>{
      event.preventDefault()
      if(onOpenLink)onOpenLink(safeHref)
      else void api.openExternal(safeHref).catch(()=>{})
    }
    return (
      <a
        href={safeHref}
        title={title}
        rel="noreferrer"
        className="aexus-inline-link is-external"
        data-link-kind="external"
        onClick={openExternal}
        onAuxClick={event=>{
          if(event.button===1)openExternal(event)
        }}
      >
        {children}
      </a>
    )
  }
  return <span>{children}</span>
}

function MessageInlineImage({src,alt}:ComponentProps<'img'>){
  const {renderImage,images}=useContext(RichRenderContext)
  return renderImage?.(String(src??''),alt??'')??(images?<img src={src} alt={alt}/>:null)
}

function MessageInlineCode({node,className:codeClassName,children}:ComponentProps<'code'>&ExtraProps){
  const {markdown}=useContext(RichRenderContext)
  if(!codeClassName?.split(' ').includes('math-inline'))return <code className={codeClassName}>{children}</code>
  const start=node?.position?.start.offset,end=node?.position?.end.offset
  // Common prices such as "$5 and $10" are prose, not a formula ending before a digit.
  if(start!==undefined&&end!==undefined&&markdown[start+1]!=='$'&&/\d/.test(markdown[end]??'')){
    return <span>{markdown.slice(start,end)}</span>
  }
  return <MathFormula text={String(children)}/>
}

function MessagePre({node,children,...props}:ComponentProps<'pre'>&ExtraProps){
  const {stateKey,baseOffset}=useContext(RichRenderContext)
  const child=node?.children[0]
  if(child?.type!=='element'||child.tagName!=='code')return <pre {...props}>{children}</pre>
  const classes=Array.isArray(child.properties.className)?child.properties.className:[],text=child.children.map(n=>n.type==='text'?n.value:'').join('')
  if(classes.includes('language-math'))return <MathFormula display text={text}/>
  const language=classes.find(value=>typeof value==='string'&&value.startsWith('language-'))?.toString().slice(9)
  // mdast-util-to-hast adds one structural newline to nonempty code values.
  return <MessageCodeBlock text={text.replace(/\n$/,'')} language={language} stateKey={stateKey+':'+(baseOffset+(node?.position?.start.offset??0))}/>
}

function MessageSpoiler({children}:ComponentProps<'span'>){const [revealed,setRevealed]=useState(false);return <span className="message-spoiler" data-revealed={revealed} role={revealed?undefined:'button'} tabIndex={revealed?undefined:0} aria-label={revealed?undefined:t('Reveal hidden text')} onClick={()=>setRevealed(true)} onKeyDown={event=>{if(!revealed&&['Enter',' '].includes(event.key)){event.preventDefault();setRevealed(true)}}}><span aria-hidden={!revealed}>{children}</span></span>}
function MessageSpan({node,children}:ComponentProps<'span'>&ExtraProps){
  if(node?.properties['data-capability']==='build-api')return <span className="mention-pill is-build-api" data-capability="build-api">{children}</span>
  return node?.properties['data-message-spoiler']==='true'?<MessageSpoiler key={node?.position?.start?.offset??'spoiler'}>{children}</MessageSpoiler>:<span>{children}</span>}

const STATIC_COMPONENTS={
  a:MessageAnchor,
  img:MessageInlineImage,
  code:MessageInlineCode,
  pre:MessagePre,
  span:MessageSpan,
}
const isAllowedEditorFileUrl=(url:string)=>parseEditorFileHref(url)!==null
const transformUrlDefault=(url:string,key:string)=>key==='href'&&isHubEntityUri(url)?url.trim():defaultUrlTransform(url)
const transformUrlEditor=(url:string,key:string)=>key==='href'&&(isHubEntityUri(url)||isAllowedEditorFileUrl(url))?url.trim():defaultUrlTransform(url)
const transformUrlWithInlineImages=(url:string,key:string)=>key==='src'&&isMessageImageUrl(url)?url:key==='href'&&isHubEntityUri(url)?url.trim():defaultUrlTransform(url)
const transformUrlWithInlineImagesAndEditor=(url:string,key:string)=>key==='src'&&isMessageImageUrl(url)?url:key==='href'&&(isHubEntityUri(url)||isAllowedEditorFileUrl(url))?url.trim():defaultUrlTransform(url)

const StreamingSegmentView=memo(function StreamingSegmentView({raw,offset,frozen,stateKey,images,allowEditorFiles,buildApiMentions,onOpenLink,renderImage}:{raw:string;offset:number;frozen:boolean;stateKey:string;images:boolean;allowEditorFiles:boolean;buildApiMentions:boolean;onOpenLink?:(url:string)=>void;renderImage?:(url:string,alt:string)=>ReactNode}){
  const markdown=useMemo(()=>mathMarkdown(raw),[raw])
  const hasRenderImage=Boolean(renderImage)
  const env=useMemo<RichRenderEnv>(()=>({stateKey,baseOffset:offset,images,markdown,onOpenLink,renderImage}),[stateKey,offset,images,markdown,onOpenLink,renderImage])
  const tree=useMemo(()=>{
    const cacheableLen=markdown.length<=MAX_CACHEABLE_MARKDOWN_LENGTH
    const cacheKey=(buildApiMentions?'1':'0')+(hasRenderImage?'1':'0')+(allowEditorFiles?'1\u0000':'0\u0000')+markdown
    if(cacheableLen){
      const cached=richMarkdownTreeCache.get(cacheKey)??recentTailTreeCache.get(cacheKey)
      if(cached!==undefined){
        if(frozen)richMarkdownTreeCache.set(cacheKey,cached)
        return cached
      }
    }
    perfStats.segmentParses++
    const built=Markdown({
      remarkPlugins:buildApiMentions?PRIVATE_PLUGINS:REMARK_PLUGINS,
      urlTransform:hasRenderImage?(allowEditorFiles?transformUrlWithInlineImagesAndEditor:transformUrlWithInlineImages):(allowEditorFiles?transformUrlEditor:transformUrlDefault),
      components:STATIC_COMPONENTS,
      children:markdown,
    })
    if(cacheableLen){
      if(frozen)richMarkdownTreeCache.set(cacheKey,built)
      else recentTailTreeCache.set(cacheKey,built)
    }
    return built
  },[frozen,hasRenderImage,allowEditorFiles,buildApiMentions,markdown])
  return <RichRenderContext.Provider value={env}>{tree}</RichRenderContext.Provider>
})

/** Shared display only: callers retain the original text for copy, save and forwarding. */
export const RichMessageText=memo(function RichMessageText({text,className='',images=true,onOpenLink,quoteText=false,stateKey='body',streaming=false,buildApiMentions=false,renderImage}:{text:string;buildApiMentions?:boolean;className?:string;images?:boolean;onOpenLink?:(url:string)=>void;quoteText?:boolean;stateKey?:string;streaming?:boolean;renderImage?:(url:string,alt:string)=>ReactNode}){
  const host=useHostRuntime()
  const allowEditorFiles=Boolean(host.callbacks.onOpenFileInEditor)
  const splitCursorRef=useRef<StreamSplitCursor|null>(null)
  if(!splitCursorRef.current)splitCursorRef.current=createStreamSplitCursor()
  const hadStreamingRef=useRef(false)

  const trimmed=text.trim()
  const isPlainProse=!renderImage&&!streaming&&trimmed.length>0&&!(buildApiMentions&&hasBuildApiMention(trimmed))&&!PLAIN_PROSE_UNSAFE.test(trimmed)&&!PLAIN_PROSE_URL.test(trimmed)&&!PLAIN_PROSE_LIST.test(trimmed)

  const streamingSegments=useMemo(()=>{
    if(!streaming)return null
    return splitStreamingMarkdown(text,splitCursorRef.current!)
  },[streaming,text])

  if(streaming){
    hadStreamingRef.current=true
  }

  // Reuse settled streaming block trees upon streaming -> !streaming completion (and remounts) without re-parsing full text.
  const finalizedSegments=useMemo(()=>{
    if(streaming||isPlainProse)return null
    if(text.length<=MAX_CACHEABLE_MARKDOWN_LENGTH){
      const cachedFinal=finalizedSegmentsCache.get(text)
      if(cachedFinal)return cachedFinal
    }
    if(!hadStreamingRef.current)return null
    const cur=splitCursorRef.current!
    const segs=cur.text===text&&cur.lastSegments.length>0?cur.lastSegments:splitStreamingMarkdown(text,cur)
    if(segs.length<=1)return null
    const frozenAll=segs.map(seg=>seg.frozen?seg:{...seg,frozen:true})
    if(text.length<=MAX_CACHEABLE_MARKDOWN_LENGTH){
      finalizedSegmentsCache.set(text,frozenAll)
    }
    return frozenAll
  },[streaming,isPlainProse,text])

  const useSegmentedView=Boolean((streaming&&streamingSegments)||(!streaming&&finalizedSegments))
  const markdown=useMemo(()=>useSegmentedView||isPlainProse?text:mathMarkdown(text),[text,useSegmentedView,isPlainProse])
  const hasRenderImage=Boolean(renderImage)
  const env=useMemo<RichRenderEnv>(()=>({stateKey,baseOffset:0,images,markdown,onOpenLink,renderImage}),[stateKey,images,markdown,onOpenLink,renderImage])
  const renderedTree=useMemo(()=>{
    if(isPlainProse||useSegmentedView)return null
    const canCache=markdown.length<=MAX_CACHEABLE_MARKDOWN_LENGTH
    const cacheKey=(buildApiMentions?'1':'0')+(hasRenderImage?'1':'0')+(allowEditorFiles?'1\u0000':'0\u0000')+markdown
    if(canCache){
      const cached=richMarkdownTreeCache.get(cacheKey)??recentTailTreeCache.get(cacheKey)
      if(cached!==undefined){
        richMarkdownTreeCache.set(cacheKey,cached)
        return cached
      }
    }
    perfStats.fullParses++
    const tree=Markdown({
      remarkPlugins:buildApiMentions?PRIVATE_PLUGINS:REMARK_PLUGINS,
      urlTransform:hasRenderImage?(allowEditorFiles?transformUrlWithInlineImagesAndEditor:transformUrlWithInlineImages):(allowEditorFiles?transformUrlEditor:transformUrlDefault),
      components:STATIC_COMPONENTS,
      children:markdown,
    })
    if(canCache)richMarkdownTreeCache.set(cacheKey,tree)
    return tree
  },[isPlainProse,useSegmentedView,hasRenderImage,allowEditorFiles,buildApiMentions,markdown])

  if(isPlainProse){
    return <div className={'rich-message-text markdown '+className} data-quote-text={quoteText||undefined}><p>{trimmed}</p></div>
  }
  const activeSegments=streaming?streamingSegments:finalizedSegments
  if(activeSegments){
    return (
      <div className={'rich-message-text markdown '+className} data-quote-text={quoteText||undefined}>
        {activeSegments.map(seg=>(
          <StreamingSegmentView
            key={seg.offset}
            raw={seg.raw}
            offset={seg.offset}
            frozen={seg.frozen}
            stateKey={stateKey}
            images={images}
            allowEditorFiles={allowEditorFiles}
            buildApiMentions={buildApiMentions}
            onOpenLink={onOpenLink}
            renderImage={renderImage}
          />
        ))}
      </div>
    )
  }
  return <div className={'rich-message-text markdown '+className} data-quote-text={quoteText||undefined}><RichRenderContext.Provider value={env}>{renderedTree}</RichRenderContext.Provider></div>
})
