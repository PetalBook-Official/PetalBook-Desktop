// The main process's side of the bridge: the sender of every call and its
// payload are checked here (apps.md §7.3).
import { type Answer, type CallName, calls, type ErrorCode } from '../shared/bridge.ts'
import { classify, enginePath, maxPath } from './navigation.ts'

export interface Sender {
  // The call came from a window this shell made...
  ownWindow: boolean
  // ...from its top frame...
  topFrame: boolean
  // ...which shows this origin.
  origin: string | undefined
}

export interface ShellInfo {
  app: string
  engine: string
  bridge: number
  os: string
  channel: string
}

export interface BridgeHost {
  // The engine's origin, or null while there is none.
  origin(): string | null
  info(): ShellInfo
  openExternal(url: string): Promise<void>
  openWindow(url: string): void
  setTitle(title: string): void
  setTheme(mode: 'light' | 'dark' | 'system'): void
  placeName(): string
}

const maxTitle = 300

class Denied extends Error {}

const refuse = (code: ErrorCode, message: string): Answer => ({ ok: false, code, message })

// fields returns the payload when it is an object of exactly these strings.
function fields<K extends string>(payload: unknown, limits: Record<K, number>): Record<K, string> {
  const keys = Object.keys(limits) as K[]
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Denied('The payload must be an object.')
  const got = Object.keys(payload)
  if (got.length !== keys.length || got.some((k) => !keys.includes(k as K))) throw new Denied('The payload has the wrong fields.')
  for (const key of keys) {
    const value = (payload as Record<string, unknown>)[key]
    if (typeof value !== 'string' || value.length > limits[key]) throw new Denied(`${key} must be a string of at most ${limits[key]} characters.`)
  }
  return payload as Record<K, string>
}

function nothing(payload: unknown): void {
  if (payload === undefined || payload === null) return
  fields(payload, {})
}

function path(value: string, origin: string): string {
  const url = enginePath(value, origin)
  if (url === null) throw new Denied('The path must be a path of this place.')
  return url
}

const handlers: Record<CallName, (host: BridgeHost, payload: unknown, origin: string) => unknown> = {
  'shell.info': (host, payload) => {
    nothing(payload)
    return host.info()
  },
  'places.list': (host, payload) => {
    nothing(payload)
    return [{ id: 'local', kind: 'local', name: host.placeName() }]
  },
  'link.openExternal': async (host, payload, origin) => {
    const { url } = fields(payload, { url: maxPath })
    if (classify(url, origin) === 'drop') throw new Denied('Only http, https and mailto addresses.')
    await host.openExternal(new URL(url).href)
  },
  'window.open': (host, payload, origin) => {
    host.openWindow(path(fields(payload, { path: maxPath }).path, origin))
  },
  'nav.changed': (host, payload, origin) => {
    const value = fields(payload, { path: maxPath, title: maxTitle })
    path(value.path, origin)
    host.setTitle(value.title)
  },
  'theme.set': (host, payload) => {
    const { mode } = fields(payload, { mode: 6 })
    if (mode !== 'light' && mode !== 'dark' && mode !== 'system') throw new Denied('mode must be light, dark or system.')
    host.setTheme(mode)
  },
}

export async function handleCall(host: BridgeHost, sender: Sender, name: unknown, payload: unknown): Promise<Answer> {
  const origin = host.origin()
  if (!sender.ownWindow || !sender.topFrame || origin === null || sender.origin !== origin)
    return refuse('denied', 'This page may not call the app.')
  if (!(calls as readonly unknown[]).includes(name)) return refuse('unsupported', 'This app does not have this call.')
  try {
    return { ok: true, value: await handlers[name as CallName](host, payload, origin) }
  } catch (error) {
    if (error instanceof Denied) return refuse('denied', error.message)
    // The system's message may hold paths; the page does not get it.
    return refuse('failed', 'The call failed.')
  }
}
