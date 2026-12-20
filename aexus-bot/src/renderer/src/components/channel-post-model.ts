import type {ChannelPlugin,ChannelPost} from '../../../shared/channels'

export type ChannelFeedView='conversation'|'board'|'posts'

/** One presentation category per Telegram channel / X author / YouTube author.
 * These are projections of retained posts, never new subscriptions or stored entities.
 */
export class ChannelPostSource {
 readonly key:string
 readonly id:string
 readonly platform:ChannelPlugin
 readonly name:string
 readonly posts:ChannelPost[]=[]
 constructor(post:ChannelPost){
  this.id=post.sourceId;this.platform=post.plugin;this.key=post.plugin+':'+post.sourceId
  this.name=post.sourceName||post.authorName||post.sourceId
 }
 static collect(posts:readonly ChannelPost[]):ChannelPostSource[]{
  const sources=new Map<string,ChannelPostSource>()
  for(const post of posts){
   const key=post.plugin+':'+post.sourceId
   let source=sources.get(key)
   if(!source){source=new ChannelPostSource(post);sources.set(key,source)}
   source.posts.push(post)
  }
  return [...sources.values()]
 }
}

export const postPhotos=(post:ChannelPost)=>post.media.filter(media=>media.id!==post.avatarMediaId&&!post.files?.some(file=>file.thumbnailMediaId===media.id)&&media.mimeType.startsWith('image/'))

const normalizeHeadingForCompare=(value:string)=>value.trim().replace(/^#{1,6}\s*/,'').replace(/(?:\.\.\.|…)+$/,'').replace(/\s+/g,' ').trim().toLowerCase()

/**
 * Strips a leading Markdown heading (or standalone title line) from `body` when it duplicates `title`,
 * preventing back-to-back duplicate headings across Channel, Posts, Board, and Ask Bot previews.
 */
export function stripDuplicateLeadingHeading(body:string,title?:string):string{
 if(!body||!title?.trim())return body
 const normalizedTitle=normalizeHeadingForCompare(title)
 if(!normalizedTitle)return body
 const normalizedBody=body.replace(/\r\n?/g,'\n')
 const leadingMatch=/^\s*(#{1,6}\s+)?([^\n]+)(?:\n+|$)/.exec(normalizedBody)
 if(!leadingMatch)return body
 const hasHeadingMarker=Boolean(leadingMatch[1])
 const firstLineNorm=normalizeHeadingForCompare(leadingMatch[2])
 if(firstLineNorm!==normalizedTitle)return body
 const rest=normalizedBody.slice(leadingMatch[0].length)
 if(hasHeadingMarker||!rest.trim()||/^\s*[^\n]+\n\s*\n/.test(normalizedBody)){
  return rest.replace(/^\s*\n/,'')
 }
 return body
}

/** True when `title` duplicates the start of `body` (ignoring leading `#` Markdown markers) across all platforms. */
export function titleDuplicatesBodyStart(title?:string,body?:string):boolean{
 const t=title?.trim()??''
 const b=body?.trim()??''
 if(!t||!b)return false
 const normTitle=normalizeHeadingForCompare(t)
 const normBody=normalizeHeadingForCompare(b)
 if(!normTitle||!normBody)return false
 return normBody===normTitle||normBody.startsWith(normTitle)
}

/** Compact text only; full Markdown remains untouched in the conversation. */
export const postExcerpt=(text:string,title?:string)=>stripDuplicateLeadingHeading(text,title).replace(/!\[[^\]]*\]\([^)]*\)/g,'').replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/(^|\n)\s{0,3}(?:#{1,6}|>)\s*/g,' ').replace(/\*\*|__|~~|`/g,'').replace(/\s+/g,' ').trim()
export const newestPosts=(posts:readonly ChannelPost[])=>[...posts].sort((a,b)=>b.publishedAt-a.publishedAt||b.id.localeCompare(a.id))
