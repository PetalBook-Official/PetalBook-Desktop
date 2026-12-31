// The main process's side of the bridge: the sender of every call and its
// payload are checked here (apps.md §7.3).
import type { Answer, CallName, ErrorCode } from '../shared/bridge.ts'
import { type Changes, type Copy, Refusal } from './accountEngine.ts'
import type { Begun, External, Finished, Renewed, Way } from './appSignIn.ts'
import type { UpdateState } from '../shared/updates.ts'
import type { Icon } from './downloadText.ts'
import { classify, enginePath, maxPath } from './navigation.ts'
import type { Notice } from './notices.ts'
import type { State as NoticeState } from './noticeState.ts'
import { givenAgain, givenExternal } from './providerSignIn.ts'
import { givenShare, type Share } from './sending.ts'
import type { TitleBar } from './titleBar.ts'

export interface Sender {
  // The call came from a window this shell made...
  ownWindow: boolean
  // ...from its top frame...
  topFrame: boolean
  // ...which shows this origin.
  origin: string | undefined
  // ...and whether the frame's address is one of the API.
  underApi?: boolean
  // What that window lists.
  calls: readonly CallName[]
}

export interface ShellInfo {
  app: string
  engine: string
  bridge: number
  os: string
  channel: string
}

// One place, as the page is told of it. used: this computer's was opened before; in
// a server's somebody is signed in.
export interface PlaceEntry {
  id: 'local' | 'account'
  kind: 'local' | 'account'
  name: string
  used: boolean
}

export interface BridgeHost {
  // The engine's origin, or null while there is none.
  origin(): string | null
  info(): ShellInfo
  openExternal(url: string): Promise<void>
  openWindow(url: string): void
  setTitle(title: string): void
  setTheme(mode: 'light' | 'dark' | 'system'): void
  // Has the system show it; a click leads the place of the calling window there.
  showNotice(notice: Notice): void
  // How the last one went.
  noticeState(): NoticeState
  places(): Promise<PlaceEntry[]>
  // Shows the other place, at a path of the interface or its start page. Rejects when
  // that cannot be, with every window as it was.
  openPlace(id: PlaceEntry['id'], path?: string): Promise<void>
  // The icon of the downloads; who asks is taken to draw it.
  downloadsState(): Icon
  // Whether the window is in front.
  mayShowDownloads(): boolean
  // Opens or closes the list, below the icon when it is said where that is.
  showDownloads(icon: { x: number; y: number; width: number; height: number } | null): void
  // Of a server's window: how the sign-in goes on, which the page draws, and
  // never a credential.
  signIn?(again: boolean): Promise<Begun>
  finishSignIn?(): Promise<Finished>
  // Through a provider, in the system's browser.
  external?(way: Way): Promise<External>
  renewSession?(): Promise<Renewed>
  // Whether the person wants notices, and what the bell counts.
  watchNotices?(on: boolean, unread: number): void
  // Resolves when nobody is signed in there any more.
  signOut?(keep: boolean, changes?: Changes): Promise<void>
  // Of a server's window whose spaces can be kept on this device. They reject with
  // a Refusal.
  copies?: {
    list(): Promise<Copy[]>
    set(space: string, keep: boolean, sure: boolean): Promise<void>
    export(space: string): Promise<void>
    // Ends the sending of a sign-out that is under way.
    cancelSignOut(): Promise<void>
    // Starts the engine that stays stopped; resolves when it is there.
    restart(): Promise<void>
  }
  updateState(): UpdateState
  // Resolves when the look is over.
  checkForUpdate(): Promise<void>
  downloadUpdate(): void
  // A version is ready, and the window is in front.
  mayRestartToUpdate(): boolean
  restartToUpdate(): void
  // The rest is of the calling window; lengths are CSS px of its page.
  // Resolves when the system's menu is open. Rejects with a Refusal.
  share(what: Share): Promise<void>
  setTitleBar(bar: TitleBar): void
  pageSize(): { width: number; height: number }
  // Whether the window is in front and its menu closed.
  mayPopupMenu(): boolean
  // Resolves when the menu closes.
  popupMenu(at: { x: number; y: number }): Promise<void>
}

const maxTitle = 300
// Of a notice, in UTF-16 units: 200 characters may be twice as many.
const notice = { id: 100, title: 400, body: 400, path: 500 }

class Denied extends Error {}

const refuse = (code: ErrorCode, message: string): Answer => ({ ok: false, code, message })

// exactly returns the payload when it is an object of these fields and no other.
function exactly<K extends string>(payload: unknown, keys: K[]): Record<K, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Denied('The payload must be an object.')
  const got = Object.keys(payload)
  if (got.length !== keys.length || got.some((k) => !keys.includes(k as K))) throw new Denied('The payload has the wrong fields.')
  return payload as Record<K, unknown>
}

// The id of a space.
const maxSpace = 100

function space(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.length > maxSpace) throw new Denied('space must be the id of a space.')
  return value
}

// fields returns the payload when it is an object of exactly these strings.
function fields<K extends string>(payload: unknown, limits: Record<K, number>): Record<K, string> {
  const keys = Object.keys(limits) as K[]
  const got = exactly(payload, keys)
  for (const key of keys) {
    const value = got[key]
    if (typeof value !== 'string' || value.length > limits[key]) throw new Denied(`${key} must be a string of at most ${limits[key]} characters.`)
  }
  return payload as Record<K, string>
}

function nothing(payload: unknown): void {
  if (payload === undefined || payload === null) return
  fields(payload, {})
}

function external(host: BridgeHost, way: Way | null): Promise<External> {
  if (!way || !host.external) throw new Denied('provider must be the name of a provider, and the rest as it is described.')
  return host.external(way)
}

const isColor = (v: unknown): v is string => typeof v === 'string' && v.length === 7 && /^#[0-9a-f]{6}$/i.test(v)
const within = (v: unknown, max: number): v is number => typeof v === 'number' && v >= 0 && v <= max

function path(value: string, origin: string): string {
  const url = enginePath(value, origin)
  if (url === null) throw new Denied('The path must be a path of this place.')
  return url
}

// An address of the interface in any place: no other site, and no answer of an API.
function isPage(path: string): boolean {
  const url = enginePath(path, 'http://place.invalid')
  return url !== null && !/^\/(device\/)?api(\/|$)/.test(new URL(url).pathname)
}

const handlers: Record<CallName, (host: BridgeHost, payload: unknown, origin: string) => unknown> = {
  'shell.info': (host, payload) => {
    nothing(payload)
    return host.info()
  },
  'places.list': (host, payload) => {
    nothing(payload)
    return host.places()
  },
  'places.open': async (host, payload) => {
    const says = typeof payload === 'object' && payload !== null && 'path' in payload
    const { id, path } = says ? exactly(payload, ['id', 'path']) : { ...exactly(payload, ['id']), path: undefined }
    if (id !== 'local' && id !== 'account') throw new Denied('id must be the id of a place.')
    if (says && !(typeof path === 'string' && isPage(path))) throw new Denied('path must be an address of the interface.')
    await host.openPlace(id, path as string | undefined)
  },
  'account.signIn': (host, payload) => {
    const again = payload !== undefined && payload !== null && Object.keys(payload).length > 0 && exactly(payload, ['again']).again
    if (typeof again !== 'boolean' || !host.signIn) throw new Denied('again must be true or false.')
    return host.signIn(again)
  },
  'signin.finish': (host, payload) => {
    nothing(payload)
    return host.finishSignIn!()
  },
  'signin.external': (host, payload) => external(host, givenExternal(payload)),
  'account.reauthenticate': (host, payload) => external(host, givenAgain(payload)),
  'account.renew': async (host, payload) => {
    nothing(payload)
    return { result: await host.renewSession!() }
  },
  'account.signOut': async (host, payload) => {
    const says = (key: string) => host.copies !== undefined && typeof payload === 'object' && payload !== null && key in payload
    const { keep, changes, everything } = exactly(payload, ['keep' as const, ...(['changes', 'everything'] as const).filter(says)])
    if (typeof keep !== 'boolean' || !host.signOut) throw new Denied('keep must be true or false.')
    if (changes !== undefined && changes !== 'send' && changes !== 'export' && changes !== 'discard') throw new Denied('changes must be send, export or discard.')
    if (says('everything') && (typeof everything !== 'boolean' || changes !== 'discard')) throw new Denied('everything must be true or false, beside discard.')
    await host.signOut(keep, everything === true ? 'everything' : changes)
  },
  'account.signOut.cancel': async (host, payload) => {
    nothing(payload)
    await host.copies!.cancelSignOut()
  },
  'account.signOut.export': () => {
    throw new Denied('This is not called.')
  },
  'account.signOut.everything': () => {
    throw new Denied('This is not called.')
  },
  'copies.list': (host, payload) => {
    nothing(payload)
    return host.copies!.list()
  },
  'copies.set': async (host, payload) => {
    const says = typeof payload === 'object' && payload !== null && 'sure' in payload
    const got = says ? exactly(payload, ['space', 'keep', 'sure']) : { ...exactly(payload, ['space', 'keep']), sure: false }
    if (typeof got.keep !== 'boolean' || typeof got.sure !== 'boolean') throw new Denied('keep and sure must be true or false.')
    await host.copies!.set(space(got.space), got.keep, got.sure)
  },
  'copies.export': async (host, payload) => {
    await host.copies!.export(space(exactly(payload, ['space']).space))
  },
  'engine.restart': async (host, payload) => {
    nothing(payload)
    await host.copies!.restart()
  },
  'account.signOut.keep': () => {
    throw new Denied('This is not called.')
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
  'notify.show': (host, payload) => {
    const { id, title, body, path } = fields(payload, notice)
    if (!id || !title) throw new Denied('id and title must not be empty.')
    if (!isPage(path)) throw new Denied('path must be an address of the interface.')
    host.showNotice({ id, title, body, path })
  },
  'notices.state': (host, payload) => {
    nothing(payload)
    return { state: host.noticeState() }
  },
  'notify.watch': (host, payload) => {
    const { on, unread } = exactly(payload, ['on', 'unread'])
    if (typeof on !== 'boolean' || !Number.isInteger(unread) || (unread as number) < 0) throw new Denied('on must be true or false, and unread a count.')
    host.watchNotices!(on, unread as number)
  },
  'theme.set': (host, payload) => {
    const { mode } = fields(payload, { mode: 6 })
    if (mode !== 'light' && mode !== 'dark' && mode !== 'system') throw new Denied('mode must be light, dark or system.')
    host.setTheme(mode)
  },
  'titlebar.set': (host, payload) => {
    const { height, color, symbolColor } = exactly(payload, ['height', 'color', 'symbolColor'])
    if (!Number.isInteger(height) || (height as number) < 24 || (height as number) > 120) throw new Denied('height must be a whole number from 24 to 120.')
    if (!isColor(color) || !isColor(symbolColor)) throw new Denied('The colors must be #rrggbb.')
    host.setTitleBar({ height: height as number, color, symbolColor })
  },
  'menu.popup': async (host, payload) => {
    const { x, y } = exactly(payload, ['x', 'y'])
    const page = host.pageSize()
    if (!within(x, page.width) || !within(y, page.height)) throw new Denied('x and y must be a point of the page.')
    // It would take the mouse and the keys from the window the person is in; and
    // of two menus at once only the last tells when it closes.
    if (!host.mayPopupMenu()) throw new Denied('The window is not in front, or its menu is open.')
    await host.popupMenu({ x, y })
  },
  'downloads.state': (host, payload) => {
    nothing(payload)
    return host.downloadsState()
  },
  'downloads.show': (host, payload) => {
    const { x, y, width, height } = exactly(payload, ['x', 'y', 'width', 'height'])
    if (!host.mayShowDownloads()) throw new Denied('The window is not in front.')
    const page = host.pageSize()
    // A px more, for a zoomed page's lengths are not whole.
    const inside = within(x, page.width) && within(y, page.height) && within(width, page.width - x + 1) && within(height, page.height - y + 1)
    host.showDownloads(inside ? { x, y, width, height } : null)
  },
  'share.open': async (host, payload) => {
    const share = givenShare(payload)
    if (!share) throw new Denied('The payload is not what share.open takes.')
    await host.share(share)
  },
  'share.open.pdf': () => {
    throw new Denied('This is not called.')
  },
  'update.state': (host, payload) => {
    nothing(payload)
    return host.updateState()
  },
  'update.check': async (host, payload) => {
    nothing(payload)
    await host.checkForUpdate()
    return host.updateState()
  },
  'update.download': (host, payload) => {
    nothing(payload)
    host.downloadUpdate()
    return host.updateState()
  },
  'update.restart': (host, payload) => {
    nothing(payload)
    if (!host.mayRestartToUpdate()) throw new Denied('No version is ready, or the window is not in front.')
    host.restartToUpdate()
  },
}

export async function handleCall(host: BridgeHost, sender: Sender, name: unknown, payload: unknown): Promise<Answer> {
  const origin = host.origin()
  if (!sender.ownWindow || !sender.topFrame || sender.underApi || origin === null || sender.origin !== origin)
    return refuse('denied', 'This page may not call the app.')
  if (!(sender.calls as readonly unknown[]).includes(name)) return refuse('unsupported', 'This app does not have this call.')
  try {
    return { ok: true, value: await handlers[name as CallName](host, payload, origin) }
  } catch (error) {
    if (error instanceof Denied) return refuse('denied', error.message)
    if (error instanceof Refusal) return refuse(error.code, 'The call failed.')
    // The system's message may hold paths; the page does not get it.
    return refuse('failed', 'The call failed.')
  }
}
