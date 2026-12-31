import { contextBridge, ipcRenderer } from 'electron'

const ask = (action: string, text?: string) => ipcRenderer.invoke('petalbook:find', action, text)

contextBridge.exposeInMainWorld('petalbookFind', {
  info: () => ask('info'),
  search: (text: string) => ask('search', text),
  next: (text: string) => ask('next', text),
  previous: (text: string) => ask('previous', text),
  close: () => ask('close'),
  gone: () => ask('gone'),
  onLeave: (handler: () => void) => ipcRenderer.on('petalbook:find-leave', () => handler()),
  onFound: (handler: (active: number, total: number) => void) =>
    ipcRenderer.on('petalbook:found', (_event, active: number, total: number) => handler(active, total)),
})
