'use strict';
require('./asar-paths.cjs');
const { parentPort, workerData } = require('node:worker_threads');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { safePath, readBounded, assert, version, LIMITS } = require('./safety.cjs');
const { IMAGE, IMAGE_MIME } = require('./html.cjs');
const SANS_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Heiti SC", "STHeiti", "Microsoft YaHei", "Noto Sans CJK SC", "WenQuanYi Micro Hei", "Arial Unicode MS", sans-serif';
const MONO_FONT = '"SF Mono", Menlo, Monaco, Consolas, "PingFang SC", "Hiragino Sans GB", "Heiti SC", "STHeiti", "Microsoft YaHei", "Noto Sans CJK SC", monospace';
async function result(canvas, title, extra = {}) {
  const bytes = await canvas.encode('png');
  return { kind: 'image', mimeType: 'image/png', width: canvas.width, height: canvas.height, contentBase64: bytes.toString('base64'), title, ...extra };
}
let cachedPdfJsPromise = null;
function loadPdfJs() {
  if (!cachedPdfJsPromise) cachedPdfJsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return cachedPdfJsPromise;
}
async function pdfCover(bytes, filename, pageNumber=1, options={}) {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), password:options.password, verbosity: 0, isEvalSupported: false,
    ...require('./pdf-resources.cjs')() });
  try {
    const pdf = await task.promise, meta = await pdf.getMetadata().catch(() => ({}));
    const title=meta.info?.Title||path.basename(filename),operation=options.pdfOperation||'cover';
    if(operation==='info')return {kind:'info',title,pageCount:pdf.numPages};
    assert(Number.isInteger(pageNumber)&&pageNumber>=1&&pageNumber<=pdf.numPages,'INVALID_PAGE','Choose a PDF page between 1 and '+pdf.numPages+'.');
    const text=async page=>{const content=await page.getTextContent();return content.items.filter(item=>'str' in item).map(item=>item.str+(item.hasEOL?'\n':' ')).join('').trim();};
    if(operation==='text'){
      const pages=[],last=Math.min(pdf.numPages,pageNumber+(options.limit||4)-1);
      for(let number=pageNumber;number<=last;number++){const page=await pdf.getPage(number),body=await text(page);pages.push({page:number,text:body,textLayer:!!body});page.cleanup();}
      return {kind:'text',title,pageCount:pdf.numPages,pages,nextPage:last<pdf.numPages?last+1:null};
    }
    const page = await pdf.getPage(pageNumber), original = page.getViewport({ scale: 1 });
    const scale=operation==='cover'?Math.min(360/original.width,480/original.height):Math.min((options.width||1600)/original.width,Math.sqrt(4000000/(original.width*original.height)));
    const viewport = page.getViewport({ scale });
    const canvasWidth = operation === 'cover' ? Math.min(360, Math.max(1, Math.round(viewport.width))) : Math.max(1, Math.ceil(viewport.width));
    const canvasHeight = operation === 'cover' ? Math.min(480, Math.max(1, Math.round(viewport.height))) : Math.max(1, Math.ceil(viewport.height));
    const canvas = createCanvas(canvasWidth, canvasHeight);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport, background: '#ffffff' }).promise;
    const output=await result(canvas,title,{page:pageNumber,pageCount:pdf.numPages,...(operation==='page'?{text:await text(page)}:{})});
    if(operation!=='cover')assert(output.contentBase64.length<=12*1024*1024,'TOO_LARGE','This page image is too large; request a smaller width.');
    return output;
  } finally { await task.destroy(); }
}
function lines(ctx, text, x, y, width, lineHeight, maximum) {
  let line = '', row = 0;
  for (const character of String(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]+/g, ' ').replace(/\s+/g,' ').slice(0,8000)) {
    if (ctx.measureText(line + character).width > width && line) {
      ctx.fillText(line, x, y + row++ * lineHeight); line = '';
      if (row >= maximum) return y + row * lineHeight;
    }
    line += character;
  }
  if (line && row < maximum) ctx.fillText(line, x, y + row++ * lineHeight);
  return y + row * lineHeight;
}
async function localImage(src, args) {
  let bytes;
  if (IMAGE.test(src)) {
    if (src.length > 12 * 1024 * 1024) return null;
    bytes = Buffer.from(src.slice(src.indexOf(',') + 1), 'base64');
  } else {
    if (!src || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(src)) return null;
    let rel;
    try { rel = path.posix.normalize(path.posix.join(path.posix.dirname(args.filename), decodeURIComponent(src.split(/[?#]/)[0]))); } catch { return null; }
    if (!IMAGE_MIME[path.extname(rel).toLowerCase()]) return null;
    bytes = await readBounded(await safePath(args.workspace, rel), 8 * 1024 * 1024);
  }
  const img = await loadImage(bytes);
  if (img.width < 32 || img.height < 32 || img.width * img.height > 40000000) return null;
  return img;
}
async function articleCover(bytes, args) {
  const { textDecode } = require('./parsers.cjs');
  let html = textDecode(bytes);
  if (['md','markdown'].includes(args.format)) html = await require('marked').parse(html);
  else if (args.format === 'txt') html = '<pre>' + require('./safety.cjs').escapeHtml(html) + '</pre>';
  const dom = new (require('jsdom').JSDOM)(html);
  try {
    const doc = dom.window.document;
    for (const bad of doc.querySelectorAll('script,style,nav,footer,iframe,object,embed,form')) bad.remove();
    const title = doc.querySelector('h1')?.textContent.trim() || doc.title || path.basename(args.filename);
    let image = null;
    for (const img of [...doc.querySelectorAll('img')].slice(0,8)) {
      try { image = await localImage(img.getAttribute('data-src') || img.getAttribute('src'), args); } catch { /* A denied or missing image stays absent. */ }
      if (image) break;
    }
    const canvas = createCanvas(360,480), ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0,0,360,480);
    ctx.fillStyle = '#1488ec'; ctx.fillRect(24,26,32,4);
    ctx.fillStyle = '#203048'; ctx.font = 'bold 24px ' + SANS_FONT; ctx.textBaseline = 'top';
    let y = lines(ctx,title,24,46,312,32,3) + 15;
    if (image) {
      const scale = Math.min(312 / image.width, 175 / image.height), w = image.width * scale, h = image.height * scale;
      ctx.drawImage(image,(360-w)/2,y,w,h); y += h + 18;
    }
    const blocks = [...doc.querySelectorAll('p,h2,pre')].map(el=>el.textContent.trim()).filter(text=>text && !/^(?:Source:|Saved\s+\d{4})/.test(text));
    const text = blocks.join(' ').slice(0,5000) || doc.body.textContent.trim().slice(0,5000);
    ctx.font = '14px ' + SANS_FONT; ctx.fillStyle = '#667183'; lines(ctx,text,24,y,312,21,Math.max(1,Math.floor((455-y)/21)));
    const fade = ctx.createLinearGradient(0,440,0,480); fade.addColorStop(0,'#ffffff00'); fade.addColorStop(1,'#ffffffff');
    ctx.fillStyle=fade;ctx.fillRect(0,440,360,40);
    return result(canvas,title,{ hasImage: Boolean(image), excerpt: text.slice(0,240) });
  } finally { dom.window.close(); }
}
const BOOK_FORMATS=new Set(['epub','mobi','azw','azw3','kf8','doc','docx','odt','rtf','fb2']);
const CODE_FORMATS=new Set([
  'py','js','mjs','cjs','ts','tsx','jsx','json','jsonc','yaml','yml','toml',
  'sh','bash','zsh','fish','css','scss','less','sql','rs','go','java','c',
  'cpp','cc','h','hpp','cs','rb','php','swift','kt','scala','lua','r','pl',
  'xml','csv','tsv','ini','conf','cfg','log','vue','svelte','astro','graphql','proto','tf'
]);
const CODE_BADGE_COLORS={
  py:'#2563eb',ts:'#0284c7',tsx:'#0284c7',js:'#d97706',mjs:'#d97706',cjs:'#d97706',jsx:'#0284c7',
  json:'#7c3aed',jsonc:'#7c3aed',yaml:'#7c3aed',yml:'#7c3aed',toml:'#7c3aed',
  sh:'#059669',bash:'#059669',zsh:'#059669',sql:'#b45309',csv:'#0d9488',tsv:'#0d9488',
  rs:'#c2410c',go:'#0891b2',java:'#b91c1c',c:'#4338ca',cpp:'#4338ca',cc:'#4338ca',
  css:'#db2777',scss:'#db2777',less:'#db2777',xml:'#6d28d9'
};
const KEYWORD_RE=/^(import|from|export|default|async|function|def|class|interface|type|const|let|var|return|if|elif|else|for|while|switch|case|try|catch|except|finally|struct|enum|impl|fn|pub|package|use|SELECT|FROM|WHERE|INSERT|CREATE|ALTER)\b/;
function clipMono(ctx,text,maxWidth){
  const clean=String(text||'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]+/g,'').replace(/\t/g,'  ');
  if(ctx.measureText(clean).width<=maxWidth)return clean;
  let out='';
  for(const ch of clean){
    if(ctx.measureText(out+ch+'…').width>maxWidth)return out+'…';
    out+=ch;
  }
  return out;
}
async function codeCover(bytes,args){
  const { textDecode } = require('./parsers.cjs');
  const raw=textDecode(bytes.subarray(0,65536)).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]+/g,'').replace(/\r\n?/g,'\n');
  const rawLines=raw.split('\n');
  while(rawLines.length>1&&!rawLines[0].trim())rawLines.shift();
  const visibleLines=rawLines.slice(0,20);
  const title=path.basename(args.filename);
  const ext=String(args.format||'code').toUpperCase().slice(0,6);
  const accent=CODE_BADGE_COLORS[args.format]||'#3b6fd4';
  const canvas=createCanvas(360,480),ctx=canvas.getContext('2d');
  ctx.fillStyle='#fcfdff';ctx.fillRect(0,0,360,480);
  ctx.fillStyle='#f1f5f9';ctx.fillRect(0,0,360,42);
  ctx.fillStyle='#e2e8f0';ctx.fillRect(0,42,360,1);
  const dots=[['#f87171',16],['#fbbf24',29],['#34d399',42]];
  for(const [color,cx] of dots){ctx.fillStyle=color;ctx.beginPath();ctx.arc(cx,21,4.2,0,Math.PI*2);ctx.fill();}
  ctx.font='bold 10.5px '+SANS_FONT;
  const pillW=Math.max(30,Math.ceil(ctx.measureText(ext).width)+14),pillX=360-14-pillW;
  ctx.fillStyle=accent+'18';ctx.fillRect(pillX,11,pillW,20);
  ctx.strokeStyle=accent+'45';ctx.lineWidth=1;ctx.strokeRect(pillX+0.5,11.5,pillW-1,19);
  ctx.fillStyle=accent;ctx.textBaseline='middle';ctx.fillText(ext,pillX+7,21.5);
  ctx.fillStyle='#334155';ctx.font='bold 12px '+SANS_FONT;
  ctx.fillText(clipMono(ctx,title,pillX-64),56,21.5);
  ctx.fillStyle='#f8fafc';ctx.fillRect(0,43,38,437);
  ctx.fillStyle='#eef2f7';ctx.fillRect(38,43,1,437);
  ctx.textBaseline='top';
  for(let i=0;i<visibleLines.length;i++){
    const y=54+i*20,lineText=visibleLines[i];
    ctx.font='10.5px '+MONO_FONT;ctx.fillStyle='#94a3b8';
    const ln=String(i+1),lw=ctx.measureText(ln).width;
    ctx.fillText(ln,Math.max(6,31-lw),y+1);
    const trimmed=lineText.trimStart(),indent=lineText.length-trimmed.length;
    ctx.font='11.5px '+MONO_FONT;
    const x=48+Math.min(indent,16)*6.5,avail=346-x;
    if(avail<=16)continue;
    if(/^(#|\/\/|--|\/\*|\*|\<!--|;)/.test(trimmed)){
      ctx.fillStyle='#64748b';
      ctx.fillText(clipMono(ctx,trimmed,avail),x,y);
    }else if(/^@[A-Za-z_]/.test(trimmed)){
      ctx.fillStyle='#7c3aed';
      ctx.fillText(clipMono(ctx,trimmed,avail),x,y);
    }else if(/^"?[A-Za-z0-9_.-]+"?\s*:/.test(trimmed)&&['json','jsonc','yaml','yml','toml','css','scss','less'].includes(args.format)){
      const colon=trimmed.indexOf(':')+1,head=trimmed.slice(0,colon),rest=trimmed.slice(colon);
      const clippedHead=clipMono(ctx,head,avail);
      ctx.fillStyle='#0f766e';ctx.fillText(clippedHead,x,y);
      const hw=ctx.measureText(clippedHead).width;
      if(avail-hw>14){ctx.fillStyle='#334155';ctx.fillText(clipMono(ctx,rest,avail-hw),x+hw,y);}
    }else{
      const kw=trimmed.match(KEYWORD_RE);
      if(kw){
        ctx.fillStyle=accent;ctx.fillText(kw[0],x,y);
        const kwW=ctx.measureText(kw[0]).width;
        if(avail-kwW>14){ctx.fillStyle='#1e293b';ctx.fillText(clipMono(ctx,trimmed.slice(kw[0].length),avail-kwW),x+kwW,y);}
      }else{
        ctx.fillStyle='#1e293b';
        ctx.fillText(clipMono(ctx,trimmed,avail),x,y);
      }
    }
  }
  const fade=ctx.createLinearGradient(0,436,0,480);fade.addColorStop(0,'#fcfdff00');fade.addColorStop(1,'#fcfdffff');
  ctx.fillStyle=fade;ctx.fillRect(0,436,360,44);
  return result(canvas,title,{excerpt:visibleLines.slice(0,6).join(' ').slice(0,240)});
}
async function readPrefixBounded(file,maxBytes){
  const handle=await fs.open(file,require('node:fs').constants.O_RDONLY|(require('node:fs').constants.O_NOFOLLOW||0));
  try{
    const st=await handle.stat();
    assert(st.isFile(),'NOT_FILE','Source is not a regular file.');
    const len=Math.min(st.size,maxBytes),buf=Buffer.allocUnsafe(len);
    let offset=0;
    while(offset<len){const {bytesRead}=await handle.read(buf,offset,len-offset,offset);if(!bytesRead)break;offset+=bytesRead;}
    return buf.subarray(0,offset);
  }finally{await handle.close();}
}
async function bookCover(bytes,args){
  const resourceDir=await fs.mkdtemp(path.join(os.tmpdir(),'margin-reader-cover-'));
  try{
    const doc=await require('./parsers.cjs').parseDocument({bytes,filename:args.filename,workspace:args.workspace,resourceDir});
    const section=doc.sections.find(section=>section.html&&section.text?.trim())||doc.sections[0];
    if(!section?.html)throw Error('No readable book section for preview');
    const title=require('./safety.cjs').escapeHtml(doc.title||path.basename(args.filename));
    const html='<h1>'+title+'</h1>'+section.html;
    return articleCover(Buffer.from(html),{...args,format:'html'});
  }finally{await fs.rm(resourceDir,{recursive:true,force:true});}
}
async function main(args) {
  const file = await safePath(args.workspace,args.filename), st = await fs.stat(file);
  assert(version(st) === args.expectedVersion,'CONFLICT','Preview source changed before rendering.');
  if (CODE_FORMATS.has(args.format)) {
    const prefix = await readPrefixBounded(file, 65536);
    return codeCover(prefix, args);
  }
  const maxBytes = args.format === 'pdf' || BOOK_FORMATS.has(args.format)
    ? LIMITS.file
    : (IMAGE_MIME['.'+args.format] || args.format === 'svg')
      ? 64 * 1024 * 1024
      : LIMITS.html;
  const bytes = args.pdfBytes?Buffer.from(args.pdfBytes):await readBounded(file, maxBytes);
  if(BOOK_FORMATS.has(args.format))return bookCover(bytes,args);
  if (args.format === 'pdf') return pdfCover(bytes,args.filename,args.page,args);
  if (IMAGE_MIME['.'+args.format] || args.format === 'svg') {
    try {
      const img = await loadImage(bytes);
      assert(img.width >= 1 && img.height >= 1 && img.width * img.height <= 64000000, 'TOO_LARGE', 'Image dimensions exceed preview limits.');
      const scale = Math.min(1, 360/img.width, 480/img.height);
      const canvas = createCanvas(Math.max(1,Math.round(img.width*scale)),Math.max(1,Math.round(img.height*scale)));
      canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height);
      return result(canvas,path.basename(args.filename));
    } catch (err) {
      if (args.format === 'svg') return codeCover(bytes.subarray(0, 65536), args);
      throw err;
    }
  }
  return articleCover(bytes,args);
}
function serializeError(error) {
  return {
    code: error?.name === 'PasswordException' ? 'PASSWORD_REQUIRED' : error?.code || 'PREVIEW_UNAVAILABLE',
    message: error?.message || String(error),
  };
}
if (workerData && workerData.pool) {
  parentPort.on('message', (job) => {
    const id = job?.id;
    Promise.resolve()
      .then(() => main(job.args))
      .then(
        (res) => parentPort.postMessage({ id, result: res }),
        (err) => parentPort.postMessage({ id, error: serializeError(err) }),
      );
  });
} else {
  main(workerData).then(
    (res) => parentPort.postMessage({ result: res }),
    (err) => parentPort.postMessage({ error: serializeError(err) }),
  );
}
