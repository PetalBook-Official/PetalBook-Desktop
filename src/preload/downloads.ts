import { contextBridge, ipcRenderer } from 'electron'
import { listChanged, listChannel, listClosing, type Ask, type List, type RowAction } from '../shared/downloads.ts'

const ask = (what: Ask, value?: unknown) => ipcRenderer.invoke(listChannel, what, value)

contextBridge.exposeInMainWorld('petalbookDownloads', {
  info: () => ask('info'),
  act: (id: string, action: RowAction) => ask('act', [id, action]),
  clear: () => ask('clear'),
  height: (height: number) => ask('height', height),
  close: () => ask('close'),
  closed: () => ask('closed'),
  onChanged: (handler: (list: List) => void) => ipcRenderer.on(listChanged, (_event, list: List) => handler(list)),
  onClosing: (handler: () => void) => ipcRenderer.on(listClosing, () => handler()),
})
