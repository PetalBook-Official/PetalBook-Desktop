// The server's window (apps design 6.1): its pages are at the server's own
// address, the interface comes from this device, /api goes to the server and
// /device/api is kept for the engine. No redirect is followed and no
// certificate error is passed over.
import { net, type Session } from 'electron'
import { readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { secretHeader, sessionIn } from './appSignIn.ts'
import type { PageAnswer, PageRequest } from './engineCalls.ts'
import { answerHeaders, fileFor, fileHeaders, httpOnly, makesSession, mayCall, route, untilTheEnd, withoutCookies } from './carrierRules.ts'
import { type Asked, Requests } from './requests.ts'

// The release check looks for this name in a packaged app.
const name = 'petalbook-carrier'
// A request body up to this size is read first and sent with its length, so
// that the server can refuse it by its size. The page's own Content-Length
// does not reach the handler.
const held = 32 << 20

const bodiless = new Set([101, 204, 205, 304])
const reading = new Set(['GET', 'HEAD', 'OPTIONS'])

function filesBelow(root: string): Set<string> {
  const entries = readdirSync(root, { recursive: true, withFileTypes: true })
  return new Set(entries.filter((e) => e.isFile()).map((e) => relative(root, join(e.parentPath, e.name)).split(sep).join('/')))
}

const answer = (status: number, statusText: string, headers: Headers, body: BodyInit | null) =>
  new Response(bodiless.has(status) ? null : body, { status, statusText, headers: answerHeaders(headers) })

// What the server is told of the kind of request; the origin is its own.
function fetchHeaders(type: string | undefined): [mode: string, dest: string] {
  if (type === 'mainFrame') return ['navigate', 'document']
  if (type === 'subFrame') return ['navigate', 'iframe']
  return type === 'image' ? ['no-cors', 'image'] : ['cors', 'empty']
}

export interface Carrier {
  // Resolves when no write is on its way to the server.
  idle(limit: number): Promise<void>
  // Whether the server owes a page an answer.
  isAwaited(): boolean
  // No answer to a request made until now sets a cookie any more.
  seal(): void
}

// The app's sign-in, as far as the page's requests are part of it (appSignIn.ts).
export interface Signs {
  // The name of the session's cookie.
  cookie: string
  // What goes with the page's requests; null: nothing.
  secret(): string | null
  // Whether a request that makes a session is held back.
  refuses(): boolean
  // The server gives the page a session. Returns whether it may be there.
  gives(value: string, secret: string | null): boolean
}

export interface Carried {
  origin: string
  webRoot: string
  signs: Signs
  // The spaces kept on this device: a word when nothing answers for them now.
  device?: ((request: PageRequest) => Promise<PageAnswer | 'closed' | 'stopped'>) | undefined
  // Whether the server has answered.
  reached(isThere: boolean): void
}

export function carry(ses: Session, { origin, webRoot, signs, device, reached }: Carried): Carrier {
  const scheme = new URL(origin).protocol.slice(0, -1)
  // Read once: no path of a request can name a file outside this list.
  const files = filesBelow(webRoot)
  if (!files.has('index.html')) throw new Error(`${name}: ${webRoot} holds no interface`)
  const requests = new Requests()
  const writes = new Set<Promise<unknown>>()
  let awaited = 0

  // Those made before the last sign-out, the carrier's own among them: the
  // server renews the cookie of a session now and then, and such an answer may
  // come after the person has signed out.
  const open = new Set<number>()
  const sealed = new Set<number>()
  // Those that may change something, from the moment they are seen. On a busy computer
  // the handler is called a while later, and the page that made one may have gone:
  // its request then names no page.
  const seen = new Set<number>()
  // The secret that each request was sent with.
  const secrets = new Map<number, string>()

  ses.webRequest.onBeforeRequest((details, callback) => {
    open.add(details.id)
    if (!reading.has(details.method)) seen.add(details.id)
    // The page's own requests, not those the carrier makes for them.
    if (details.webContentsId !== undefined && details.url.startsWith(`${scheme}:`))
      requests.began(details.id, details.method, details.url, details.resourceType)
    callback({})
  })
  const ended = (id: number, failed: boolean) => {
    open.delete(id)
    sealed.delete(id)
    seen.delete(id)
    secrets.delete(id)
    requests.ended(id, failed)
  }
  ses.webRequest.onCompleted((details) => ended(details.id, false))
  ses.webRequest.onErrorOccurred((details) => ended(details.id, true))
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const secret = details.webContentsId === undefined ? details.requestHeaders[secretHeader] : undefined
    if (secret) secrets.set(details.id, secret)
    callback({})
  })
  // Before a session is among the cookies it is known whether it is one of a
  // sign-in that is not finished.
  const received = (id: number, given: Record<string, string[]>): Record<string, string[]> => {
    if (sealed.has(id)) return withoutCookies(given)
    const secret = secrets.get(id) ?? null
    const cookies = Object.entries(given).flatMap(([name, values]) => (name.toLowerCase() === 'set-cookie' ? values : []))
    const session = cookies.map((c) => sessionIn(c, signs.cookie, 0)).findLast((s) => s !== null)
    if (session && !signs.gives(session.value, secret)) return withoutCookies(given)
    return httpOnly(session && secret !== null ? Object.fromEntries(Object.entries(given).map(([name, values]) => [name, name.toLowerCase() === 'set-cookie' ? values.map(untilTheEnd) : values])) : given)
  }
  ses.webRequest.onHeadersReceived((details, callback) => callback(details.responseHeaders ? { responseHeaders: received(details.id, details.responseHeaders) } : {}))

  // A body of any length, sent on as it is read. The answer to an upload is
  // small, and is read whole.
  async function upload(url: string, method: string, headers: Headers, first: Uint8Array[], rest: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): Promise<Response> {
    // It may have been canceled while its start was read.
    signal?.throwIfAborted()
    const request = net.request({ method, url, session: ses, redirect: 'error', useSessionCookies: true, bypassCustomProtocolHandlers: true })
    for (const [key, value] of headers) if (key !== 'content-length' && key !== 'host') request.setHeader(key, value)
    request.chunkedEncoding = true
    let over = false
    const answered = new Promise<Response>((resolve, reject) => {
      // A server that refuses a body closes the connection on the rest of it,
      // and the failed write may be told before the end of the answer. Once
      // there is a refusal it counts, with what has come of its text.
      let failed = reject
      request.on('response', (response) => {
        const parts: Buffer[] = []
        const end = () => {
          const given = new Headers()
          for (const [key, value] of Object.entries(response.headers)) for (const v of [value].flat()) given.append(key, v)
          resolve(answer(response.statusCode, response.statusMessage, given, Buffer.concat(parts)))
        }
        if (response.statusCode >= 400) {
          over = true
          failed = () => void setTimeout(end, 500)
        }
        response.on('data', (part: Buffer) => parts.push(part))
        response.on('error', (error: Error) => failed(error))
        response.on('aborted', () => failed(new Error('aborted')))
        response.on('end', end)
      })
      request.on('error', (error) => failed(error))
      request.on('abort', () => reject(new Error('aborted')))
    })
    const settled = answered.then(
      () => void (over = true),
      () => void (over = true),
    )
    const abort = () => request.abort()
    signal?.addEventListener('abort', abort)
    // Waits for each piece to be taken, unless the server answered early.
    const write = (part: Uint8Array) =>
      Promise.race([settled, new Promise<void>((resolve) => request.write(Buffer.from(part), undefined, () => resolve()))])
    try {
      for (const part of first) if (!over) await write(part)
      while (!over) {
        const { done, value } = await rest.read()
        if (done) break
        await write(value)
      }
      if (!over) request.end()
      return await answered
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  async function forward(request: Request, asked: Asked | undefined): Promise<Response> {
    const signal = asked?.signal
    signal?.throwIfAborted()
    const headers = new Headers(request.headers)
    const [mode, dest] = fetchHeaders(asked?.type)
    headers.set('origin', origin)
    headers.set('sec-fetch-mode', mode)
    headers.set('sec-fetch-dest', dest)
    // Never the page's own words for these.
    headers.delete('authorization')
    headers.delete(secretHeader)
    const secret = signs.secret()
    if (secret !== null && mode !== 'navigate') headers.set(secretHeader, secret)
    let body: Buffer<ArrayBuffer> | undefined
    const reader = request.body?.getReader()
    if (reader) {
      const parts: Uint8Array[] = []
      for (let size = 0; size <= held; ) {
        const { done, value } = await reader.read()
        signal?.throwIfAborted()
        if (done) {
          body = Buffer.concat(parts)
          break
        }
        parts.push(value)
        size += value.length
      }
      if (!body) return upload(request.url, request.method, headers, parts, reader, signal)
    }
    const response = await ses.fetch(request.url, {
      method: request.method,
      headers,
      redirect: 'error',
      credentials: request.credentials === 'omit' ? 'omit' : 'include',
      bypassCustomProtocolHandlers: true,
      ...(body ? { body } : {}),
      ...(signal ? { signal } : {}),
    })
    return answer(response.status, response.statusText, response.headers, request.method === 'HEAD' ? null : response.body)
  }

  const underWay = (sent: Promise<unknown>) => {
    writes.add(sent)
    void sent.finally(() => writes.delete(sent)).catch(() => {})
  }

  // What the engine of the account answers. Only to the page's own requests: no
  // address of it is ever a page or a frame. Without PetalBook-API there was no
  // answer, and a write may or may not have been made.
  async function kept(request: Request, asked: Asked | undefined): Promise<Response> {
    const initiator = (request as Request & { initiatorOrigin?: string }).initiatorOrigin
    // The last write of a page of ours that has gone meanwhile. Nobody is told the answer.
    const isLast = !asked && !reading.has(request.method) && initiator === origin
    if (!isLast && (!asked || asked.type === 'mainFrame' || asked.type === 'subFrame')) return new Response(null, { status: asked?.type === 'mainFrame' ? 204 : 403 })
    if (!mayCall(initiator, origin)) return new Response(null, { status: 403 })
    const none = (error: string) => Response.json({ error }, { status: 503, headers: { 'cache-control': 'no-store', 'content-disposition': 'attachment' } })
    if (!device) return none('closed')
    const { pathname, search } = new URL(request.url)
    const ask = async () => {
      const body = request.body ? Buffer.from(await request.arrayBuffer()) : null
      const signal = asked?.signal ?? new AbortController().signal
      signal.throwIfAborted()
      return device({ method: request.method, path: `${pathname}${search}`, headers: request.headers, body, signal })
    }
    const sent = ask()
    if (!reading.has(request.method)) underWay(sent)
    try {
      const given = await sent
      if (isLast) return new Response(null, { status: 204 })
      return typeof given === 'string' ? none(given) : answer(given.status, '', given.headers, request.method === 'HEAD' ? null : given.body)
    } catch {
      return none('closed')
    }
  }

  async function server(request: Request, asked: Asked | undefined): Promise<Response> {
    // A request nothing is known of is taken for a page.
    const page = !asked || asked.type === 'mainFrame' || asked.type === 'subFrame'
    const initiator = (request as Request & { initiatorOrigin?: string }).initiatorOrigin
    if (!mayCall(initiator, origin)) return new Response(null, { status: 403 })
    // As the server says it.
    if (makesSession(request.method, request.url) && signs.refuses()) return Response.json({ error: 'signin_expired' }, { status: 409, headers: { 'petalbook-api': '1', 'cache-control': 'no-store', 'content-disposition': 'attachment' } })
    const sent = forward(request, asked)
    if (!reading.has(request.method)) underWay(sent)
    awaited++
    try {
      const answered = await sent
      reached(true)
      return answered
    } catch {
      if (!asked?.signal.aborted) reached(false)
      // A page that cannot be had leaves the one that is there.
      return page ? new Response(null, { status: 204 }) : Response.error()
    } finally {
      awaited--
    }
  }

  async function file(request: Request): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } })
    const found = fileFor(new URL(request.url).pathname, files)
    if (found === null) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } })
    const body = request.method === 'HEAD' ? null : await readFile(join(webRoot, found))
    return new Response(body, { headers: fileHeaders(found) })
  }

  // Another address of the server's scheme: a picture in a page, and nothing
  // else, asked for without cookies.
  async function picture(request: Request, asked: Asked | undefined): Promise<Response> {
    if (asked?.type !== 'image' || request.method !== 'GET') return Response.error()
    try {
      const response = await ses.fetch(request.url, {
        credentials: 'omit',
        redirect: 'error',
        signal: asked.signal,
        bypassCustomProtocolHandlers: true,
      })
      return answer(response.status, response.statusText, response.headers, response.body)
    } catch {
      return Response.error()
    }
  }

  ses.protocol.handle(scheme, (request) => {
    const asked = requests.take(request.method, request.url)
    // A service worker would answer in the carrier's place.
    if (request.headers.get('service-worker') === 'script') return new Response(null, { status: 403 })
    switch (route(request.url, origin)) {
      case 'server':
        return server(request, asked)
      case 'closed':
        // A page that cannot be had leaves the one that is there.
        return new Response(null, { status: asked?.type === 'mainFrame' ? 204 : 403 })
      case 'device':
        return kept(request, asked)
      case 'file':
        return file(request)
      case 'foreign':
        return picture(request, asked)
    }
  })

  return {
    async idle(limit) {
      for (let waited = 0; writes.size + seen.size > 0 && waited < limit; waited += 50) await new Promise((r) => setTimeout(r, 50))
    },
    isAwaited: () => awaited > 0,
    seal() {
      for (const id of open) sealed.add(id)
    },
  }
}
