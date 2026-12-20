import {DEMON_CHARACTERS} from './demon-slayer-avatars'
import {KARA_CHARACTERS} from './garden-of-sinners-avatars'
import {AVATARS,AVATAR_LABELS,SELECTABLE_AVATARS,DEFAULT_AVATAR,LEGACY_AVATARS,FATE_CHARACTERS,TITAN_CHARACTERS,HUNTER_CHARACTERS,SPRITE_COLORS,currentAvatar,type AvatarKind} from './office'

export const ANIME_COLLECTION = 'anime-companions' as const
export const ANIME_COLLECTION_EDITION=3 as const
export type AvatarCatalogState={revision:number;enabled:AvatarKind[];collection?:typeof ANIME_COLLECTION;edition?:2|typeof ANIME_COLLECTION_EDITION}
export const enabledAvatarIds=(catalog?:AvatarCatalogState):readonly AvatarKind[]=>catalog?.enabled?.length?catalog.enabled:SELECTABLE_AVATARS

export function distributePortraits(available:readonly AvatarKind[],assigned:readonly (AvatarKind|undefined)[]) {
  const counts=new Map<AvatarKind,number>()
  for(const id of assigned)if(id)counts.set(id,(counts.get(id)??0)+1)
  return ()=>{
    const next=available.reduce((best,id)=>(counts.get(id)??0)<(counts.get(best)??0)?id:best,available[0]??DEFAULT_AVATAR)
    counts.set(next,(counts.get(next)??0)+1)
    return next
  }
}
export function randomAvatar(available:readonly AvatarKind[]=SELECTABLE_AVATARS){
  if(!available.length)throw Error('No enabled character; ask the user or Secretary to enable one with avatar.update')
  return available[Math.floor(Math.random()*available.length)]
}
/** Saved appearances remain intact. An unavailable skin uses a stable enabled counterpart. */
export function displayAvatar(avatar:AvatarKind=DEFAULT_AVATAR,available:readonly AvatarKind[]=SELECTABLE_AVATARS):AvatarKind{
  const id=currentAvatar(avatar)
  if(available.includes(id))return id
  const chibi=id.replace(/-anime$/,'-chibi') as AvatarKind
  if(available.includes(chibi))return chibi
  const seed=[...id].reduce((n,char)=>(n*31+char.charCodeAt(0))>>>0,0)
  return available[seed%available.length]??DEFAULT_AVATAR
}

export type AvatarStyle='default'|'anime'|'chibi'
export type AvatarSelection={avatar?:string;character?:string;avatarStyle?:string}
const normalize=(value:string)=>value.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[\s·._-]+/g,'')
const styleNames={default:['default','默认'],anime:['anime','original','原版','原作','原作风格'],chibi:['chibi','cute','可爱','可爱版','q版']}
function styleValue(value?:string):AvatarStyle|undefined{
  if(value===undefined)return
  if(typeof value!=='string')throw Error('avatarStyle must be default, anime or chibi')
  const found=(Object.keys(styleNames) as AvatarStyle[]).find(style=>styleNames[style].includes(value.toLowerCase()))
  if(!found)throw Error('avatarStyle must be default, anime or chibi')
  return found
}
const CHARACTER_EN_NAMES: Record<string, string> = {
  // Fate (21)
  saber: 'Saber',
  archer: 'Archer',
  'cu-chulainn': 'Cú Chulainn',
  medusa: 'Medusa',
  medea: 'Medea',
  sasaki: 'Sasaki Kojirō',
  'cursed-arm': 'Hassan of the Cursed Arm',
  heracles: 'Heracles',
  gilgamesh: 'Gilgamesh',
  diarmuid: 'Diarmuid Ua Duibhne',
  iskandar: 'Iskandar',
  gilles: 'Gilles de Rais',
  'hundred-faces': 'Hassan of the Hundred Personas',
  lancelot: 'Lancelot',
  shirou: 'Shirou Emiya',
  rin: 'Rin Tohsaka',
  sakura: 'Sakura Matou',
  illya: 'Illyasviel von Einzbern',
  kiritsugu: 'Kiritsugu Emiya',
  kirei: 'Kirei Kotomine',
  waver: 'Waver Velvet',
  // Attack on Titan (19)
  eren: 'Eren Yeager',
  mikasa: 'Mikasa Ackerman',
  armin: 'Armin Arlert',
  levi: 'Levi Ackerman',
  erwin: 'Erwin Smith',
  hange: 'Hange Zoë',
  jean: 'Jean Kirstein',
  sasha: 'Sasha Blouse',
  connie: 'Connie Springer',
  historia: 'Historia Reiss',
  reiner: 'Reiner Braun',
  annie: 'Annie Leonhart',
  bertholdt: 'Bertholdt Hoover',
  ymir: 'Ymir',
  zeke: 'Zeke Yeager',
  pieck: 'Pieck Finger',
  porco: 'Porco Galliard',
  gabi: 'Gabi Braun',
  falco: 'Falco Grice',
  // Hunter x Hunter (6)
  gon: 'Gon Freecss',
  killua: 'Killua Zoldyck',
  kurapika: 'Kurapika',
  leorio: 'Leorio Paradinight',
  hisoka: 'Hisoka Morow',
  chrollo: 'Chrollo Lucilfer',
  // Demon Slayer (14)
  tanjiro: 'Tanjiro Kamado',
  nezuko: 'Nezuko Kamado',
  zenitsu: 'Zenitsu Agatsuma',
  inosuke: 'Inosuke Hashibira',
  giyu: 'Giyu Tomioka',
  shinobu: 'Shinobu Kocho',
  rengoku: 'Kyojuro Rengoku',
  tengen: 'Tengen Uzui',
  muichiro: 'Muichiro Tokito',
  mitsuri: 'Mitsuri Kanroji',
  obanai: 'Obanai Iguro',
  sanemi: 'Sanemi Shinazugawa',
  gyomei: 'Gyomei Himejima',
  muzan: 'Muzan Kibutsuji',
  // The Garden of Sinners (10)
  shiki: 'Shiki Ryougi',
  mikiya: 'Mikiya Kokutou',
  touko: 'Touko Aozaki',
  azaka: 'Azaka Kokutou',
  fujino: 'Fujino Asagami',
  kirie: 'Kirie Fujou',
  araya: 'Souren Araya',
  tomoe: 'Tomoe Enjou',
  rio: 'Lio Shirazumi',
  mana: 'Mana Ryougi',
  // Community & legacy companions
  woodi: 'Woodi',
  marmalade: 'Marmalade',
  voltcoin: 'Voltcoin',
  inky: 'Inky',
  byte: 'Byte',
  wondercube: 'Wondercube',
  cat: 'Cat',
  fox: 'Fox',
  rabbit: 'Rabbit',
  panda: 'Panda',
  penguin: 'Penguin',
  robot: 'Robot',
  cloud: 'Cloud Terminal',
}

export const AVATAR_CATALOG=[...new Set(AVATARS.map(currentAvatar))].map(id=>{
  const character=FATE_CHARACTERS.find(c=>id===`fate-${c.id}-anime`||id===`fate-${c.id}-chibi`)
  const titan=TITAN_CHARACTERS.find(character=>id===`titan-${character.id}-chibi`)
  const hunter=HUNTER_CHARACTERS.find(character=>id===`hunter-${character.id}-chibi`)
  const demon=DEMON_CHARACTERS.find(character=>id===`demon-${character.id}-chibi`)
  const kara=KARA_CHARACTERS.find(character=>id===`kara-${character.id}-chibi`)
  const style:AvatarStyle=titan||hunter||demon||kara?'chibi':character?(id.endsWith('-chibi')?'chibi':'anime'):'default'
  const aliases=kara?[...kara.aliases,'空之境界','空の境界','The Garden of Sinners','Kara no Kyoukai']:demon?[...demon.aliases,'鬼灭之刃','Demon Slayer','Kimetsu no Yaiba']:hunter?[...hunter.aliases,'全职猎人','Hunter x Hunter','Hunter × Hunter']:
    titan?[...titan.aliases,'进击的巨人','Attack on Titan']:
    character?[character.identity,'圣杯战争','Fate',...(character.id==='gilgamesh'?['英雄王','金闪闪','Gilgamesh']:[])]:id==='marmalade'?['老虎','tiger']:[]
  const family: 'fate' | 'titan' | 'hunter' | 'demon' | 'kara' | 'archive' =
    character?'fate':titan?'titan':hunter?'hunter':demon?'demon':kara?'kara':'archive'
  const role=kara??demon??hunter??titan??character
  const characterId=role?.id??id
  const characterEn=CHARACTER_EN_NAMES[characterId]??CHARACTER_EN_NAMES[id]??AVATAR_LABELS[id]
  const nameEn=style==='chibi'?`${characterEn} · Chibi`:style==='anime'?`${characterEn} · Original`:characterEn
  return {id,name:AVATAR_LABELS[id],nameEn,characterId,character:role?.name??AVATAR_LABELS[id],characterEn,family,style,aliases,legacyIds:Object.entries(LEGACY_AVATARS).filter(([,target])=>target===id).map(([key])=>key),color:SPRITE_COLORS[id],selectable:SELECTABLE_AVATARS.some(value=>value===id)}
})
const descriptions=new Map(AVATAR_CATALOG.map(item=>[item.id,item]))
export type AvatarDescription=typeof AVATAR_CATALOG[number]
export type AvatarCatalogEntry=AvatarDescription&{enabled:boolean;status:'active'|'archived';displayId:AvatarKind;assignedCount:number;usageCount:number;inUse:boolean;revision:number}
export function localizedAvatarName(item:Pick<AvatarDescription,'id'|'name'>&{nameEn?:string},lang?:string):string{
  if(lang==='zh-CN'||lang?.toLowerCase().startsWith('zh'))return item.name
  if(item.nameEn)return item.nameEn
  const match=descriptions.get(item.id)
  if(match?.nameEn)return match.nameEn
  return item.name.replace(/\s*·\s*可爱版$/,' · Chibi').replace(/\s*·\s*原作风格$/,' · Original')
}
const names=new Map<AvatarDescription,string[]>()
function searchNames(item:AvatarDescription){
  const cached=names.get(item)
  if(cached)return cached
  const result=[item.id,item.name,item.nameEn,item.characterId,item.character,item.characterEn,...item.aliases,...item.legacyIds].flatMap(name=>[name,...styleNames[item.style].map(style=>name+style)]).map(normalize)
  names.set(item,result)
  return result
}
export function listAvatars(options:{query?:string;style?:string;all?:boolean;enabled?:readonly AvatarKind[]}={}){
  if(options.query!==undefined&&typeof options.query!=='string')throw Error('query must be text')
  const query=normalize(options.query??''),style=styleValue(options.style)
  const enabled=options.enabled??SELECTABLE_AVATARS
  return AVATAR_CATALOG.filter(item=>(options.all||enabled.includes(item.id))&&(!style||item.style===style)&&(!query||searchNames(item).some(name=>name.includes(query)))).map(item=>({...item,selectable:enabled.includes(item.id)}))
}
/** Exact known names/aliases only. Ambiguity and unknown characters never become a cat. */
export function resolveAvatar(input:AvatarSelection,enabled:readonly AvatarKind[]=SELECTABLE_AVATARS):AvatarKind|undefined{
  if(input.avatar===undefined&&input.character===undefined&&input.avatarStyle===undefined)return
  const style=styleValue(input.avatarStyle)
  let selected:AvatarKind|undefined
  if(input.avatar!==undefined){
    if(typeof input.avatar!=='string'||!AVATARS.some(id=>id===input.avatar))throw Error('Unknown avatar ID; use agents avatar list --json to choose an exact id, or pass character and avatarStyle')
    selected=input.avatar as AvatarKind
  }
  if(input.character!==undefined){
    if(typeof input.character!=='string'||!input.character.trim())throw Error('character must be a catalog name or characterId')
    const query=normalize(input.character),matches=AVATAR_CATALOG.filter(item=>enabled.includes(item.id)&&(!style||item.style===style)&&searchNames(item).includes(query)&&(!selected||item.id===currentAvatar(selected)))
    if(matches.length!==1)throw Error(matches.length?`角色有多个形象，请指定 avatarStyle 或 avatar：${matches.map(item=>item.id).join(', ')}`:'未找到匹配的角色与画风；请用 agents avatar list --query "角色名" --json 查询，不会替换为默认角色')
    selected=selected??matches[0].id
  }
  if(!selected)throw Error('avatarStyle requires character or an exact avatar ID')
  if(style&&avatarDescription(selected).style!==style)throw Error('avatar 与 avatarStyle 不一致，请重新查询角色目录')
  if(!enabled.includes(currentAvatar(selected)))throw Error('Character is archived; query avatar.list --all and ask the user or Secretary to enable it with avatar.update')
  return selected
}
export function avatarDescription(id:AvatarKind){return descriptions.get(currentAvatar(id))!}
export function employeeAppearance(card:{avatar?:AvatarKind;engine:string;role?:string}){
  const appearance=avatarDescription(card.avatar??(card.engine==='codex'?'robot':'cat'))
  return {avatar:appearance.id,avatarName:appearance.name,character:appearance.character,avatarStyle:appearance.style,profession:card.role??''}
}
export function professionValue(input:{profession?:unknown;role?:unknown}):string|undefined{
  if(input.profession===undefined)return input.role as string|undefined
  if(typeof input.profession!=='string')throw Error('profession must be text')
  if(input.role!==undefined&&input.role!==input.profession)throw Error('profession 与兼容字段 role 不一致；人物外形请使用 character / avatar')
  return input.profession
}
