import {PDFDocument} from 'pdf-lib'
import JSZip from 'jszip'
const prompt='数据库的写前日志如何恢复未完成的检查点？'
export const formats=['pdf','docx','xlsx','pptx']
export const names=formats.map(ext=>'WAL.'+ext)
export async function documentSamples(){
  const pdf=await PDFDocument.create()
  pdf.addPage([400,330]).drawText('WAL checkpoint recovery',{x:28,y:255,size:20})
  const files=[Buffer.from(await pdf.save())]
  for(const [name,xml] of [
    ['word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>WAL recovery</w:t></w:r></w:p></w:body></w:document>'],
    ['xl/workbook.xml','<workbook><sheets><sheet name="Commit"/></sheets></workbook>'],
    ['ppt/presentation.xml','<presentation/>'],
  ]){
    const zip=new JSZip()
    zip.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
    zip.file(name,xml)
    if(name.startsWith('xl/'))zip.file('xl/worksheets/sheet1.xml','<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>Commit</t></is></c><c r="C1"><v>128</v></c></row></sheetData></worksheet>')
    if(name.startsWith('ppt/'))zip.file('ppt/slides/slide1.xml','<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:r><a:t>Checkpoint</a:t></a:r></a:p></p:sld>')
    files.push(await zip.generateAsync({type:'nodebuffer'}))
  }
  const encoded=Object.fromEntries(names.map((name,i)=>[name,files[i].toString('base64')]))
  const html=`<!doctype html><meta charset="utf-8"><title>数据库原理</title>
    <main></main><form onsubmit="return false"><textarea></textarea><button type="submit">Send</button></form>
    <script>
    const files=${JSON.stringify(encoded)}
    const main=document.querySelector('main')
    function render(q){
      const row=document.createElement('article')
      row.dataset.testid='user-message'
      row.textContent=q
      const turn=document.createElement('article')
      turn.dataset.testid='assistant-message'
      turn.innerHTML='<p data-response-markdown="true">检查点恢复过程见附件。</p>'
      for(const name of Object.keys(files)){
        const card=document.createElement('button')
        card.dataset.artifactCard='docs'
        card.setAttribute('aria-label','Open '+name)
        card.textContent=name
        card.onclick=()=>{
          card.setAttribute('aria-label','Hide '+name)
          const pane=document.createElement('div')
          pane.setAttribute('role','toolbar')
          pane.setAttribute('aria-label','Pane')
          pane.innerHTML='<button aria-label="Download">Download</button>'
          pane.firstChild.onclick=()=>{
            fetch('/event/download')
            const bytes=Uint8Array.from(atob(files[name]),ch=>ch.charCodeAt(0))
            const link=document.createElement('a')
            link.href=URL.createObjectURL(new Blob([bytes]))
            link.download=name
            link.click()
            URL.revokeObjectURL(link.href)
          }
          main.append(pane)
        }
        turn.append(card)
      }
      main.append(row,turn)
    }
    if(location.pathname.startsWith('/c/'))render(${JSON.stringify(prompt)})
    document.querySelector('button[type=submit]').onclick=()=>{
      const field=document.querySelector('textarea')
      history.pushState({},'','/c/document123')
      render(field.value)
      field.value=''
    }
    </script>`
  return {files,html,prompt}
}
export async function documentsPage(ui){
  const samples=await documentSamples()
  await ui.app.evaluate(({app,session},{home,html})=>{
    if(app.getPath('userData')!==home+'/electron')throw Error('Expected isolated profile')
    globalThis.docExports=0
    globalThis.docMode='normal'
    session.fromPartition('persist:chats-grok').protocol.handle('https',request=>{
      const url=new URL(request.url)
      if(url.pathname==='/event/download')globalThis.docExports++
      const body=globalThis.docMode==='mismatch'?html.replace('数据库的写前日志','其他提问'):
        globalThis.docMode==='duplicate'?html.replace('turn.append(card)','turn.append(card,card.cloneNode(true))'):
        globalThis.docMode==='wrong-name'?html.replace('link.download=name',"link.download='other.docx'"):
        globalThis.docMode==='wrong-format'?html.replace('atob(files[name])',"atob(files['WAL.pdf'])"):html
      return new Response(body,{headers:{'Content-Type':'text/html;charset=UTF-8'}})
    })
  },{home:ui.home,html:samples.html})
  return samples
}
