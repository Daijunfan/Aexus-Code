import {interfaceLocale} from './i18n'

const dtfCache=new Map<string,Intl.DateTimeFormat>()
function getDtf(key:string,locale:string,options:Intl.DateTimeFormatOptions){
 const fullKey=locale+':'+key
 let fmt=dtfCache.get(fullKey)
 if(!fmt){fmt=new Intl.DateTimeFormat(locale,options);dtfCache.set(fullKey,fmt)}
 return fmt
}

/** Published UTC instants are displayed in the viewer's local zone, using 00–23 hours. */
export function formatMessageClock(value:number|string,seconds=false){
 return getDtf(seconds?'clock-s':'clock',interfaceLocale(),{hour:'2-digit',minute:'2-digit',...(seconds?{second:'2-digit'}:{}),hourCycle:'h23'}).format(new Date(value))
}

export function formatMessageDateTime(value:number|string,full=false){
 const date=new Date(value),sameYear=date.getFullYear()===new Date().getFullYear()
 return getDtf(full?'dt-full':sameYear?'dt-same':'dt-year',interfaceLocale(),{year:full||!sameYear?'numeric':undefined,month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',...(full?{second:'2-digit',timeZoneName:'shortOffset'}:{})}).format(date)
}

export function formatShortMonthDay(value:number|string|Date){
 const date=value instanceof Date?value:new Date(value)
 return getDtf('short-md',interfaceLocale(),{month:'short',day:'numeric'}).format(date)
}

export function formatMessageDateHeading(value:number|Date){
 const date=value instanceof Date?value:new Date(value),today=new Date()
 if(date.toDateString()===today.toDateString())return 'Today'
 const yesterday=new Date(today);yesterday.setDate(today.getDate()-1)
 if(date.toDateString()===yesterday.toDateString())return 'Yesterday'
 const sameYear=date.getFullYear()===today.getFullYear()
 return getDtf(sameYear?'heading-same':'heading-year',interfaceLocale(),{month:'long',day:'numeric',...(sameYear?{}:{year:'numeric'})}).format(date)
}
