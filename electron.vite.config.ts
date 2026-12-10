import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { stubDeadEmojiMartPlugin } from './scripts/vite-shared'

const APP_VERSION = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')).version as string


function rendererManualChunks(id: string): string | undefined {
  if (id.includes('vite/preload-helper') || id.includes('commonjsHelpers')) return 'vendor-react'
  if (!id.includes('node_modules')) return undefined
  if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor-react'
  if (/node_modules\/@blocknote\//.test(id)) return 'vendor-blocknote'
  if (/node_modules\/(prosemirror-|yjs\/|y-protocols\/|@tiptap\/)/.test(id)) return 'vendor-editor'
  if (/node_modules\/highlight\.js\//.test(id)) return 'vendor-hljs'
  if (/node_modules\/katex\//.test(id)) return 'vendor-katex'
  if (/node_modules\/pdfjs-dist\//.test(id)) return 'vendor-pdf'
  return undefined
}

export default defineConfig({
  main: {
    define: {__AGENTS_PROJECT_ROOT__:process.env.AEXUS_BOT_RELEASE==='1'?'undefined':JSON.stringify(resolve(__dirname))},
    // Bundle the ESM Markdown pipeline used for canonical quote validation into Core's CJS output.
    plugins: [externalizeDepsPlugin({exclude:['unified','remark-parse','remark-gfm','remark-rehype']})],
    build: {
      minify: true,
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts'), daemon: resolve(__dirname, 'src/main/daemon.ts'), 'asset-index-worker':resolve(__dirname,'src/main/asset-index-worker.ts'), 'message-index-worker':resolve(__dirname,'src/main/message-index-worker.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      minify: true,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          plugin: resolve(__dirname, 'src/preload/plugin.ts'),
          web: resolve(__dirname, 'src/preload/web.ts'),
          'native-webview': resolve(__dirname, 'src/preload/native-webview.ts'),
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    define: { __APP_VERSION__: JSON.stringify(APP_VERSION) },
    plugins: [react(), stubDeadEmojiMartPlugin()],
    build: {
      minify: true,
      cssTarget: 'chrome120',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          'plugin-host': resolve(__dirname, 'src/renderer/plugin-host.html'),
        },
        output: {
          manualChunks: rendererManualChunks,
        },
      }
    }
  }
})
