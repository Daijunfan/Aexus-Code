import {readFileSync} from 'node:fs'
import {defineConfig} from 'vite'
import react from '@vitejs/plugin-react'
import {resolve} from 'node:path'
import {stubDeadEmojiMartPlugin} from './scripts/vite-shared'

const APP_VERSION=JSON.parse(readFileSync(resolve(__dirname,'package.json'),'utf8')).version as string

export default defineConfig({
  root:resolve(__dirname,'src/renderer'),
  define:{__APP_VERSION__:JSON.stringify(APP_VERSION)},
  plugins:[react(),stubDeadEmojiMartPlugin()],
  base:'./',
  build:{
    outDir:resolve(__dirname,'out/renderer'),
    emptyOutDir:true,
    cssTarget:'chrome120',
    rollupOptions:{
      input:{
        index:resolve(__dirname,'src/renderer/index.html'),
        'plugin-host':resolve(__dirname,'src/renderer/plugin-host.html'),
      }
    }
  },
  server:{host:'127.0.0.1'}
})
