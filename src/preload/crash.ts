import { contextBridge, ipcRenderer } from 'electron'

const ask = (action: string) => ipcRenderer.invoke('petalbook:crash', action)

contextBridge.exposeInMainWorld('petalbookCrash', {
  info: () => ask('info'),
  restart: () => ask('restart'),
  copy: () => ask('copy'),
  quit: () => ask('quit'),
  gone: () => ask('gone'),
  onChanged: (handler: () => void) => ipcRenderer.on('petalbook:crash-changed', () => handler()),
  onLeave: (handler: () => void) => ipcRenderer.on('petalbook:crash-leave', () => handler()),
})
