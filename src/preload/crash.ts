import { contextBridge, ipcRenderer } from 'electron'

const ask = (action: string, value?: number) => ipcRenderer.invoke('petalbook:crash', action, value)

contextBridge.exposeInMainWorld('petalbookCrash', {
  info: () => ask('info'),
  restart: () => ask('restart'),
  copy: () => ask('copy'),
  quit: () => ask('quit'),
  height: (px: number) => ask('height', px),
})
