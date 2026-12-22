import { contextBridge, ipcRenderer } from 'electron'

const ask = (action: string) => ipcRenderer.invoke('petalbook:crash', action)

contextBridge.exposeInMainWorld('petalbookCrash', {
  info: () => ask('info'),
  restart: () => ask('restart'),
  copy: () => ask('copy'),
  quit: () => ask('quit'),
})
