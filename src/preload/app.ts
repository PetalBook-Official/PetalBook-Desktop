// window.petalbookShell (apps.md §7.1), and nothing else of Electron.
import { contextBridge, ipcRenderer } from 'electron'
import { accountArgument, type Answer, bridgeVersion, callsOf, channel, commandsChannel, copiesArgument, eventChannel, eventsOf, integratedArgument, twoPlacesArgument, unsentChannel } from '../shared/bridge.ts'

const ofAccount = process.argv.includes(accountArgument)
const of = !ofAccount ? 'local' : process.argv.includes(copiesArgument) ? 'copies' : 'account'
const events = eventsOf(of)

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

// Calls handler for each such event until the returned function is called.
function on(name: string, handler: (payload: unknown) => void): () => void {
  if (!events.includes(name) || typeof handler !== 'function') return () => {}
  const listener = (_event: unknown, sent: string, payload: unknown) => {
    if (sent === name) handler(payload)
  }
  ipcRenderer.on(eventChannel, listener)
  if (name === 'menu.command') commandListener(1)
  let isOn = true
  return () => {
    if (!isOn) return
    isOn = false
    ipcRenderer.off(eventChannel, listener)
    if (name === 'menu.command') commandListener(-1)
  }
}

// The menu offers what the page can do: a page that does not listen, as the one to sign
// in on, can do nothing of it. Said later, as a page may stop and begin again at once.
let commandListeners = 0
let toldCommands = false
function commandListener(by: number): void {
  commandListeners += by
  setTimeout(() => {
    const now = commandListeners > 0
    if (now !== toldCommands) ipcRenderer.send(commandsChannel, now)
    toldCommands = now
  })
}
// Not what the page before said.
ipcRenderer.send(commandsChannel, false)

contextBridge.exposeInMainWorld('petalbookShell', {
  bridge: bridgeVersion,
  platform: 'desktop',
  os: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
  place: ofAccount ? 'account' : 'local',
  calls: callsOf(process.platform, process.argv.includes(integratedArgument), of, ofAccount || process.argv.includes(twoPlacesArgument)),
  events: [...events],
  call,
  on,
})

// Whether the page holds text the engine does not have yet. Windows wants an
// answer to "may the session end?" at once, too fast to ask the page then. The
// page is asked as a browser asks before closing it: this web app keeps a local
// copy and refuses while something is unsent. It is asked after an edit, and
// then now and again until all is sent; an idle page is never asked.
let unsent = false
// Something was typed or clicked since the page was last asked.
let touched = false
let timer: ReturnType<typeof setTimeout> | undefined

function ask(): void {
  timer = undefined
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  // Said again after each edit, for the page has just renewed its copy of the
  // text. Not while nobody types: every time has the whole copy written to disk.
  if (event.defaultPrevented ? touched || !unsent : unsent) ipcRenderer.send(unsentChannel, event.defaultPrevented)
  unsent = event.defaultPrevented
  touched = false
  if (unsent) timer = setTimeout(ask, 2_000)
}

for (const name of ['input', 'keydown', 'click', 'paste', 'drop']) {
  window.addEventListener(
    name,
    () => {
      touched = true
      timer ??= setTimeout(ask, 50)
    },
    true,
  )
}
