const graphemes=new Intl.Segmenter(undefined,{granularity:'grapheme'})
/** Only 1–3 complete emoji graphemes get the expressive bubble treatment. */
export function emojiCount(text:string){
 const trimmed=text.trim()
 if(!trimmed||trimmed.length>64)return undefined
 const parts=[...graphemes.segment(trimmed)].map(part=>part.segment).filter(part=>part.trim())
 return parts.length>0&&parts.length<=3&&parts.every(part=>/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(part)&&/^[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\uFE0F\u20e3\d#*\u{E0020}-\u{E007F}]+$/u.test(part))?parts.length:undefined
}

type Groupable={id:string;author:string;time?:number|null;break?:boolean;breakBefore?:boolean}
export type BubbleGroup='single'|'first'|'middle'|'last'

/** Group only adjacent, visible messages with a known, same-day time interval. */
export function messageGroups(items:Groupable[]):Map<string,BubbleGroup>{
  const joins=(a?:Groupable,b?:Groupable)=>!!a&&!!b&&!a.break&&!b.break&&!b.breakBefore&&a.author===b.author&&!!a.time&&!!b.time&&b.time>=a.time&&b.time-a.time<5*60_000&&new Date(a.time).toDateString()===new Date(b.time).toDateString()
  return new Map(items.map((item,index)=>{
    const previous=joins(items[index-1],item),next=joins(item,items[index+1])
    return [item.id,previous?(next?'middle':'last'):(next?'first':'single')]
  }))
}

/** Long text and illustrated reports share one reading measure; brief replies & photo-grid captions stay compact. */
export const messageLayout=(text:string)=>{
  if(/!\[[^\]]*\]\(attachment:[^)]+\)/i.test(text)){
    const proseLines=text.replace(/!\[[^\]]*\]\(attachment:[^)]+\)/gi,'').split('\n').map(line=>line.trim()).filter(Boolean)
    const proseLength=proseLines.reduce((sum,line)=>sum+line.length,0)
    return proseLength>160||proseLines.length>3?'reading':'compact'
  }
  return text.trim().length>160||text.includes('\n')?'reading':'compact'
}
