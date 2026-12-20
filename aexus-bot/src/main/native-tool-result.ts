import type {WorkspacePdfImage} from '../shared/workspace-pdf'
import type {ChannelFetchPage} from '../shared/channel-fetch'

const isInlineImage=(value:unknown):value is {mimeType:string;data:string;[key:string]:unknown}=>
 !!value&&typeof value==='object'&&!Array.isArray(value)&&
 (value as Record<string,unknown>).kind!=='workspace-pdf-page'&&
 (value as Record<string,unknown>).kind!=='channel-messages'&&
 typeof (value as Record<string,unknown>).data==='string'&&((value as Record<string,unknown>).data as string).length>0&&
 typeof (value as Record<string,unknown>).mimeType==='string'&&/^image\/(png|jpeg|gif|webp)$/i.test((value as Record<string,unknown>).mimeType as string)

/** MCP and Pi use the same native text/image blocks; base64 never becomes model-visible prose. */
export function nativeToolResult(value:unknown){
 const result=value as {ok?:boolean;data?:ChannelFetchPage|WorkspacePdfImage|Record<string,unknown>;nativeMetadata?:unknown},page=result?.data
 if(result?.ok===true&&page?.kind==='workspace-pdf-page'){const {data,...metadata}=page as WorkspacePdfImage;return {content:[{type:'text' as const,text:JSON.stringify(result.nativeMetadata??{...result,data:metadata})},{type:'image' as const,mimeType:metadata.mimeType,data}]}}
 if(result?.ok===true&&isInlineImage(page)){const {data,...metadata}=page;return {content:[{type:'text' as const,text:JSON.stringify(result.nativeMetadata??{...result,data:metadata})},{type:'image' as const,mimeType:page.mimeType,data}]}}
 if(result?.ok!==true||page?.kind!=='channel-messages'||(page as ChannelFetchPage).mode!=='images')return {content:[{type:'text' as const,text:JSON.stringify(value)}]}
 const channelPage=page as ChannelFetchPage
 const metadata=result.nativeMetadata??{...result,data:{...channelPage,messages:channelPage.messages.map(message=>({...message,images:message.images?.map(({data,...image})=>image)}))}}
 const content:({type:'text';text:string}|{type:'image';data:string;mimeType:string})[]=[{type:'text',text:JSON.stringify(metadata)}]
 for(const message of channelPage.messages)for(const image of message.images??[])content.push({type:'text',text:`Message ${message.id}, image ${image.id}`},{type:'image',data:image.data,mimeType:image.mimeType})
 return {content}
}
