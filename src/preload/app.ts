// window.petalbookShell (apps.md §7.1), and nothing else of Electron.
import { contextBridge, ipcRenderer } from 'electron'
import { type Answer, bridgeVersion, calls, channel, events } from '../shared/bridge.ts'

async function call(name: string, payload?: unknown): Promise<unknown> {
  let answer: Answer
  try {
    answer = await ipcRenderer.invoke(channel, name, payload)
  } catch {
    // A payload that cannot be sent at all.
    throw { code: 'denied', message: 'The call could not be sent.' }
  }
  if (!answer.ok) throw { code: answer.code, message: answer.message }
  return answer.value
}

contextBridge.exposeInMainWorld('petalbookShell', {
  bridge: bridgeVersion,
  platform: 'desktop',
  os: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
  place: 'local',
  calls: [...calls],
  events: [...events],
  call,
  on: () => () => {},
})
