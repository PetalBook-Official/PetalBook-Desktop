// What the page sends to another app: `share.open` (apps.md §7.11), on macOS. The
// files are fetched or made first, into a folder of the app's own, and then the
// system's menu opens. Nothing of what was sent, nor where to, is written down.
import type { PopupOptions, PrintToPDFOptions, SharingItem } from 'electron'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Refusal } from './accountEngine.ts'
import { quarantine } from './downloadFiles.ts'
import { cleanFileName } from './downloadName.ts'
import type { PageAnswer, PageRequest } from './engineCalls.ts'
import { classify } from './navigation.ts'

type Rect = { x: number; y: number; width: number; height: number }
type File = { path: string; name: string }
export type Share = { at: Rect } & ({ kind: 'words'; text?: string; url?: string } | { kind: 'files'; files: File[] } | { kind: 'pdf'; name: string })

// Lengths are in characters, as the web cuts them.
const longer = (value: string, most: number) => value.length > most && (value.length > 2 * most || [...value].length > most)
const isText = (value: unknown, most: number): value is string => typeof value === 'string' && !longer(value, most)

// The object, when it has no field but these.
function record(value: unknown, keys: string[]): Record<string, unknown> | null {
  const is = typeof value === 'object' && value !== null && !Array.isArray(value)
  return is && Object.keys(value).every((key) => keys.includes(key)) ? (value as Record<string, unknown>) : null
}

function rect(value: unknown): Rect | null {
  const at = record(value, ['x', 'y', 'width', 'height'])
  if (!at || ![at['x'], at['y'], at['width'], at['height']].every(Number.isFinite)) return null
  const { x, y, width, height } = at as Rect
  return width < 0 || height < 0 ? null : { x, y, width, height }
}

function address(value: unknown): string | null {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || value.length > 4096 || !/^https?:\/\/[^\u0000-\u0020\u007f]+$/i.test(value)) return null
  return classify(value, null) === 'external' ? new URL(value).href : null
}

const written = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})+$/

// One part of a path: nothing a server or a disk could read as another place.
function isPlain(part: string): boolean {
  if (!written.test(part)) return false
  try {
    const read = decodeURIComponent(part)
    // eslint-disable-next-line no-control-regex
    return read !== '.' && read !== '..' && !/[/\\\u0000-\u001f\u007f]/.test(read)
  } catch {
    return false
  }
}

// A file of a space or of a page shared on its own, or the export of one page.
function isFilePath(path: string): boolean {
  if (path.length > 8192 || !path.startsWith('/')) return false
  const [before = '', ...query] = path.split('?')
  const parts = before.slice(1).split('/')
  if (query.length > 1 || !parts.every(isPlain)) return false
  const isDevice = parts[0] === 'device'
  if (isDevice) parts.shift()
  if (parts.shift() !== 'api') return false
  const asked = query[0]
  if (asked === undefined) {
    if (parts[0] === 'spaces' && parts[2] === 'files') return parts.length >= 4
    return !isDevice && parts[0] === 'shared' && parts[3] === 'files' && parts.length >= 5
  }
  const page = /^page=([^&=']+)&format=(?:md|html)$/.exec(asked)?.[1]
  return parts.length === 3 && parts[0] === 'spaces' && parts[2] === 'export' && page !== undefined && isPlain(page)
}

function fileList(value: unknown): File[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) return null
  const files = Array.from(value, (one) => record(one, ['path', 'name']))
  const fit = files.every((f) => f !== null && typeof f['path'] === 'string' && isFilePath(f['path']) && typeof f['name'] === 'string' && f['name'] !== '' && f['name'].length <= 4096)
  return fit ? (files as unknown as File[]) : null
}

function pdfName(value: unknown): string | null {
  const name = record(value, ['name'])?.['name']
  // eslint-disable-next-line no-control-regex
  const fit = typeof name === 'string' && Buffer.byteLength(name) <= 200 && name.endsWith('.pdf') && !/[/\\\u0000-\u001f\u007f-\u009f]/.test(name)
  return fit ? name : null
}

// null: not what the contract allows.
export function givenShare(payload: unknown): Share | null {
  const got = record(payload, ['title', 'text', 'url', 'files', 'pdf', 'at'])
  const at = rect(got?.['at'])
  if (!got || !at) return null
  const { title, text, url, files, pdf } = got
  if (title !== undefined && !isText(title, 300)) return null
  const words = text !== undefined || url !== undefined
  if ([words, files !== undefined, pdf !== undefined].filter(Boolean).length !== 1) return null
  if (files !== undefined) {
    const list = fileList(files)
    return list && { kind: 'files', at, files: list }
  }
  if (pdf !== undefined) {
    const name = pdfName(pdf)
    return name === null ? null : { kind: 'pdf', at, name }
  }
  if (text !== undefined && (!isText(text, 50_000) || text === '')) return null
  const href = url === undefined ? undefined : address(url)
  if (href === null) return null
  return { kind: 'words', at, ...(text === undefined ? {} : { text: text as string }), ...(href === undefined ? {} : { url: href }) }
}

type PlaceId = 'local' | 'account'

interface Page {
  getURL(): string
}

// Whether a window's page may send now: in front, on its place's own pages, and
// of a server's, somebody is signed in and it is not the sign-in.
export async function maySend(
  window: { isDestroyed(): boolean; isFocused(): boolean; webContents: Page },
  place: { id: PlaceId; origin(): string | null },
  signedIn: () => Promise<boolean>,
): Promise<boolean> {
  const here = () => {
    if (window.isDestroyed() || !window.isFocused()) return false
    const url = URL.parse(window.webContents.getURL())
    return url !== null && url.origin === place.origin() && (place.id === 'local' || url.pathname !== '/login')
  }
  if (!here()) return false
  if (place.id === 'account' && !(await signedIn())) return false
  return here()
}

// With the cookies of the page's session, past what stands in for the server to
// the page, and nowhere else.
export function fileOf(session: { fetch(url: string, init: RequestInit & { bypassCustomProtocolHandlers: boolean }): Promise<Response> }, url: string, client: string, signal: AbortSignal): Promise<Response> {
  return session.fetch(url, { credentials: 'include', redirect: 'error', cache: 'no-store', bypassCustomProtocolHandlers: true, headers: { 'petalbook-client': client }, signal })
}

// A file of the account: of the server, or below /device of the engine that keeps
// its spaces.
export async function accountFile(path: string, signal: AbortSignal, server: () => Promise<Response>, engine: { forPage(request: PageRequest): Promise<PageAnswer | 'closed' | 'stopped'> } | null): Promise<Response> {
  if (!path.startsWith('/device/')) return server()
  const answer = await engine?.forPage({ method: 'GET', path, headers: new Headers(), body: null, signal })
  if (!answer || typeof answer === 'string') throw new Refusal('failed')
  return new Response(answer.body, { status: answer.status, headers: answer.headers })
}

export interface Asker {
  place: PlaceId
  window: {
    isDestroyed(): boolean
    getContentSize(): number[]
    webContents: Page & {
      getZoomFactor(): number
      printToPDF(options: PrintToPDFOptions): Promise<Buffer>
      on(event: string, listener: () => void): unknown
      off(event: string, listener: () => void): unknown
    }
  }
  // Asked again before the menu opens.
  may(): Promise<boolean>
  // A path of the page's own place.
  fetch(path: string, signal: AbortSignal): Promise<Response>
}

export interface SendingHost {
  folder: string
  menu(item: SharingItem): { popup(options: PopupOptions): void; closePopup(window: never): void }
  paper(): 'A4' | 'Letter'
  // Of all the files of one call, in bytes. For the tests, as is open.
  limit?: number
  // How long nothing may come, in ms. For the tests.
  idle?: number
  open?: typeof open
}

const day = 24 * 60 * 60_000
const made = /^(local|account)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// No network, as Chromium names it, and a connection that broke off.
const network = /net::ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|NETWORK_IO_SUSPENDED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|DNS_TIMED_OUT|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED|CONNECTION_(?:REFUSED|RESET|CLOSED|ABORTED|FAILED|TIMED_OUT)|TIMED_OUT|EMPTY_RESPONSE|CONTENT_LENGTH_MISMATCH|INCOMPLETE_CHUNKED_ENCODING)\b/
// The same of the engine's answers, which come by Node.
const brokenOff = ['ECONNRESET', 'EPIPE']

// Waits for work only as long as the signal lets it.
function unless<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

// What an answer of ours other than the file means. 503 also says that the engine
// has no copy of the file and cannot get one.
async function refusal(status: number, read: () => Promise<Uint8Array | undefined>): Promise<Refusal['code']> {
  if (status === 404) return 'gone'
  if (status === 413) return 'too_large'
  if (status === 507) return 'disk_full'
  if (status !== 503) return 'failed'
  const parts: Uint8Array[] = []
  for (let size = 0, part = await read(); part; part = await read()) {
    parts.push(part)
    if ((size += part.length) > 4096) return 'failed'
  }
  try {
    return (JSON.parse(Buffer.concat(parts).toString()) as { error?: unknown }).error === 'not_cached' ? 'offline' : 'failed'
  } catch {
    return 'failed'
  }
}

export class Sending {
  private readonly host: SendingHost
  // The calls under way, the oldest first, and the menu last opened on a window
  // that has not said it closed.
  private readonly busy = new Set<{ window: Asker['window']; place: PlaceId; stop: AbortController }>()
  private readonly shown = new Map<Asker['window'], { place: PlaceId; close(): void }>()

  constructor(host: SendingHost) {
    this.host = host
  }

  // At start: what an earlier run left goes, and later what is a day old. Not as a
  // menu closes: the other app may still read.
  async prepare(): Promise<void> {
    await this.sweep()
    setInterval(() => void this.sweep({ olderThan: day }), 60 * 60_000).unref()
  }

  // Only the folders of calls, and only in a folder that is one: a link is removed
  // or left, never followed.
  private async sweep({ olderThan = 0, place }: { olderThan?: number; place?: PlaceId } = {}): Promise<void> {
    const { folder } = this.host
    try {
      if (!(await lstat(folder)).isDirectory()) return
      for (const name of await readdir(folder)) {
        const of = made.exec(name)?.[1]
        if (!of || (place && of !== place)) continue
        const call = join(folder, name)
        try {
          if (olderThan && Date.now() - (await lstat(call)).mtimeMs < olderThan) continue
          await rm(call, { recursive: true, force: true })
        } catch {
          // Tried again later.
        }
      }
    } catch {
      // Not there yet.
    }
  }

  // Signed out: what is under way ends, and what was fetched goes at once. An app
  // that has a file open keeps reading it; one that has not yet, finds none.
  async forget(place: PlaceId): Promise<void> {
    for (const call of this.busy) if (call.place === place) call.stop.abort()
    for (const menu of this.shown.values()) if (menu.place === place) menu.close()
    await this.sweep({ place })
  }

  // Resolves when the menu is open. What becomes of it the page is not told. A
  // call ends the one before it on its window.
  async send(asker: Asker, share: Share): Promise<void> {
    const { window, place } = asker
    const contents = window.webContents
    const shown = () => URL.parse(contents.getURL())?.pathname
    // Of the page that asks: a PDF is of this one or of none.
    const before = shown()
    const call = { window, place, stop: new AbortController() }
    const { signal } = call.stop
    this.busy.add(call)
    const gone = () => call.stop.abort()
    const events = ['did-navigate', 'destroyed', 'render-process-gone']
    for (const event of events) contents.on(event, gone)
    let folder: string | undefined
    try {
      if (!(await asker.may())) throw new Refusal('denied')
      signal.throwIfAborted()
      for (const other of this.busy) {
        if (other === call) break
        if (other.window === window) other.stop.abort()
      }
      // Not waited for: a menu may never say that it closed.
      const old = this.shown.get(window)
      this.shown.delete(window)
      old?.close()
      let item: SharingItem
      if (share.kind === 'words') {
        item = { ...(share.text === undefined ? {} : { texts: [share.text] }), ...(share.url === undefined ? {} : { urls: [share.url] }) }
      } else {
        folder = await this.newFolder(place)
        if (share.kind === 'files') item = { filePaths: await this.fetched(asker, folder, share.files, signal) }
        else {
          const path = await this.print(contents, folder, share.name)
          if (shown() !== before) throw new Refusal('failed')
          item = { filePaths: [path] }
        }
      }
      signal.throwIfAborted()
      if (!(await asker.may())) throw new Refusal('denied')
      signal.throwIfAborted()
      this.popup(asker, item, share.at)
    } catch (error) {
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {})
      if (error instanceof Refusal) throw error
      const { code = '', message } = error as NodeJS.ErrnoException
      if (signal.aborted) throw new Refusal('failed')
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new Refusal('disk_full')
      throw new Refusal(network.test(message) || brokenOff.includes(code) ? 'offline' : 'failed')
    } finally {
      for (const event of events) contents.off(event, gone)
      this.busy.delete(call)
    }
  }

  private popup({ window, place }: Asker, item: SharingItem, at: Rect): void {
    const zoom = window.webContents.getZoomFactor()
    const [width = 0, height = 0] = window.getContentSize()
    const within = (value: number, most: number) => Math.min(Math.max(Math.round(value * zoom), 0), most)
    const menu = this.host.menu(item)
    const entry = { place, close: () => menu.closePopup(window as never) }
    this.shown.set(window, entry)
    const closed = () => void (this.shown.get(window) === entry && this.shown.delete(window))
    try {
      // Below what was pressed. It returns before the menu closes; the callback
      // says when that is.
      menu.popup({ window: window as never, x: within(at.x, width), y: within(at.y + at.height, height), callback: closed })
    } catch (error) {
      closed()
      throw error
    }
  }

  private async newFolder(place: PlaceId): Promise<string> {
    const { folder } = this.host
    await mkdir(folder, { recursive: true, mode: 0o700 })
    // A link in its place would take the files elsewhere.
    if (!(await lstat(folder)).isDirectory()) throw new Refusal('failed')
    await chmod(folder, 0o700)
    const call = join(folder, `${place}-${randomUUID()}`)
    await mkdir(call, { mode: 0o700 })
    return call
  }

  // Each file has a folder of its own, so that two may have one name.
  private async place(folder: string, index: number, name: string) {
    const own = join(folder, String(index))
    await mkdir(own, { mode: 0o700 })
    const path = join(own, cleanFileName(name))
    return { path, file: await (this.host.open ?? open)(path, 'wx', 0o600) }
  }

  // The page's print layout, as its own print gives it: backgrounds only where the
  // style sheet asks for them, and its margins. The page stays as it is until this
  // returns. A space that lets nothing leave says so in that layout.
  private async print(contents: Asker['window']['webContents'], folder: string, name: string): Promise<string> {
    const data = await contents.printToPDF({ pageSize: this.host.paper(), preferCSSPageSize: true, printBackground: false })
    // A name of nothing but its ending would lose it, and be hidden with it.
    const { path, file } = await this.place(folder, 0, cleanFileName(name).endsWith('.pdf') ? name : 'download.pdf')
    try {
      await file.writeFile(data)
      await file.sync()
    } finally {
      await file.close()
    }
    return path
  }

  private async fetched(asker: Asker, folder: string, files: File[], signal: AbortSignal): Promise<string[]> {
    const paths: string[] = []
    let left = this.host.limit ?? 100 * 1024 * 1024
    for (const [index, { path: from, name }] of files.entries()) {
      signal.throwIfAborted()
      // A server may take a request and then say nothing.
      const quiet = new AbortController()
      const timer = setTimeout(() => quiet.abort(new Refusal('offline')), this.host.idle ?? 30_000)
      const both = AbortSignal.any([signal, quiet.signal])
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      const cancel = () => void reader?.cancel().catch(() => {})
      const read = async () => {
        const { value } = await unless(both, reader!.read())
        both.throwIfAborted()
        timer.refresh()
        return value
      }
      try {
        const asked = asker.fetch(from, both)
        // One that comes after all is not left open.
        void asked.then((late) => void (both.aborted && !reader && late.body?.cancel())).catch(() => {})
        const answer = await unless(both, asked)
        timer.refresh()
        reader = answer.body?.getReader()
        both.addEventListener('abort', cancel)
        // Without this header something else answered, as a network's sign-in page.
        if (answer.headers.get('petalbook-api') !== '1') throw new Refusal('failed')
        if (answer.status !== 200) throw new Refusal(await refusal(answer.status, async () => (reader ? read() : undefined)))
        if (!reader) throw new Refusal('failed')
        const { path, file } = await this.place(folder, index, name)
        let size = 0
        try {
          for (let part = await read(); part; part = await read()) {
            size += part.length
            if (size > left) throw new Refusal('too_large')
            await file.writeFile(part)
          }
        } finally {
          await file.close()
        }
        // Broken off, and not said so.
        if (!answer.headers.has('content-encoding') && size < Number(answer.headers.get('content-length'))) throw new Refusal('offline')
        left -= size
        await quarantine(path)
        paths.push(path)
      } finally {
        clearTimeout(timer)
        both.removeEventListener('abort', cancel)
        cancel()
      }
    }
    return paths
  }
}
