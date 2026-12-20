import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { createAexusBotPreloadApi, createAexusBotQuitBridge } from './bridge'

contextBridge.exposeInMainWorld('agentsDesktopQuit', createAexusBotQuitBridge(ipcRenderer))
contextBridge.exposeInMainWorld('agents', createAexusBotPreloadApi(ipcRenderer, webUtils))
