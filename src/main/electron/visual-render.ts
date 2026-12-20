import { randomUUID } from 'node:crypto'
import { promises as fsPromises } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { writeFileNoFollow } from '../fs/path-guard'
import { offscreenRenderPool } from '../offscreen-render-pool'
import type { VisualHtmlRenderOptions, VisualHtmlRenderResult } from '../visual-capture'

export async function renderVisualHtmlToPng(
  options: VisualHtmlRenderOptions,
): Promise<VisualHtmlRenderResult> {
  const width = Math.max(360, Math.min(1920, Math.round(options.width || 780)))
  const initialHeight = Math.max(160, Math.min(4800, Math.round(options.height || 160)))
  const maxHeight = Math.max(
    initialHeight,
    Math.min(5200, Math.round(options.maxHeight || (options.scrollStitch ? 4800 : 2800))),
  )
  const tempHtml = join(app.getPath('temp'), `aexus-visual-${randomUUID()}.html`)
  try {
    await writeFileNoFollow(tempHtml, options.html, 0o600)
    return await offscreenRenderPool.run(
      { width, height: initialHeight, backgroundColor: options.backgroundColor ?? '#f4f6fb' },
      async (win) => {
        await win.loadFile(tempHtml)
        await win.webContents.executeJavaScript(
          'Promise.all([document.fonts.ready,...Array.from(document.images).map(i=>i.complete?Promise.resolve():new Promise(r=>{i.onload=i.onerror=()=>r(null)}))])',
        )
        const measured = Number(
          await win.webContents.executeJavaScript(`(() => {
        const shell = document.querySelector('.canvas-shell');
        if (shell) {
          const rect = shell.getBoundingClientRect();
          return Math.ceil(rect.top + rect.height);
        }
        return Math.ceil(Math.max(document.documentElement.scrollHeight, document.body.scrollHeight));
      })()`),
        )
        const finalHeight =
          options.height && !options.scrollStitch
            ? Math.max(180, Math.min(maxHeight, Math.round(options.height)))
            : Math.max(
                180,
                Math.min(maxHeight, Number.isFinite(measured) && measured > 0 ? measured : initialHeight),
              )
        win.setContentSize(width, finalHeight)
        await win.webContents.executeJavaScript(
          'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(null))))',
        )
        await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
        win.webContents.invalidate()
        await win.webContents.executeJavaScript(
          'new Promise(r=>{requestAnimationFrame(()=>requestAnimationFrame(()=>r(null)));setTimeout(()=>r(null),90)})',
        )
        let rect: Electron.Rectangle | undefined
        if (options.region) {
          const rx = Math.max(0, Math.min(width - 16, Math.round(options.region.x)))
          const ry = Math.max(0, Math.min(finalHeight - 16, Math.round(options.region.y)))
          const rw = Math.max(16, Math.min(width - rx, Math.round(options.region.width)))
          const rh = Math.max(16, Math.min(finalHeight - ry, Math.round(options.region.height)))
          rect = { x: rx, y: ry, width: rw, height: rh }
        }
        const image = await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true })
        const size = image.getSize()
        return {
          png: image.toPNG(),
          width: rect?.width ?? size.width,
          height: rect?.height ?? size.height,
        }
      },
    )
  } finally {
    await fsPromises.rm(tempHtml, { force: true }).catch(() => {})
  }
}
