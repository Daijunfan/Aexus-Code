export const DEMON_CHARACTERS = [
  {id:'tanjiro',name:'灶门炭治郎',aliases:['炭治郎','Tanjiro Kamado'],color:'#307b6a'},
  {id:'nezuko',name:'灶门祢豆子',aliases:['祢豆子','Nezuko Kamado'],color:'#d5899c'},
  {id:'zenitsu',name:'我妻善逸',aliases:['善逸','Zenitsu Agatsuma'],color:'#d9a341'},
  {id:'inosuke',name:'嘴平伊之助',aliases:['伊之助','Inosuke Hashibira'],color:'#577897'},
  {id:'giyu',name:'富冈义勇',aliases:['义勇','水柱','Giyu Tomioka'],color:'#4d668e'},
  {id:'shinobu',name:'蝴蝶忍',aliases:['虫柱','Shinobu Kocho'],color:'#8771a5'},
  {id:'rengoku',name:'炼狱杏寿郎',aliases:['杏寿郎','炎柱','Kyojuro Rengoku'],color:'#c46e37'},
  {id:'tengen',name:'宇髓天元',aliases:['天元','音柱','Tengen Uzui'],color:'#a781a9'},
  {id:'muichiro',name:'时透无一郎',aliases:['无一郎','霞柱','Muichiro Tokito'],color:'#65a5a0'},
  {id:'mitsuri',name:'甘露寺蜜璃',aliases:['蜜璃','恋柱','Mitsuri Kanroji'],color:'#c07b98'},
  {id:'obanai',name:'伊黑小芭内',aliases:['小芭内','蛇柱','Obanai Iguro'],color:'#747c8b'},
  {id:'sanemi',name:'不死川实弥',aliases:['实弥','风柱','Sanemi Shinazugawa'],color:'#7b956d'},
  {id:'gyomei',name:'悲鸣屿行冥',aliases:['行冥','岩柱','Gyomei Himejima'],color:'#82725a'},
  {id:'muzan',name:'鬼舞辻无惨',aliases:['无惨','Muzan Kibutsuji'],color:'#823d57'},
] as const
export type DemonAvatar = `demon-${typeof DEMON_CHARACTERS[number]['id']}-chibi`
export const DEMON_AVATARS = DEMON_CHARACTERS.map(character => `demon-${character.id}-chibi` as const)
export const DEMON_LABELS = Object.fromEntries(DEMON_CHARACTERS.map(character => [`demon-${character.id}-chibi`, character.name+' · 可爱版'])) as Record<DemonAvatar,string>
export const DEMON_COLORS = Object.fromEntries(DEMON_CHARACTERS.map(character => [`demon-${character.id}-chibi`, character.color])) as Record<DemonAvatar,string>
