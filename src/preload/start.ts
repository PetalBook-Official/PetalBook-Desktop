import { contextBridge, ipcRenderer } from 'electron'

const ask = (action: string) => ipcRenderer.invoke('petalbook:start', action)

contextBridge.exposeInMainWorld('petalbookStart', {
  info: () => ask('info'),
  restart: () => ask('restart'),
  copy: () => ask('copy'),
  quit: () => ask('quit'),
  gone: () => ask('gone'),
  onLeave: (handler: () => void) => ipcRenderer.on('petalbook:start-leave', () => handler()),
})
