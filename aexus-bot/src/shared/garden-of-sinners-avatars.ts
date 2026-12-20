export const KARA_CHARACTERS = [
  {id:'shiki',name:'两仪式',aliases:['両儀式','Shiki Ryougi','Ryougi Shiki'],color:'#9c3c43'},
  {id:'mikiya',name:'黑桐干也',aliases:['黑桐幹也','黒桐幹也','Mikiya Kokutou'],color:'#414650'},
  {id:'touko',name:'苍崎橙子',aliases:['蒼崎橙子','Touko Aozaki','Tōko Aozaki'],color:'#9f5f43'},
  {id:'azaka',name:'黑桐鲜花',aliases:['黒桐鮮花','Azaka Kokutou'],color:'#944c48'},
  {id:'fujino',name:'浅上藤乃',aliases:['Fujino Asagami'],color:'#736186'},
  {id:'kirie',name:'巫条雾绘',aliases:['巫条霧絵','Kirie Fujou'],color:'#79758f'},
  {id:'araya',name:'荒耶宗莲',aliases:['荒耶宗蓮','Souren Araya'],color:'#536057'},
  {id:'tomoe',name:'臙条巴',aliases:['Tomoe Enjou'],color:'#ab6047'},
  {id:'rio',name:'白纯里绪',aliases:['白純里緒','Lio Shirazumi','Rio Shirazumi'],color:'#ab9267'},
  {id:'mana',name:'两仪未那',aliases:['両儀未那','Mana Ryougi','Ryougi Mana'],color:'#765a7d'},
] as const

export type KaraAvatar = `kara-${typeof KARA_CHARACTERS[number]['id']}-chibi`
export const KARA_AVATARS = KARA_CHARACTERS.map(character => `kara-${character.id}-chibi` as const)
export const KARA_LABELS = Object.fromEntries(KARA_CHARACTERS.map(character => [`kara-${character.id}-chibi`, character.name+' · 可爱版'])) as Record<KaraAvatar,string>
export const KARA_COLORS = Object.fromEntries(KARA_CHARACTERS.map(character => [`kara-${character.id}-chibi`, character.color])) as Record<KaraAvatar,string>
