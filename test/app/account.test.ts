// The development build's server window against a small stand-in for a server
// and its interface. The app is bundled into a folder of its own with the
// stand-in's address, so dist/ stays the ordinary build.
import assert from 'node:assert/strict'
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, afterEach, before, test } from 'node:test'
import { _electron, type Page } from 'playwright-core'
import { type Build, bundle } from '../../scripts/bundle.ts'
import { ofServer } from '../../src/main/ofServer.ts'
import { appRoot, args, enginePids, fitting, isStarted, quit, type Run, situation, startScreen, trial, uncaught, until, within } from './helpers.ts'

const electronPath = createRequire(import.meta.url)('electron') as string

// The stand-in's interface: a sign-in form and one text.
const index = `<!doctype html><meta charset="utf-8"><title>Stand-in</title><h1>Stand-in</h1>
<form id="signin" hidden><input id="user"><input id="password" type="password"><button>Sign in</button></form>
<textarea id="text" hidden></textarea><script src="/assets/app.js"></script>`
const script = `
const $ = (id) => document.getElementById(id)
const save = (keepalive) => fetch('/api/page', { method: 'PUT', body: $('text').value, keepalive })
let timer, dirty = false
async function show() {
  const signedIn = (await fetch('/api/session')).ok
  $('signin').hidden = signedIn
  if (signedIn) $('text').value = await (await fetch('/api/page')).text()
  $('text').hidden = !signedIn
  // As the web app: only a page that has settings listens.
  if (signedIn) petalbookShell.on('menu.command', (command) => (document.title = command.id))
  if (signedIn) petalbookShell.on('nav.open', ({ path }) => history.pushState({}, '', path))
}
$('signin').addEventListener('submit', async (event) => {
  event.preventDefault()
  await petalbookShell.call('account.signIn', {})
  await fetch('/api/login', { method: 'POST', body: JSON.stringify({ user: $('user').value, password: $('password').value }) })
  await petalbookShell.call('signin.finish')
  await show()
})
$('text').addEventListener('input', () => {
  dirty = true
  clearTimeout(timer)
  timer = setTimeout(() => { dirty = false; void save() }, 60000)
})
// As the web app: what is unsent goes as the page does.
addEventListener('pagehide', () => { if (dirty) void save(true) })
show()
`

// The stand-in's size limit, refused as Go's server does it: by the declared
// size before the body is read, else once that much of it has come; then the
// connection is closed with the rest unread.
const limit = 10 << 20
function refuseLarge(req: IncomingMessage, res: ServerResponse): void {
  const size = req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length'])
  let come = 0
  const refuse = () => {
    req.pause()
    // Go ends its side and closes a while later. Node would close at once, and
    // Windows then drops the answer that has not been read yet.
    ;(req.socket as typeof req.socket & { destroySoon(): void }).destroySoon = () => req.socket.end()
    res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({ error: 'too_large', size }))
    setTimeout(() => req.socket.destroy(), 500)
  }
  if (size !== undefined && size > limit) return refuse()
  req.on('data', (part: Buffer) => {
    const before = come
    come += part.length
    if (before <= limit && come > limit) refuse()
  })
  req.on('end', () => {
    if (come <= limit) res.end()
  })
}

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpVHQAAAABJRU5ErkJggg==', 'base64')

const password = randomBytes(12).toString('hex')

interface Seen {
  path: string
  headers: IncomingMessage['headers']
  // The connection ended before the answer did, or before the body did.
  gone: boolean
}

function standIn(tls?: { key: Buffer; cert: Buffer }) {
  const seen: Seen[] = []
  const state = { text: 'Start.', session: randomBytes(12).toString('hex'), other: '', events: undefined as ServerResponse | undefined, away: false, ended: [] as string[], renewal: undefined as ServerResponse | undefined, apps: false, count: 0, token: '', access: '', person: 'person-a', unread: [] as object[], revoked: [] as string[] }
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    // No network, as the app sees it.
    if (state.away) return void req.socket.destroy()
    const path = req.url ?? '/'
    const entry: Seen = { path, headers: req.headers, gone: false }
    seen.push(entry)
    res.on('close', () => (entry.gone ||= !res.writableFinished))
    req.on('aborted', () => (entry.gone = true))
    if (path === '/api/limited') return refuseLarge(req, res)
    const parts: Buffer[] = []
    req.on('data', (part: Buffer) => parts.push(part))
    const signedIn = (req.headers.cookie ?? '').includes(`petalbook_session=${state.session}`)
    req.on('end', () => {
      const body = Buffer.concat(parts)
      const send = (status: number, type: string, text: string | Buffer, extra: Record<string, string> = {}) =>
        res.writeHead(status, { 'content-type': type, ...extra }).end(text)
      // One pixel, for anyone who asks.
      if (path.endsWith('/pic.png')) return void send(200, 'image/png', pixel)
      // As the server: also of a session it does not know.
      if (path === '/api/logout') {
        state.ended.push(req.headers.cookie ?? '')
        return void send(200, 'application/json', '{"idpLogout":""}', { 'set-cookie': 'petalbook_session=; Path=/; Max-Age=0' })
      }
      // Answered when the test says so, with the session's cookie once more.
      if (path === '/api/renewal') return void (state.renewal = res)
      const json = (status: number, value: object, extra: Record<string, string> = {}) => send(status, 'application/json', JSON.stringify(value), extra)
      const own = (id: string) => ({ 'set-cookie': `petalbook_session=${id}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax` })
      // The sign-in of an app (docs/api.md); without it a server knows no such path.
      if (/^\/(api\/app|oauth)\//.test(path)) {
        if (!state.apps) return void json(404, { error: 'not_found' })
        const given = () => ({ access_token: (state.access = `pba_${randomBytes(8).toString('hex')}`), refresh_token: (state.token = `pbr_${randomBytes(8).toString('hex')}`), expires_in: 3_600, token_type: 'Bearer' })
        if (path === '/api/app/signin') return void json(200, { secret: `pbs_${++state.count}`, attempt: 'a' })
        if (path === '/api/app/signin/finish') return void (signedIn && req.headers['petalbook-signin'] === `pbs_${state.count}` ? json(200, { device: { id: `device-of-${state.person}` }, ...given() }) : json(409, { error: 'signin_expired' }))
        if (path === '/oauth/token') return void (new URLSearchParams(body.toString()).get('refresh_token') === state.token ? json(200, given()) : json(400, { error: 'invalid_grant' }))
        if (path === '/oauth/revoke') return void (state.revoked.push(new URLSearchParams(body.toString()).get('token')!), json(200, {}))
        if (req.headers.authorization !== `Bearer ${state.access}`) return void json(401, { error: 'token_expired' })
        state.session = randomBytes(12).toString('hex')
        return void res.writeHead(204, own(state.session)).end()
      }
      if (path === '/api/session' && req.headers.authorization === `Bearer ${state.access}`) return void json(200, { user: { id: state.person } })
      if (path === '/api/login') {
        if (JSON.parse(body.toString()).password !== password) return void send(401, 'text/plain', 'no')
        // Without HttpOnly, which the app adds.
        return void send(200, 'text/plain', 'ok', { 'set-cookie': `petalbook_session=${state.session}; Path=/; Max-Age=3600; SameSite=Lax` })
      }
      if (path.startsWith('/api/') && path !== '/api/html' && !signedIn) return void send(401, 'text/plain', 'sign in')
      if (path === '/api/session') return void send(200, 'application/json', '{}')
      if (path === '/api/notifications/unread') return void json(200, { count: state.unread.length })
      if (path.startsWith('/api/notifications?')) return void json(200, { items: state.unread })
      if (path === '/api/page') {
        if (req.method === 'PUT') state.text = body.toString()
        return void send(200, 'text/plain', state.text)
      }
      if (path === '/api/html') return void send(200, 'text/html', `<script>window.opener?.postMessage('ran','*');parent.postMessage('ran','*');document.title='ran'</script>`)
      const redirect = /^\/api\/redirect\/(\d+)$/.exec(path)
      if (redirect) return void send(Number(redirect[1]), 'text/plain', '', { location: `${state.other}/landing` })
      if (path === '/api/hang') return
      // A download that stays under way.
      if (path === '/api/slow') return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '1000000' }).write(Buffer.alloc(100_000))
      if (path === '/api/upload') return void send(200, 'application/json', JSON.stringify({ size: body.length, sha: createHash('sha256').update(body).digest('hex') }))
      if (path === '/api/range') {
        const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
        if (!match) return void send(200, 'application/octet-stream', '0123456789')
        const [from, to] = [Number(match[1]), Number(match[2])]
        return void send(206, 'application/octet-stream', '0123456789'.slice(from, to + 1), { 'content-range': `bytes ${from}-${to}/10` })
      }
      if (path === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: first\n\n')
        state.events = res
        return
      }
      send(404, 'text/plain', 'none')
    })
  }
  const server: Server = tls ? createTlsServer(tls, handle) : createServer(handle)
  return {
    seen,
    state,
    last: (path: string) => seen.findLast((s) => s.path === path),
    async listen(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `${tls ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`
    },
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}

// The server of each app, and the session of its account in each run.
const origins = new Map<string, string>()
const partitions = new WeakMap<Run, string>()

// A folder that runs as the app: the development build for this server, the
// stand-in's interface and the fetched engine.
// keeps: with an engine that keeps spaces, a stand-in in <app>/engine.
async function devApp(dir: string, origin: string, keeps = false, build: Build = 'development'): Promise<string> {
  const app = join(dir, 'app')
  origins.set(app, origin)
  await bundle({ server: origin, build, keepsSpaces: keeps, out: join(app, 'dist') })
  copyFileSync(join(appRoot, 'package.json'), join(app, 'package.json'))
  mkdirSync(join(app, 'vendor-bin', 'web', 'assets'), { recursive: true })
  writeFileSync(join(app, 'vendor-bin', 'web', 'index.html'), index)
  writeFileSync(join(app, 'vendor-bin', 'web', 'assets', 'app.js'), script)
  const target = `${process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'}-${process.arch}`
  if (keeps) {
    mkdirSync(join(app, 'engine'))
    copyFileSync(join(appRoot, 'test', 'app', 'stand-in-engine.mjs'), join(app, 'engine', 'stand-in.mjs'))
    writeFileSync(join(app, 'engine', 'petalbook-engine'), `#!/bin/sh\nexec "${process.execPath}" "${join(app, 'engine', 'stand-in.mjs')}" "$@"\n`, { mode: 0o755 })
    mkdirSync(join(app, 'vendor-bin', target))
    symlinkSync(join(app, 'engine'), join(app, 'vendor-bin', target, 'engine'))
  } else symlinkSync(join(appRoot, 'vendor-bin', target), join(app, 'vendor-bin', target), 'junction')
  return app
}

// first: a file that runs in the main process before the app's own code.
async function launch(dir: string, app: string, started: ChildProcess[], first?: string, switches: string[] = []): Promise<Run> {
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  const electron = await _electron.launch({
    executablePath: electronPath,
    chromiumSandbox: true,
    cwd: app,
    args: [...(first ? ['-r', first] : []), '.', ...args(join(dir, 'data')), ...switches],
    env: {
      ...(process.env as Record<string, string>),
      ...(process.platform === 'linux'
        ? { HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'share'), XDG_CACHE_HOME: join(home, 'cache') }
        : {}),
    },
  })
  const child = electron.process()
  started.push(child)
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  // The start screen lies over the first page until that has drawn.
  const shown = () => electron.windows().find((w) => /^https?:/.test(w.url()))
  await until(async () => shown() !== undefined && (await isStarted(electron)), 'the server’s page', 60_000)
  const page = shown()!
  await page.waitForSelector('h1')
  const run = { electron, page, exited, pid: child.pid! }
  thrown.push(await within('the first answer of the main process', uncaught(run), () => situation(run)))
  // Downloads go to a folder of the trial, without a dialog, and are listed.
  const partition = ofServer('', origins.get(app)!).partition
  partitions.set(run, partition)
  const standIns = electron.evaluate(({ dialog, session }, [folder, partition]) => {
    // A message box needs a display.
    dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox
    const saved: string[] = []
    Object.assign(globalThis, { saved, partition })
    session.fromPartition(partition!).prependListener('will-download', (_event, item) => void saved.push(new URL(item.getURL()).pathname))
    let chosen = 0
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: `${folder}/download-${chosen++}` })) as never
  }, [dir, partition])
  await within('the stand-ins for the dialogs', standIns, () => situation(run))
  return run
}

// What each run throws and nobody catches.
const thrown: string[][] = []

const saved = (run: Run) => run.electron.evaluate(() => (globalThis as { saved?: string[] }).saved ?? [])

const menu = (run: Run, labels: string[]) =>
  run.electron.evaluate(({ Menu }, wanted) => {
    const items = Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? [])
    const item = items.find((i) => wanted.includes(i.label))
    if (!item) throw new Error('no such menu item')
    item.click()
  }, labels)

async function signIn(page: Page): Promise<void> {
  await page.locator('#user').fill('tester')
  await page.locator('#password').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.locator('#text').waitFor()
}

// What the app has of the account at `server`.
const onServer = (data: string, at = origin) => ofServer(data, at)

const server = standIn()
const other = standIn()
const app = trial()
const started: ChildProcess[] = []
let origin = ''
let folder = ''

before(async () => {
  origin = await server.listen()
  server.state.other = await other.listen()
  folder = await devApp(app.dir, origin)
})
afterEach(() => assert.deepEqual(thrown.splice(0).flat(), [], 'errors nobody caught in the main process'))
after(() => {
  for (const child of started) child.kill('SIGKILL')
  server.close()
  other.close()
  app.clean()
})

test('sign in, edit, quit at once, start again: still signed in, the text is there', async () => {
  let run = await launch(app.dir, folder, started)
  assert.equal(run.page.url(), `${origin}/`)
  await signIn(run.page)
  assert.equal(await run.page.evaluate(() => document.cookie), '', 'the page reads the cookie')
  const session = server.last('/api/session')!.headers
  assert.equal(session.origin, origin)
  assert.equal(session['sec-fetch-site'], 'same-origin')
  assert.equal(session['sec-fetch-mode'], 'cors')
  assert.equal(server.last('/api/login')!.headers.origin, origin)
  assert.equal(server.seen.some((s) => !s.path.startsWith('/api/')), false, 'a file was asked of the server')
  // No engine until this computer's pages are asked for.
  assert.deepEqual(await enginePids(run.electron), [])

  // Typed, and not yet sent when the app is quit.
  await run.page.locator('#text').fill('Typed just before quitting.')
  await quit(run)
  assert.equal(server.state.text, 'Typed just before quitting.')

  run = await launch(app.dir, folder, started)
  await run.page.locator('#text').waitFor()
  await until(async () => (await run.page.locator('#text').inputValue()) === 'Typed just before quitting.', 'the text')
  await quit(run)
})

// On a busy computer the app sees the page's last write a while before its handler is called.
test('quit with the last writes seen and not yet taken: the server and the kept spaces get them', { skip: process.platform === 'win32' }, async (t) => {
  const own = trial()
  t.after(own.clean)
  const code = join(own.dir, 'first.cjs')
  writeFileSync(
    code,
    `const { app } = require('electron')
     app.on('session-created', ({ protocol }) => {
       const handle = protocol.handle.bind(protocol)
       protocol.handle = (scheme, answer) => handle(scheme, async (request) => {
         if (request.method === 'PUT') await new Promise((resolve) => setTimeout(resolve, 700))
         return answer(request)
       })
     })`,
  )
  const server = standIn()
  t.after(server.close)
  const at = await server.listen()
  server.state.apps = true
  const kept = await devApp(own.dir, at, true)
  const run = await launch(own.dir, kept, started, code)
  await signIn(run.page)
  const isOpen = () => run.page.evaluate(() => fetch('/device/api/copies').then((r) => r.status === 200))
  await until(isOpen, 'the engine')
  await run.page.evaluate(() => addEventListener('pagehide', () => void fetch('/device/api/last', { method: 'PUT', body: 'Also this.', keepalive: true })))
  await run.page.locator('#text').fill('Seen and not yet taken.')
  await quit(run)
  assert.equal(server.state.text, 'Seen and not yet taken.')
  assert.match(readFileSync(join(kept, 'engine', 'engine.log'), 'utf8'), /^PUT \/device\/api\/last .*Also this\.$/m)
})

// Also one that was maximized, which on some systems shows a window by itself.
test('the server’s window is shown with the start screen on it, until its page has drawn', async (t) => {
  for (const maximized of [false, true]) {
    const own = trial()
    t.after(own.clean)
    mkdirSync(own.data)
    const place = { x: 100, y: 50, width: 1000, height: 700, maximized, account: true }
    writeFileSync(join(own.data, 'app.json'), JSON.stringify({ v: 1, port: 41_999, windows: [place] }))
    const code = join(own.dir, 'first.cjs')
    writeFileSync(
      code,
      `const { app } = require('electron')
       globalThis.shown = []
       const loaded = new WeakSet()
       // As it is shown: macOS sends the 'show' event a while later, and may send it twice.
       app.on('browser-window-created', (_e, window) => {
         for (const way of ['show', 'showInactive', 'maximize']) {
           const real = window[way].bind(window)
           window[way] = () => {
             const before = window.isVisible()
             real()
             if (!before) shown.push(window.contentView.children.some((v) => loaded.has(v.webContents)))
           }
         }
       })
       app.on('web-contents-created', (_e, contents) => contents.on('did-finish-load', () => contents.getURL().endsWith('start.html') && loaded.add(contents)))
       // The page loads, and for a while has nothing on it.
       app.on('web-contents-created', (_e, contents) => contents.on('dom-ready', () => {
         if (!contents.getURL().startsWith('http')) return
         globalThis.loadedAt ??= Date.now()
         // Of the frame: that of the contents waits until the loading has stopped.
         void contents.mainFrame.executeJavaScript(\`{
           const real = document.querySelector.bind(document), from = Date.now()
           document.querySelector = (s) => (Date.now() - from < 1500 ? null : real(s))
         }\`)
       }))`,
    )
    const run = await launch(own.dir, folder, started, code)
    const said = await run.electron.evaluate(({ BrowserWindow }) => {
      const { shown, loadedAt } = globalThis as unknown as { shown: boolean[]; loadedAt: number }
      const [window] = BrowserWindow.getAllWindows()
      return { shown, after: Date.now() - loadedAt, maximized: window!.isMaximized(), back: window!.webContents.navigationHistory.canGoBack() }
    })
    assert.deepEqual(said.shown, [true], `maximized: ${maximized}`)
    assert.ok(said.after >= 1_500, 'lifted before the page had drawn')
    assert.equal(said.maximized, maximized)
    assert.equal(said.back, false)
    await quit(run)
  }
})

// What a run has on the device of the server's place.
const onDevice = async (run: Run) => ({
  cookies: await run.electron.evaluate(async ({ session }, partition) => (await session.fromPartition(partition).cookies.get({})).map((c) => c.name), partitions.get(run)!),
  ...(await run.page.evaluate(async () => {
    const names = (await indexedDB.databases()).map((d) => d.name)
    return { text: localStorage.getItem('unsent'), names }
  })),
})
const leave = (page: Page, payload: unknown) =>
  page.evaluate((payload) => (window as unknown as { petalbookShell: { call(name: string, payload: unknown): Promise<unknown> } }).petalbookShell.call('account.signOut', payload).then((v) => v ?? 'out', (e: { code: string }) => e.code), payload)

test('signing out with no network, then quit: nobody is signed in, and the server is told when it is there again', { skip: process.platform === 'win32' }, async (t) => {
  for (const keep of [true, false]) {
    const own = trial()
    t.after(own.clean)
    const notes = onServer(own.data).endings
    const session = `petalbook_session=${server.state.session}`
    server.state.ended.length = 0
    t.after(() => (server.state.away = false))

    let run = await launch(own.dir, folder, started)
    await signIn(run.page)
    await run.page.evaluate(async () => {
      localStorage.setItem('unsent', 'text')
      await new Promise<void>((resolve) => {
        const asked = indexedDB.open('kept', 1)
        asked.onsuccess = () => (asked.result.close(), resolve())
      })
      // An answer that comes after the sign-out, with the cookie once more.
      void fetch('/api/renewal').catch(() => {})
    })
    await until(() => server.state.renewal !== undefined, 'the renewal asked for')
    const stays = { text: keep ? 'text' : null, names: [] }
    server.state.away = true
    assert.equal(await leave(run.page, {}), 'denied')
    assert.deepEqual((await onDevice(run)).cookies, ['petalbook_session'])
    assert.equal(await leave(run.page, { keep }), 'out')
    assert.deepEqual(await onDevice(run), { cookies: [], ...stays }, `keep: ${keep}`)
    server.state.renewal!.writeHead(200, { 'set-cookie': `${session}; Path=/; Max-Age=3600` }).end()
    server.state.renewal = undefined
    await run.page.waitForTimeout(1_000)
    assert.deepEqual((await onDevice(run)).cookies, [], 'the answer brought the session back')
    assert.equal(run.page.url(), `${origin}/`)
    await quit(run)
    assert.equal(existsSync(notes), true)

    // Still away: signed out also in a new run.
    run = await launch(own.dir, folder, started)
    assert.deepEqual(await onDevice(run), { cookies: [], ...stays }, `keep: ${keep}, in the next run`)
    assert.deepEqual(server.state.ended, [])
    // The same person again, before the server has heard of the first sign-out.
    server.state.away = false
    await run.page.reload()
    await signIn(run.page)
    await until(() => server.state.ended.length > 0, 'the server told')
    await until(() => !existsSync(notes), 'the note gone')
    await run.page.waitForTimeout(500)
    assert.deepEqual(server.state.ended, [session], 'told once, with that session alone')
    assert.deepEqual((await onDevice(run)).cookies, ['petalbook_session'], 'the new sign-in')
    await quit(run)
  }
})

test('the app is ended in the middle of a sign-out that keeps the texts: the next start has nothing else of the person', { skip: process.platform === 'win32' }, async (t) => {
  for (const when of ['after the answer', 'before anything was removed']) {
    const own = trial()
    t.after(own.clean)
    t.after(() => (server.state.away = false))
    const notes = onServer(own.data).endings
    let run = await launch(own.dir, folder, started)
    await signIn(run.page)
    // As the web app: open all the time, and the mark of who is signed in.
    await run.page.evaluate(async () => {
      localStorage.setItem('unsent', 'text')
      localStorage.setItem('pb.signedIn', 'person-a')
      await new Promise<void>((resolve) => {
        const asked = indexedDB.open('kept', 1)
        asked.onupgradeneeded = () => asked.result.createObjectStore('rows').put('page', 'key')
        asked.onsuccess = () => ((window as { db?: IDBDatabase }).db = asked.result, resolve())
      })
    })
    await run.electron.evaluate(async ({ session }) => {
      const ses = session.fromPartition((globalThis as unknown as { partition: string }).partition)
      ses.flushStorageData()
      await ses.cookies.flushStore()
    })
    await run.page.waitForTimeout(1_000)
    server.state.away = true
    if (when === 'after the answer') {
      assert.equal(await leave(run.page, { keep: true }), 'out')
      await run.page.evaluate(() => localStorage.setItem('pb.signedIn', ''))
      await run.page.waitForTimeout(300)
    }
    process.kill(run.pid, 'SIGKILL')
    await run.exited
    if (when !== 'after the answer') {
      const of = createHash('sha256').update(server.state.session).digest('base64url')
      writeFileSync(notes, JSON.stringify({ v: 1, ended: [{ origin, cookie: 'petalbook_session', value: server.state.session, at: Date.now() }], leaving: { keep: true, of: [of] } }))
    }
    run = await launch(own.dir, folder, started)
    assert.deepEqual(await onDevice(run), { cookies: [], text: 'text', names: [] }, when)
    await quit(run)
    server.state.away = false
  }
})

// first: a real key store, as far as the app can tell; what it locks with is
// Chromium's own fixed key, so nobody's keyring is asked.
const keyStore = (dir: string): string => {
  const code = join(dir, 'keys.cjs')
  writeFileSync(code, `const { app, safeStorage } = require('electron')
    app.whenReady().then(() => safeStorage.setUsePlainTextEncryption(true))
    safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret'`)
  return code
}

test('the app’s own sign-in: the page never has a credential, and a run ended at once is signed in at the next', { skip: process.platform !== 'linux' }, async (t) => {
  const { session } = server.state
  t.after(() => Object.assign(server.state, { apps: false, away: false, session }))
  for (const store of [true, false]) {
    server.state.apps = true
    server.state.revoked.length = 0
    const own = trial()
    t.after(own.clean)
    const first = store ? keyStore(own.dir) : undefined
    let run = await launch(own.dir, folder, started, first)
    await run.page.evaluate(() => (window as any).petalbookShell.on('account.changed', (e: unknown) => ((window as any).changed = e)))
    // Without an attempt no session is made: a browser's would belong to no device.
    server.seen.length = 0
    assert.deepEqual(await run.page.evaluate(() => fetch('/api/login', { method: 'POST' }).then(async (r) => [r.status, await r.json()])), [409, { error: 'signin_expired' }])
    assert.equal(server.last('/api/login'), undefined)
    await signIn(run.page)
    assert.equal(server.last('/api/login')!.headers['petalbook-signin'], `pbs_${server.state.count}`)
    assert.equal(server.last('/api/page')!.headers['petalbook-signin'], undefined, 'sent after the sign-in')
    assert.deepEqual(await run.page.evaluate(() => (window as any).changed), { user: 'person-a' })
    // The page's words for these go no further, and the app's own addresses are closed.
    const status = (path: string, headers = {}) => run.page.evaluate(([path, headers]) => fetch(path, { method: 'POST', headers }).then((r) => r.status), [path, headers] as const)
    await status('/api/upload', { authorization: 'Bearer x', 'petalbook-signin': 'pbs_x' })
    assert.deepEqual([server.last('/api/upload')!.headers.authorization, server.last('/api/upload')!.headers['petalbook-signin']], [undefined, undefined])
    server.seen.length = 0
    for (const path of ['/api/app/session', '/api/%61pp/session', '/oauth/token']) assert.equal(await status(path), 403, path)
    assert.deepEqual(server.seen, [])
    assert.equal(await run.page.evaluate(() => document.cookie), '')
    const kept = readFileSync(onServer(own.data).credential, 'utf8')
    assert.equal(kept.includes('pbr_'), false)
    assert.equal(kept.includes('person-a'), true)
    assert.equal(JSON.parse(kept).refresh !== null, store)

    process.kill(run.pid, 'SIGKILL')
    await run.exited
    run = await launch(own.dir, folder, started, first)
    if (!store) {
      // Signed in for that run alone; who it was is known.
      assert.deepEqual((await onDevice(run)).cookies, [])
      assert.equal(JSON.parse(readFileSync(onServer(own.data).credential, 'utf8')).user, 'person-a')
      await quit(run)
      continue
    }
    const renew = () => run.page.evaluate(() => (window as any).petalbookShell.call('account.renew') as Promise<unknown>)
    assert.deepEqual(await renew(), { result: 'ok' })
    await run.page.reload()
    await run.page.locator('#text').waitFor()

    // Out without a network; the server hears of the token later.
    const token = server.state.token
    server.state.away = true
    assert.deepEqual(await renew(), { result: 'offline' })
    assert.equal(await leave(run.page, { keep: false }), 'out')
    await quit(run)
    assert.equal(readFileSync(onServer(own.data).endings, 'utf8').includes('pbr_'), false)
    server.state.away = false
    run = await launch(own.dir, folder, started, first)
    await until(() => server.state.revoked.length > 0, 'the token ended')
    assert.deepEqual(server.state.revoked, [token])
    assert.deepEqual((await onDevice(run)).cookies, [])
    assert.deepEqual(await renew(), { result: 'ended' })
    await quit(run)
  }
})

test('somebody else signs in: nothing the first person’s pages kept is there, and every window hears who is', { skip: process.platform !== 'linux' }, async (t) => {
  const { session } = server.state
  t.after(() => Object.assign(server.state, { apps: false, away: false, session, person: 'person-a' }))
  server.state.apps = true
  const own = trial()
  t.after(own.clean)
  const first = keyStore(own.dir)
  let run = await launch(own.dir, folder, started, first)
  await run.page.evaluate(() => {
    const seen: unknown[] = ((window as any).seen = [])
    ;(window as any).petalbookShell.on('account.changed', (e: unknown) => seen.push(e))
  })
  await signIn(run.page)
  await run.page.evaluate(async () => {
    localStorage.setItem('unsent', 'text')
    await new Promise<void>((resolve) => {
      const asked = indexedDB.open('kept', 1)
      asked.onsuccess = () => ((window as { db?: IDBDatabase }).db = asked.result, resolve())
    })
  })
  // As at an invitation: the sign-in of another person while one is there.
  server.state.person = 'person-b'
  const result = await run.page.evaluate(async (password) => {
    const shell = (window as any).petalbookShell
    await shell.call('account.signIn', {})
    await fetch('/api/login', { method: 'POST', body: JSON.stringify({ password }) })
    return shell.call('signin.finish')
  }, password)
  assert.deepEqual(result, { result: 'done' })
  assert.deepEqual(await onDevice(run), { cookies: ['petalbook_session'], text: 'text', names: [] })
  process.kill(run.pid, 'SIGKILL')
  await run.exited

  // Ended just before that was done: before the first page of the next start.
  const file = onServer(own.data).credential
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), former: 'person-a' }))
  server.state.away = true
  run = await launch(own.dir, folder, started, first)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).former, null)
  assert.deepEqual((await onDevice(run)).names, [])
  await run.page.evaluate(() => {
    const seen: unknown[] = ((window as any).seen = [])
    ;(window as any).petalbookShell.on('account.changed', (e: unknown) => seen.push(e))
  })
  assert.equal(await leave(run.page, { keep: true }), 'out')
  await run.page.waitForTimeout(300)
  assert.deepEqual(await run.page.evaluate(() => (window as any).seen), [{ user: null }])
  await quit(run)
})

// A candidate and the release after it are one app with one folder, and may be for two servers.
test('a version for another server: that one gets nothing of the one before, and all of it is there when a version for the first comes back', { skip: process.platform !== 'linux' }, async (t) => {
  const own = trial()
  t.after(own.clean)
  const first = keyStore(own.dir)
  const [one, two] = [standIn(), standIn()]
  t.after(() => (one.close(), two.close()))
  two.state.person = 'person-b'
  const at = [await one.listen(), await two.listen()] as const
  for (const { state } of [one, two]) state.apps = true
  const apps = [await devApp(join(own.dir, 'one'), at[0], true), await devApp(join(own.dir, 'two'), at[1], true)] as const
  const renew = (run: Run) => run.page.evaluate(() => (window as any).petalbookShell.call('account.renew') as Promise<unknown>)
  const heard = (server: typeof one) => JSON.stringify(server.seen)

  let run = await launch(own.dir, apps[0], started, first)
  await signIn(run.page)
  await until(() => run.page.evaluate(() => fetch('/device/api/copies').then((r) => r.status === 200)), 'the engine')
  await run.page.evaluate(() => (localStorage.setItem('unsent', 'text'), history.pushState({}, '', '/s/only-there')))
  const { token, session } = one.state
  await quit(run)
  // As an update leaves it: the page each window was on.
  const saved = JSON.parse(readFileSync(join(own.data, 'app.json'), 'utf8'))
  assert.deepEqual(saved.windows.map((w: { account?: boolean }) => w.account), [true])
  saved.windows[0].path = '/s/only-there'
  writeFileSync(join(own.data, 'app.json'), JSON.stringify(saved))

  one.seen.length = 0
  run = await launch(own.dir, apps[1], started, first)
  // Not at a page of the other server's either.
  assert.equal(run.page.url(), `${at[1]}/`)
  assert.deepEqual(await renew(run), { result: 'ended' })
  assert.deepEqual(await onDevice(run), { cookies: [], text: null, names: [] })
  // Its sign-out takes all of its own.
  await signIn(run.page)
  await until(() => run.page.evaluate(() => fetch('/device/api/copies').then((r) => r.status === 200)), 'the engine')
  assert.equal(await leave(run.page, { keep: false }), 'out')
  await until(() => two.state.revoked.length > 0, 'the token ended')
  await quit(run)
  assert.equal(one.seen.length, 0, 'the server before was asked')
  for (const secret of [token, session, 'person-a']) assert.equal(heard(two).includes(secret), false)
  assert.equal(two.state.revoked.includes(token), false)
  assert.doesNotMatch(readFileSync(join(apps[1], 'engine', 'engine.log'), 'utf8'), /^forget/m)

  run = await launch(own.dir, apps[0], started, first)
  assert.deepEqual(await renew(run), { result: 'ok' })
  await run.page.reload()
  await run.page.locator('#text').waitFor()
  assert.equal((await onDevice(run)).text, 'text')
  assert.deepEqual(one.state.revoked, [])
  await quit(run)
})

test('a sign-out that a server has not heard of waits for a version for it, and another server hears nothing of it', { skip: process.platform !== 'linux' }, async (t) => {
  const own = trial()
  t.after(own.clean)
  const first = keyStore(own.dir)
  const [one, two] = [standIn(), standIn()]
  t.after(() => (one.close(), two.close()))
  two.state.person = 'person-b'
  const at = [await one.listen(), await two.listen()] as const
  for (const { state } of [one, two]) state.apps = true
  const apps = [await devApp(join(own.dir, 'one'), at[0]), await devApp(join(own.dir, 'two'), at[1])] as const
  const notes = at.map((origin) => onServer(own.data, origin).endings) as [string, string]

  let run = await launch(own.dir, apps[0], started, first)
  await signIn(run.page)
  const { token, session } = one.state
  one.state.away = true
  assert.equal(await leave(run.page, { keep: false }), 'out')
  await quit(run)
  const note = readFileSync(notes[0], 'utf8')
  one.state.away = false
  one.seen.length = 0

  // The other one has a sign-out of its own that it has not heard of, for a while.
  run = await launch(own.dir, apps[1], started, first)
  await signIn(run.page)
  const other = two.state.token
  two.state.away = true
  assert.equal(await leave(run.page, { keep: false }), 'out')
  assert.equal(readFileSync(notes[0], 'utf8'), note)
  await quit(run)
  two.state.away = false
  run = await launch(own.dir, apps[1], started, first)
  await until(() => two.state.revoked.length > 0, 'its own sign-out told')
  await until(() => !existsSync(notes[1]), 'its note gone')
  await quit(run)
  assert.deepEqual(two.state.revoked, [other])
  for (const secret of [token, session]) assert.equal(JSON.stringify([two.seen, two.state.ended]).includes(secret), false)
  assert.equal(readFileSync(notes[0], 'utf8'), note)
  assert.deepEqual([one.seen.length, one.state.revoked], [0, []])

  run = await launch(own.dir, apps[0], started, first)
  await until(() => one.state.revoked.length > 0, 'the first server told')
  await until(() => !existsSync(notes[0]), 'its note gone')
  assert.deepEqual(one.state.revoked, [token])
  await quit(run)
})

test('a key store that does not open: the person is asked, and only then signs in anew', { skip: process.platform !== 'linux' }, async (t) => {
  const { session } = server.state
  t.after(() => Object.assign(server.state, { apps: false, session }))
  server.state.apps = true
  const own = trial()
  t.after(own.clean)
  let run = await launch(own.dir, folder, started, keyStore(own.dir))
  await signIn(run.page)
  await quit(run)
  const file = onServer(own.data).credential
  const kept = readFileSync(file, 'utf8')

  // Without its first file there is no key store.
  run = await launch(own.dir, folder, started)
  await run.electron.evaluate(({ dialog }) => {
    const boxes: unknown[] = ((globalThis as any).boxes = [])
    dialog.showMessageBox = ((_window: unknown, box: { message: string; buttons: string[] }) => (boxes.push([box.message, box.buttons]), new Promise((resolve) => ((globalThis as any).answer = (response: number) => resolve({ response }))))) as never
  })
  const renew = () => run.page.evaluate(() => (window as any).petalbookShell.call('account.renew') as Promise<unknown>)
  assert.deepEqual(await renew(), { result: 'offline' })
  assert.deepEqual(await renew(), { result: 'offline' })
  assert.deepEqual(await run.electron.evaluate(() => (globalThis as any).boxes), [['PetalBook cannot open your sign-in on this computer.', ['Sign In Again', 'Not Now']]])
  await run.electron.evaluate(() => (globalThis as any).answer(0))
  assert.deepEqual(await renew(), { result: 'ended' })
  assert.equal(readFileSync(file, 'utf8'), kept)
  // The page's own session is over as well.
  server.state.session = randomBytes(12).toString('hex')
  await run.page.reload()
  await signIn(run.page)
  assert.deepEqual(await renew(), { result: 'ok' })
  await quit(run)
})

test('somebody signs in right after a sign-out: the sign-out is over', async (t) => {
  const own = trial()
  t.after(own.clean)
  const { session } = server.state
  t.after(() => (server.state.session = session))
  const notes = onServer(own.data).endings
  const run = await launch(own.dir, folder, started)
  await signIn(run.page)
  assert.equal(await leave(run.page, { keep: false }), 'out')
  assert.match(readFileSync(notes, 'utf8'), /"leaving"/)
  server.state.session = randomBytes(12).toString('hex')
  await run.page.reload()
  await signIn(run.page)
  // Before the time a page has after its sign-out.
  await until(() => !existsSync(notes), 'the note gone', 1_500)
  await quit(run)
})

test('what the carrier lets through and what not', async (t) => {
  server.seen.length = 0
  const run = await launch(app.dir, folder, started)
  const { page } = run
  await page.locator('#text').waitFor()
  const stays = async (what: string) => {
    await page.waitForTimeout(500)
    assert.equal(page.url(), `${origin}/`, what)
    assert.equal(await page.title(), 'Stand-in', what)
    assert.equal(await page.locator('#text').isVisible(), true, what)
    assert.equal(run.electron.windows().length, 1, what)
  }

  await t.test('no redirect to another site is followed', async () => {
    for (const status of [301, 302, 307, 308]) {
      assert.equal(await page.evaluate((s) => fetch(`/api/redirect/${s}`).then(() => 'answered', () => 'failed'), status), 'failed')
    }
    await page.evaluate(() => location.assign('/api/redirect/302'))
    await stays('after a redirected navigation')
    assert.deepEqual(other.seen, [])
  })

  await t.test('HTML of the API never opens as a page, a frame or a window', async () => {
    await page.evaluate(() => addEventListener('message', (e) => e.data === 'ran' && (document.title = 'ran')))
    const before = (await saved(run)).length
    await page.evaluate(() => location.assign('/api/html'))
    await until(async () => (await saved(run)).length === before + 1, 'the navigation became a download')
    await stays('navigation')
    await page.evaluate(() => void document.body.append(Object.assign(document.createElement('iframe'), { src: '/api/html' })))
    await until(async () => (await saved(run)).length === before + 2, 'the frame became a download')
    await stays('frame')
    await page.evaluate(() => void window.open('/api/html'))
    await until(async () => (await saved(run)).length === before + 3, 'the new window became a download')
    await stays('new window')
    // Past the guard of the window, the header alone holds.
    await run.electron.evaluate(({ BrowserWindow }, url) => void BrowserWindow.getAllWindows()[0]!.loadURL(url).catch(() => {}), `${origin}/api/html`)
    await until(async () => (await saved(run)).length === before + 4, 'loading it became a download')
    await stays('loaded by the app')
  })

  await t.test('files: none outside the interface, /device/api, no service worker', async () => {
    const status = (path: string) => page.evaluate((p) => fetch(p).then((r) => r.status), path)
    assert.equal(await status('/assets/app.js'), 200)
    assert.equal(await status('/assets/missing.js'), 404)
    assert.equal(await status('/%2e%2e%2f%2e%2e%2fpackage.json'), 404)
    assert.equal(await status('/..%2fdist%2fmain.cjs'), 404)
    assert.deepEqual(await page.evaluate(() => fetch('/device/api/x').then(async (r) => [r.status, await r.json()])), [503, { error: 'closed' }])
    assert.equal(await page.evaluate(() => navigator.serviceWorker.register('/assets/app.js').then(() => 'registered', () => 'refused')), 'refused')
    assert.equal(server.seen.some((s) => !s.path.startsWith('/api/')), false)
  })

  await t.test('a canceled request ends at the server too', async () => {
    const gone = async (path: string, what: string) => {
      const entry = await (async () => {
        await until(() => server.last(path) !== undefined, `${what}: asked`)
        return server.last(path)!
      })()
      await until(() => entry.gone, what)
      server.seen.splice(server.seen.indexOf(entry), 1)
    }
    await page.evaluate(() => {
      const controller = new AbortController()
      fetch('/api/hang', { signal: controller.signal }).catch(() => {})
      setTimeout(() => controller.abort(), 300)
    })
    await gone('/api/hang', 'a canceled request')
    await page.evaluate(() => {
      const controller = new AbortController()
      fetch('/api/hang', { method: 'POST', body: new Uint8Array(3 << 20), signal: controller.signal }).catch(() => {})
      setTimeout(() => controller.abort(), 1500)
    })
    await gone('/api/hang', 'a canceled upload')
    await page.evaluate(() => void fetch('/api/hang').catch(() => {}))
    await until(() => server.last('/api/hang') !== undefined, 'asked')
    await page.reload()
    await gone('/api/hang', 'a request of a page left')
    await page.locator('#text').waitFor()
  })

  await t.test('the event stream arrives piece by piece and ends when closed', async () => {
    await page.evaluate(() => {
      const got: string[] = []
      const source = new EventSource('/api/events')
      source.onmessage = (e) => got.push(e.data)
      Object.assign(window, { got, source })
    })
    const got = () => page.evaluate(() => (window as unknown as { got: string[] }).got)
    await until(async () => (await got()).length === 1, 'the first piece, with the answer still open')
    server.state.events!.write('data: second\n\n')
    await until(async () => (await got()).join() === 'first,second', 'the second piece')
    await page.evaluate(() => (window as unknown as { source: EventSource }).source.close())
    await until(() => server.last('/api/events')!.gone, 'closed at the server')
  })

  await t.test('a range, and a large upload', async () => {
    assert.deepEqual(
      await page.evaluate(() => fetch('/api/range', { headers: { range: 'bytes=2-5' } }).then(async (r) => [r.status, r.headers.get('content-range'), await r.text()])),
      [206, 'bytes 2-5/10', '2345'],
    )
    for (const size of [1000, 20 << 20]) {
      const [sent, answer] = await page.evaluate(async (size) => {
        const bytes = new Uint8Array(size)
        for (let i = 0; i < size; i += 511) bytes[i] = i % 251
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
        const answer = await (await fetch('/api/upload', { method: 'POST', body: new Blob([bytes]) })).json()
        return [[...hash].map((b) => b.toString(16).padStart(2, '0')).join(''), answer as { size: number; sha: string }] as const
      }, size)
      assert.deepEqual(answer, { size, sha: sent })
      assert.equal(server.last('/api/upload')!.headers.origin, origin)
    }
  })

  await t.test('a file over the server’s limit: its refusal arrives, each time', async () => {
    const post = (size: number) =>
      page.evaluate(async (size) => {
        const response = await fetch('/api/limited', { method: 'POST', body: new Blob([new Uint8Array(size)]) }).catch(() => undefined)
        return response ? [response.status, (await response.json()).size] : ['failed']
      }, size)
    for (const size of [12 << 20, 25 << 20]) {
      const answers: unknown[] = []
      for (let i = 0; i < 8; i++) answers.push(await post(size))
      assert.deepEqual(answers, answers.map(() => [413, size]))
    }
    // Too large to be held whole: sent on as it is read, without its size. Windows
    // may drop the refusal with the connection (README, known limits); then the
    // upload has failed, and is never taken for done.
    const told: unknown[] = process.platform === 'win32' ? [413, 'failed'] : [413]
    const answers: unknown[] = []
    for (let i = 0; i < 4; i++) answers.push((await post(80 << 20))[0])
    t.diagnostic(`over 32 MiB: ${answers.join(', ')}`)
    assert.deepEqual(answers.filter((answer) => !told.includes(answer)), [])
  })

  await t.test('pictures draw: the server’s, and another address’s without cookies', async () => {
    const width = (src: string) =>
      page.evaluate((src) => new Promise<number>((resolve) => {
        const image = document.body.appendChild(new Image())
        image.onload = () => resolve(image.naturalWidth)
        image.onerror = () => resolve(0)
        image.src = src
      }), src)
    assert.equal(await width('/api/pic.png'), 1)
    assert.equal(await width(`${server.state.other}/pic.png`), 1)
    assert.equal(other.last('/pic.png')!.headers.cookie, undefined)
  })

  await t.test('the bridge is for the window’s own page, and names its place', async () => {
    const places = await page.evaluate(() => (window as any).petalbookShell.call('places.list') as Promise<{ kind: string }[]>)
    assert.deepEqual(places.map((p) => p.kind), ['local', 'account'])
    assert.equal(await page.evaluate(() => (window as any).petalbookShell.place), 'account')
    const inFrame = await page.evaluate(async () => {
      const frame = document.body.appendChild(document.createElement('iframe'))
      frame.src = '/assets/app.js'
      await new Promise((resolve) => (frame.onload = resolve))
      return typeof (frame.contentWindow as any).petalbookShell
    })
    assert.equal(inFrame, 'undefined')
  })

  await t.test('this computer’s pages from the File menu, and both places at quit', async () => {
    assert.deepEqual(await enginePids(run.electron), [])
    await menu(run, ['Pages on This Computer', '本机页面'])
    // Not the next window event, which may be the start screen's.
    const find = () => run.electron.windows().find((w) => /^http:\/\/127\.0\.0\.1:\d+\/s\//.test(w.url()))
    await until(async () => find() !== undefined && (await isStarted(run.electron)), 'this computer’s page', 60_000)
    const local = find()!
    await local.waitForSelector('h1')
    assert.equal((await enginePids(run.electron)).length, 1)
    assert.equal(await local.evaluate(() => (window as any).petalbookShell.place), 'local')
    await menu(run, ['Your Account', '你的账号'])
    await page.waitForTimeout(300)
    assert.equal(run.electron.windows().length, 2)
    await quit(run)
  })
})

test('both windows closed with a download under way: the question is on the server’s start page, and the engine can still start', async (t) => {
  const own = trial()
  t.after(own.clean)
  const run = await launch(own.dir, folder, started)
  // Each step has its limit, and says how things stand when it is late.
  type State = { boxes: { message: string; url: string }[]; response: number; items: { path: string; state: string; received: number }[] }
  const stands = async () => {
    const seen = await situation(run)
    if (!seen.startsWith('the main process answers')) return seen
    return `${seen}\n${await run.electron.evaluate(() => JSON.stringify((globalThis as unknown as { state?: State }).state))}`
  }
  const step = <T>(name: string, work: Promise<T>) => within(name, work, stands)
  const is = async (name: string, what: () => Promise<boolean>) => {
    const ended = { yet: false }
    const loop = async () => {
      while (!ended.yet && !(await what())) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    await step(name, loop()).finally(() => (ended.yet = true))
  }
  await step('the sign-in', signIn(run.page))
  await step(
    'the stand-ins',
    run.electron.evaluate(({ app, BrowserWindow, dialog, session }) => {
      const state: State = { boxes: [], response: 0, items: [] }
      Object.assign(globalThis, { state })
      // The first progress in the Dock asks the system for the app's icon and waits
      // for it: some 50 ms on a Mac in use, over a minute on GitHub's Intel ones.
      const still = (window: Electron.BrowserWindow) => (window.setProgressBar = () => {})
      BrowserWindow.getAllWindows().forEach(still)
      app.on('browser-window-created', (_event, window) => still(window))
      dialog.showMessageBox = (async (window: Electron.BrowserWindow, options: Electron.MessageBoxOptions) => {
        state.boxes.push({ message: options.message, url: window.webContents.getURL() })
        // Keep Downloading, until the test quits.
        return { response: state.response, checkboxChecked: false }
      }) as typeof dialog.showMessageBox
      session.fromPartition((globalThis as unknown as { partition: string }).partition).on('will-download', (_event, item) => {
        const entry = { path: new URL(item.getURL()).pathname, state: item.getState() as string, received: 0 }
        state.items.push(entry)
        const look = () => Object.assign(entry, { state: item.getState(), received: item.getReceivedBytes() })
        item.on('updated', look)
        item.on('done', look)
      })
    }),
  )
  const opened = run.electron.waitForEvent('window')
  await step('window.open() in the page', run.page.evaluate(() => void window.open('/', '_blank')))
  await step('the second page', opened.then((page) => page.waitForSelector('h1')))
  await step('the start of the download', run.electron.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]!.webContents.downloadURL(url), `${origin}/api/slow`))
  const state = () => run.electron.evaluate(() => (globalThis as unknown as { state: State }).state)
  // Under way for certain: its first part is here, and the rest never comes.
  await is('the first part of the download', async () => (await state()).items.some((i) => i.path === '/api/slow' && i.state === 'progressing' && i.received > 0))
  await step('the closing of both', run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.close())))
  await is('the question', async () => (await state()).boxes.length > 0)
  const urls = () => run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()))
  await is('one window, at the server’s start page', async () => (await urls()).join() === `${origin}/`)
  assert.equal((await state()).boxes.length, 1)
  await step('this computer’s pages from the menu', menu(run, ['Pages on This Computer', '本机页面']))
  await is('this computer’s page', async () => (await urls()).some((url) => /^http:\/\/127\.0\.0\.1:\d+\/s\//.test(url)))
  assert.equal((await step('the engine’s process', enginePids(run.electron))).length, 1)
  await step('the other answer', run.electron.evaluate(() => void ((globalThis as unknown as { state: State }).state.response = 1)))
  await quit(run)
})

test('an engine that does not start leaves the account alone', { skip: process.platform === 'win32' }, async (t) => {
  const own = trial()
  t.after(own.clean)
  mkdirSync(own.data)
  // Another engine holds the data folder.
  const target = `${process.platform === 'darwin' ? 'mac' : 'linux'}-${process.arch}`
  const holder = spawn(join(appRoot, 'vendor-bin', target, 'engine', 'petalbook-engine'), ['serve', '--data', own.data, '--listen', '127.0.0.1:0', '--app-launch'], { stdio: 'pipe' })
  t.after(() => holder.kill('SIGKILL'))
  holder.stdin.write(`${randomBytes(32).toString('base64url')}\n`)
  await new Promise((resolve) => holder.stdout.once('data', resolve))

  const run = await launch(own.dir, folder, started)
  // The windows as they stand: the account's, and this computer's on its start
  // screen if any.
  const state = () =>
    run.electron.evaluate(({ BrowserWindow }) => {
      const covered = (w: Electron.BrowserWindow) => w.contentView.children.some((c) => (c as Electron.WebContentsView).webContents?.getURL().endsWith('start.html'))
      const all = BrowserWindow.getAllWindows()
      const local = all.find(covered)
      const account = all.find((w) => !covered(w) && !/\/s\//.test(w.webContents.getURL()))
      return { view: local !== undefined, modal: local?.isModal() ?? false, account: account?.isEnabled() ?? null }
    })
  const alone = { view: true, modal: false, account: true }
  const view = () => startScreen(run.electron)
  const title = async () => (await view()?.locator('#title').innerText().catch(() => '')) ?? ''
  const openLocal = () => menu(run, ['Pages on This Computer', '本机页面'])

  await openLocal()
  await until(() => view() !== undefined, 'the start screen')
  assert.deepEqual(await state(), alone)
  await until(async () => /cannot start|无法启动/.test(await title()), 'the failure', 60_000)
  assert.deepEqual(await state(), alone)
  assert.match(await view()!.locator('#quit').innerText(), /^(Close|关闭)$/)
  await view()!.locator('#quit').click().catch(() => {})
  await until(async () => !(await state()).view, 'the view closed')
  // The app goes on, and so does the account.
  assert.equal((await state()).account, true)
  assert.equal(await run.page.title(), 'Stand-in')

  // Asked for again; closed by its frame this time.
  await openLocal()
  await until(async () => /cannot start|无法启动/.test(await title()), 'the failure again', 60_000)
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.contentView.children.length > 0)!.close())
  await until(async () => !(await state()).view, 'the view closed by its frame')
  assert.equal((await state()).account, true)

  // The folder is free again: Restart in the view opens the pages.
  await openLocal()
  await until(async () => /cannot start|无法启动/.test(await title()), 'the failure once more', 60_000)
  holder.stdin.end()
  await new Promise((resolve) => holder.once('exit', resolve))
  await view()!.locator('#restart').click().catch(() => {})
  const isLocal = (url: string) => /\/s\//.test(url)
  await until(() => run.electron.windows().some((w) => isLocal(w.url())), 'this computer’s page', 60_000)
  await until(async () => !(await state()).view, 'the view gone')

  // An engine that stops is told of on this computer's window only.
  await menu(run, ['Your Account', '你的账号'])
  process.kill((await enginePids(run.electron))[0]!, 'SIGKILL')
  const stoppedOn = () =>
    run.electron.evaluate(({ BrowserWindow }) => {
      const card = (w: Electron.BrowserWindow) => w.contentView.children.some((v) => (v as Electron.WebContentsView).webContents.getURL().endsWith('crash.html'))
      return BrowserWindow.getAllWindows().find(card)?.webContents.getURL() ?? null
    })
  await until(async () => (await stoppedOn()) !== null, 'the stopped view')
  assert.ok(isLocal((await stoppedOn())!))
  assert.equal((await state()).account, true)
  await quit(run)
})

test('a window of each place, quit and start again: one of each, not more', async (t) => {
  const own = trial()
  t.after(own.clean)
  const locals = (run: Run) =>
    run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => /\/s\//.test(w.webContents.getURL())).length)
  const openLocal = (run: Run) => menu(run, ['Pages on This Computer', '本机页面'])
  for (let turn = 0; turn < 2; turn++) {
    const run = await launch(own.dir, folder, started)
    await openLocal(run)
    await until(async () => (await locals(run)) > 0 && (await isStarted(run.electron)), 'this computer’s page', 60_000)
    // Long enough for a second one to show, and for both to be saved.
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    assert.equal(await locals(run), 1, `run ${turn + 1}`)
    await quit(run)
  }
})

// Every window that is on the screen: its page's address, its place and size. (One on its
// way out may still be listed, with its contents gone.)
const inSight = (run: Run) =>
  run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed() && w.isVisible()).map((w) => ({ url: w.webContents.getURL(), bounds: w.getBounds() })))
const openPlace = (page: Page, payload: object) =>
  page.evaluate((payload) => (window as any).petalbookShell.call('places.open', payload).then(() => 'ok', (e: { code: string }) => e.code) as Promise<string>, payload)
const listPlaces = (page: Page) => page.evaluate(() => (window as any).petalbookShell.call('places.list') as Promise<{ id: string; used: boolean }[]>)
const isLocal = (url: string) => /^http:\/\/127\.0\.0\.1:\d+\/s\//.test(url)
const localPage = async (run: Run): Promise<Page> => {
  await until(() => run.electron.windows().some((w) => isLocal(w.url())), 'this computer’s page', 60_000)
  return run.electron.windows().find((w) => isLocal(w.url()))!
}
// (Its window may be there a moment before Playwright knows it by its address.)
const pageAt = async (run: Run, url: string): Promise<Page> => {
  const find = () => run.electron.windows().find((w) => w.url() === url)
  await until(() => find() !== undefined, `the page at ${url}`)
  return find()!
}
const isAlone = async (run: Run, what: (url: string) => boolean) => {
  const all = await inSight(run)
  return all.length === 1 && what(all[0]!.url)
}

test('without an account: the local pages take the window of the sign-in page, are there at the next start, and lead back', async (t) => {
  const own = trial()
  t.after(own.clean)
  mkdirSync(own.data)
  const bounds = fitting({ x: 120, y: 60, width: 1000, height: 700 })
  writeFileSync(join(own.data, 'app.json'), JSON.stringify({ v: 1, port: 41_998, windows: [{ ...bounds, maximized: false, account: true }] }))
  let run = await launch(own.dir, folder, started)
  await run.page.goto(`${origin}/login`)
  assert.deepEqual((await listPlaces(run.page)).map((p) => [p.id, p.used]), [['local', false], ['account', false]])
  // What was on the screen, whenever a window came or went.
  await run.electron.evaluate(({ app, BrowserWindow }) => {
    const seen: { count: number; empty: boolean }[] = []
    Object.assign(globalThis, { seen })
    const look = async (window: Electron.BrowserWindow) => {
      const count = BrowserWindow.getAllWindows().length
      seen.push({ count, empty: !(await window.webContents.executeJavaScript("document.querySelector('#root > *') !== null")) })
    }
    // As it is shown, and not at its 'show' event: macOS sends that a while later.
    app.on('browser-window-created', (_event, window) => {
      const show = window.show.bind(window)
      window.show = () => {
        show()
        void look(window)
      }
    })
  })
  assert.equal(await openPlace(run.page, { id: 'account' }), 'ok')
  assert.equal(await isAlone(run, (url) => url === `${origin}/login`), true)
  void openPlace(run.page, { id: 'local' }).catch(() => {})
  await localPage(run)
  await until(() => isAlone(run, isLocal), 'one window, of this computer')
  assert.deepEqual((await inSight(run))[0]!.bounds, bounds)
  const seen = () => run.electron.evaluate(() => (globalThis as unknown as { seen: { count: number; empty: boolean }[] }).seen)
  // (What was on it is asked of the page itself, which may answer after the other window has gone.)
  await until(async () => (await seen()).length > 0, 'what was on the screen')
  assert.deepEqual(await seen(), [{ count: 2, empty: false }])
  await quit(run)

  // No sign-in page, and no window of the server at all.
  run = await launch(own.dir, folder, started)
  let page = await localPage(run)
  await until(() => isStarted(run.electron), 'the start screen gone')
  assert.equal(await isAlone(run, isLocal), true)
  assert.deepEqual((await inSight(run))[0]!.bounds, bounds)
  assert.deepEqual((await listPlaces(page)).map((p) => [p.id, p.used]), [['local', true], ['account', false]])
  void openPlace(page, { id: 'account', path: '/login' }).catch(() => {})
  await until(() => isAlone(run, (url) => url === `${origin}/login`), 'the sign-in page alone')
  assert.deepEqual((await inSight(run))[0]!.bounds, bounds)
  // And there once more, now that the engine runs already.
  page = await pageAt(run, `${origin}/login`)
  void openPlace(page, { id: 'local' }).catch(() => {})
  await until(() => isAlone(run, isLocal), 'this computer again')
  await quit(run)
})

test('the local pages take the window of the account’s pages, and lead back in it', async (t) => {
  const own = trial()
  t.after(own.clean)
  mkdirSync(own.data)
  const bounds = fitting({ x: 120, y: 60, width: 1000, height: 700 })
  writeFileSync(join(own.data, 'app.json'), JSON.stringify({ v: 1, port: 41_998, windows: [{ ...bounds, maximized: false, account: true }] }))
  let run = await launch(own.dir, folder, started)
  await signIn(run.page)
  assert.deepEqual((await listPlaces(run.page)).map((p) => [p.id, p.used]), [['local', false], ['account', true]])
  void openPlace(run.page, { id: 'local' }).catch(() => {})
  let page = await localPage(run)
  await until(() => isAlone(run, isLocal), 'one window, of this computer')
  assert.deepEqual((await inSight(run))[0]!.bounds, bounds)
  void openPlace(page, { id: 'account' }).catch(() => {})
  await until(() => isAlone(run, (url) => url === `${origin}/`), 'the account’s pages in it again')
  assert.deepEqual((await inSight(run))[0]!.bounds, bounds)
  await quit(run)

  // Who was signed in and left the account for this computer starts there.
  run = await launch(own.dir, folder, started)
  await run.page.locator('#text').waitFor()
  assert.equal(await isAlone(run, (url) => url === `${origin}/`), true)
  await quit(run)
})

test('the local pages take the window of the account’s pages while those are busy: the page still keeps its text first', async (t) => {
  const own = trial()
  t.after(own.clean)
  const run = await launch(own.dir, folder, started)
  await signIn(run.page)
  // As the web app: a copy is written when the page is asked. It is busy before the app
  // knows that the other place is there, for longer than Chromium waits for one that closes.
  await run.page.evaluate(() => {
    addEventListener('beforeunload', () => localStorage.setItem('kept', (window as any).lastWords ?? 'asked before it was busy'))
  })
  await run.electron.evaluate(({ app, BrowserWindow }) => {
    const [from] = BrowserWindow.getAllWindows()
    app.once('browser-window-created', (_event, window) => {
      const load = window.loadURL.bind(window)
      window.loadURL = async (...given) => {
        await load(...given)
        const contents = from!.webContents
        const begun = new Promise<void>((resolve) => contents.on('console-message', ({ message }) => message === 'busy' && resolve()))
        void contents.executeJavaScript("console.log('busy'); for (const end = Date.now() + 5000; Date.now() < end; ); window.lastWords = 'the last words'").catch(() => {})
        await begun
      }
    })
  })
  void openPlace(run.page, { id: 'local' }).catch(() => {})
  const page = await localPage(run)
  await until(() => isAlone(run, isLocal), 'one window, of this computer')
  void openPlace(page, { id: 'account' }).catch(() => {})
  await until(() => isAlone(run, (url) => url === `${origin}/`), 'the account’s pages in it again')
  assert.equal(await (await pageAt(run, `${origin}/`)).evaluate(() => localStorage.getItem('kept')), 'the last words')
  await quit(run)
})

test('a window of the account with unsent text stays, and the local pages have their own', async (t) => {
  const own = trial()
  t.after(own.clean)
  const run = await launch(own.dir, folder, started)
  await signIn(run.page)
  // As a page does that the engine has not all of yet.
  await run.page.evaluate(() => {
    Object.assign(window, { holds: true })
    addEventListener('beforeunload', (event) => (window as any).holds && event.preventDefault())
    document.body.click()
  })
  await run.page.waitForTimeout(300)
  assert.equal(await openPlace(run.page, { id: 'local' }), 'ok')
  const local = await localPage(run)
  await until(() => isStarted(run.electron), 'the start screen gone')
  assert.equal((await inSight(run)).length, 2)
  assert.equal(await run.page.locator('#text').isVisible(), true)
  // A window of the other place is open: it comes forward, and this one stays.
  await run.page.evaluate(() => Object.assign(window, { holds: false }))
  await run.page.evaluate(() => void document.body.click())
  await run.page.waitForTimeout(2_500)
  assert.equal(await openPlace(local, { id: 'account' }), 'ok')
  assert.equal(await openPlace(run.page, { id: 'local' }), 'ok')
  await run.page.waitForTimeout(300)
  assert.equal((await inSight(run)).length, 2)
  await quit(run)
})

test('Settings is off on the sign-in page, and works in the pages', async (t) => {
  const own = trial()
  t.after(own.clean)
  const run = await launch(own.dir, folder, started)
  const isOn = () => run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('settings')!.enabled)
  await run.page.locator('#user').waitFor()
  assert.equal(await isOn(), false)
  await signIn(run.page)
  await until(isOn, 'the item on')
  await run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('settings')!.click())
  await until(async () => (await run.page.title()) === 'preferences', 'the command')
  await run.page.reload()
  await run.page.locator('#text').waitFor()
  await until(isOn, 'the item on again')
  // A start of the app, whose screen lies over the page as the page begins to listen.
  await quit(run)
  const next = await launch(own.dir, folder, started)
  await until(() => next.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('settings')!.enabled), 'the item on after a start')
  await next.page.evaluate(() => fetch('/api/logout', { method: 'POST' }))
  await next.page.goto(`${origin}/login`)
  await next.page.locator('#user').waitFor()
  await until(async () => !(await next.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('settings')!.enabled)), 'the item off')
  await quit(next)
})

// As on macOS: the app stays in the Dock.
test('with every window closed the app goes on, and its icon opens the place used last', async (t) => {
  const own = trial()
  t.after(own.clean)
  let run = await launch(own.dir, folder, started, undefined, ['--without-window=stay'])
  const count = async () => (await inSight(run)).length
  const closeAll = () => run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.close()))
  const click = () => run.electron.evaluate(({ app }) => void app.emit('activate', {}, false))
  const accountPage = async () => {
    await until(async () => run.electron.windows().some((w) => w.url() === `${origin}/`) && (await isStarted(run.electron)), 'the account')
    const page = run.electron.windows().find((w) => w.url() === `${origin}/`)!
    await page.locator('#text').waitFor()
    return page
  }
  const settingsOn = () => run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('settings')!.enabled)
  await signIn(run.page)
  const { bounds } = (await inSight(run))[0]!
  // What was just typed goes with the window, as at the end of the app.
  await run.page.locator('#text').fill('written before the last window went')
  await closeAll()
  await until(async () => (await count()) === 0, 'no window')
  await until(settingsOn, 'the settings of a window to come')
  await click()
  const page = await accountPage()
  assert.equal(await page.locator('#text').inputValue(), 'written before the last window went')
  assert.deepEqual((await inSight(run)).map((w) => w.bounds), [bounds])

  // The place used last is this computer's, whose engine still runs.
  // The window goes over to it, and its answer may not arrive.
  void openPlace(page, { id: 'local' }).catch(() => {})
  await localPage(run)
  await until(() => isStarted(run.electron), 'the start screen gone')
  await until(() => isAlone(run, isLocal), 'one window, of this computer')
  await closeAll()
  await until(async () => (await count()) === 0, 'no window')
  await click()
  await click()
  await localPage(run)
  await until(() => isAlone(run, isLocal), 'this computer’s pages, once')

  // Quit with none open: at the next start there is one, of the same place.
  await closeAll()
  await until(async () => (await count()) === 0, 'no window')
  await quit(run)
  run = await launch(own.dir, folder, started, undefined, ['--without-window=stay'])
  await until(() => isAlone(run, isLocal), 'this computer’s pages at the next start')

  // Signed out by the server while no window is open: the icon leads to the sign-in.
  await menu(run, ['Your Account', '你的账号'])
  const again = await accountPage()
  await again.evaluate(() => fetch('/api/logout', { method: 'POST' }))
  await closeAll()
  await until(async () => (await count()) === 0, 'no window')
  await click()
  await until(async () => run.electron.windows().some((w) => w.url() === `${origin}/`) && (await isStarted(run.electron)), 'the account')
  await run.electron.windows().find((w) => w.url() === `${origin}/`)!.locator('#user').waitFor()
  await quit(run)
})

test('a sign-in page that holds text stays, and so does one whose place cannot be opened', { skip: process.platform === 'win32' }, async (t) => {
  const own = trial()
  t.after(own.clean)
  // An engine that cannot run until it is mended.
  const target = `${process.platform === 'darwin' ? 'mac' : 'linux'}-${process.arch}`
  const app = await devApp(own.dir, origin)
  const real = join(appRoot, 'vendor-bin', target)
  const mended = join(own.dir, 'mended')
  rmSync(join(app, 'vendor-bin', target))
  mkdirSync(join(app, 'vendor-bin', target, 'engine'), { recursive: true })
  if (existsSync(join(real, 'git'))) symlinkSync(join(real, 'git'), join(app, 'vendor-bin', target, 'git'))
  writeFileSync(join(app, 'vendor-bin', target, 'engine', 'petalbook-engine'), `#!/bin/sh\n[ -e "${mended}" ] || exit 1\nexec "${join(real, 'engine', 'petalbook-engine')}" "$@"\n`, { mode: 0o755 })
  const run = await launch(own.dir, app, started)
  await run.page.goto(`${origin}/login`)
  assert.equal(await openPlace(run.page, { id: 'local' }), 'failed')
  assert.equal(await isAlone(run, (url) => url === `${origin}/login`), true)
  writeFileSync(mended, '')

  await run.page.evaluate(() => {
    Object.assign(window, { holds: true })
    addEventListener('beforeunload', (event) => (window as any).holds && event.preventDefault())
    document.body.click()
  })
  await run.page.waitForTimeout(300)
  assert.equal(await openPlace(run.page, { id: 'local' }), 'ok')
  await localPage(run)
  await until(() => isStarted(run.electron), 'the start screen gone')
  assert.equal((await inSight(run)).length, 2)
  await run.page.evaluate(() => Object.assign(window, { holds: false }))
  await quit(run)
})

test('unsent text of the server’s window is put on disk, also as the session ends', async (t) => {
  const own = trial()
  t.after(own.clean)
  const run = await launch(own.dir, folder, started)
  await signIn(run.page)
  // The new cookie is written by itself a second later.
  await run.page.waitForTimeout(2_000)
  await run.electron.evaluate(({ session }) => {
    const place = session.fromPartition((globalThis as unknown as { partition: string }).partition)
    const flush = place.flushStorageData.bind(place)
    place.flushStorageData = () => {
      ;(globalThis as { flushes?: number }).flushes = ((globalThis as { flushes?: number }).flushes ?? 0) + 1
      flush()
    }
  })
  const flushes = () => run.electron.evaluate(() => (globalThis as { flushes?: number }).flushes ?? 0)
  // As the web app: it asks to stay while something is unsent.
  await run.page.evaluate(() => addEventListener('beforeunload', (event) => event.preventDefault()))
  await run.page.locator('#text').pressSequentially('Not sent yet.')
  await until(async () => (await flushes()) > 0, 'written while unsent')
  // Windows ends the app when this returns.
  const held = await run.electron.evaluate(({ BrowserWindow }) => {
    const count = () => (globalThis as { flushes?: number }).flushes ?? 0
    const before = count()
    BrowserWindow.getAllWindows()[0]!.emit('session-end', { reasons: ['critical'] })
    return count() - before
  })
  assert.ok(held >= 10, `written ${held} times while the end was held up`)
  await run.exited
})

// As a client of the debugger can leave it (main.ts).
test('the server’s window loads with no `performance` in the main process', async (t) => {
  const own = trial()
  t.after(own.clean)
  const first = join(own.dir, 'first.cjs')
  writeFileSync(first, `Object.defineProperty(globalThis, 'performance', { configurable: true, enumerable: true, writable: true, value: undefined })`)
  const run = await launch(own.dir, folder, started, first)
  assert.equal(await run.page.title(), 'Stand-in')
  await signIn(run.page)
  await quit(run)
})

test('a certificate the system does not trust is not passed over', async (t) => {
  const dir = trial()
  t.after(dir.clean)
  const key = join(dir.dir, 'key.pem')
  const cert = join(dir.dir, 'cert.pem')
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' })
  } catch {
    return t.skip('no openssl to make a certificate with')
  }
  const secure = standIn({ key: readFileSync(key), cert: readFileSync(cert) })
  t.after(() => secure.close())
  const run = await launch(dir.dir, await devApp(dir.dir, await secure.listen()), started)
  assert.equal(await run.page.evaluate(() => fetch('/api/session').then(() => 'answered', () => 'failed')), 'failed')
  assert.deepEqual(secure.seen, [])
  await quit(run)

  // Nor because whoever starts the app asks for it, in one that people have.
  const asked = trial()
  t.after(asked.clean)
  const packaged = await launch(asked.dir, await devApp(asked.dir, origins.get(join(dir.dir, 'app'))!, false, 'release'), started, undefined, ['--ignore-certificate-errors'])
  assert.equal(await packaged.page.evaluate(() => fetch('/api/session').then(() => 'answered', () => 'failed')), 'failed')
  assert.deepEqual(secure.seen, [])
  await quit(packaged)
})

test('no switch leads the app of a release to another server', async (t) => {
  const own = trial()
  const elsewhere = standIn()
  t.after(() => (elsewhere.close(), own.clean()))
  const { port } = new URL(await elsewhere.listen())
  const run = await launch(own.dir, await devApp(own.dir, `http://petalbook.test:${port}`, false, 'release'), started, undefined, ['--host-resolver-rules=MAP petalbook.test 127.0.0.1'])
  assert.equal(await run.page.evaluate(() => fetch('/api/session').then(() => 'answered', () => 'failed')), 'failed')
  assert.deepEqual(elsewhere.seen, [])
  await quit(run)
})

test('the kept spaces: their engine answers the page alone, comes back by itself, and ends with the app', { skip: process.platform === 'win32' }, async (t) => {
  const own = trial()
  const server = standIn()
  t.after(() => {
    server.close()
    own.clean()
  })
  const at = await server.listen()
  server.state.apps = true
  const kept = await devApp(own.dir, at, true)
  const log = () => (existsSync(join(kept, 'engine', 'engine.log')) ? readFileSync(join(kept, 'engine', 'engine.log'), 'utf8').trim().split('\n') : [])
  const run = await launch(own.dir, kept, started)
  const { page } = run
  const ask = (path: string, init: { method?: string; body?: string } = {}) =>
    page.evaluate(([path, init]) => fetch(path, { ...init, headers: { 'PetalBook-Request': 'r1' } }).then(async (r) => [r.status, r.headers.get('petalbook-api'), await r.json()]), [path, init] as const)
  // Nobody is signed in: no process, and no answer.
  assert.deepEqual(await ask('/device/api/copies'), [503, null, { error: 'closed' }])
  assert.deepEqual(log(), [])
  await page.evaluate(() => {
    const seen: unknown[] = ((globalThis as { seen?: unknown[] }).seen = [])
    ;(globalThis as unknown as { petalbookShell: { on(name: string, fn: (v: unknown) => void): void } }).petalbookShell.on('copies.changed', (v) => seen.push(v))
  })
  await signIn(page)
  await until(async () => (await ask('/device/api/copies'))[0] === 200, 'the engine')
  assert.equal(await page.evaluate(() => JSON.stringify((globalThis as { seen?: unknown[] }).seen)), '[{"space":"s1","state":"ok"}]')
  assert.match(log()[0]!, /^start account --dir .*data\/account --listen 127\.0\.0\.1:0 --app-launch /)

  // A write as it is, without the cookies; and nothing of it is a page, a frame or another site's.
  await ask('/device/api/spaces/s1/pages?x=%2F', { method: 'POST', body: '{"a":"字"}' })
  assert.equal(log().at(-1), 'POST /device/api/spaces/s1/pages?x=%2F petalbook-request {"a":"字"}')
  const before = log().length
  await page.evaluate(() => {
    const frame = document.createElement('iframe')
    frame.src = '/device/api/framed'
    document.body.append(frame)
    location.href = '/device/api/opened'
  })
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(page.url(), `${at}/`)
  assert.equal(log().slice(before).some((line) => line.includes('/device/')), false)
  // A request that the page gives up is given up there too.
  await page.evaluate(async () => {
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 200)
    await fetch('/device/api/slow', { signal: stop.signal }).catch(() => {})
  })
  await until(() => log().includes('gave up /device/api/slow'), 'the end of the request')

  // It is killed: back by itself. It cannot start any more: said once it has given up, until the person starts it.
  const kill = async () => {
    const pids = await run.electron.evaluate(() => (process as unknown as { _getActiveHandles(): { spawnargs?: string[]; pid?: number }[] })._getActiveHandles().filter((h) => h.spawnargs?.includes('account')).map((h) => h.pid!))
    assert.equal(pids.length, 1)
    process.kill(pids[0]!, 'SIGKILL')
  }
  await kill()
  await until(async () => (await ask('/device/api/copies'))[0] === 200, 'the engine again')
  writeFileSync(join(kept, 'engine', 'broken'), '')
  await kill()
  await until(async () => ((await ask('/device/api/copies'))[2] as { error?: string }).error === 'stopped', 'that it stays stopped', 40_000)
  const restart = () => page.evaluate(() => (globalThis as unknown as { petalbookShell: { call(name: string): Promise<unknown> } }).petalbookShell.call('engine.restart').then(() => 'ok', (e: { code: string }) => e.code))
  assert.equal(await restart(), 'failed')
  rmSync(join(kept, 'engine', 'broken'))
  assert.equal(await restart(), 'ok')
  assert.equal((await ask('/device/api/copies'))[0], 200)

  // Stopped at once, also before the engine is asked: the person is still signed in.
  writeFileSync(join(kept, 'engine', 'waits'), '')
  const stopped = page.evaluate(() => {
    const { petalbookShell: shell } = globalThis as unknown as { petalbookShell: { call(name: string, payload?: unknown): Promise<unknown> } }
    const leaving = shell.call('account.signOut', { keep: false, changes: 'discard' }).then(() => 'signed out', (e: { code: string }) => e.code)
    void shell.call('account.signOut.cancel')
    return Promise.race([leaving, new Promise((resolve) => setTimeout(() => resolve('nothing'), 10_000))])
  })
  assert.equal(await stopped, 'canceled')
  assert.equal((await ask('/device/api/copies'))[0], 200)
  rmSync(join(kept, 'engine', 'waits'))

  // Not what the person was shown: the page hears of it, and nothing of theirs is gone.
  writeFileSync(join(kept, 'engine', 'other'), '')
  const cookies = () => run.electron.evaluate(({ session }, partition) => session.fromPartition(partition).cookies.get({}).then((all) => all.map(({ name, value }) => `${name}=${value}`).sort()), partitions.get(run)!)
  const file = () => readFileSync(onServer(own.data, at).credential, 'utf8')
  const untouched = [await cookies(), file()]
  const said = (more: object) => page.evaluate((more) => {
    const { petalbookShell: shell } = globalThis as unknown as { petalbookShell: { calls: string[]; call(name: string, payload?: unknown): Promise<unknown> } }
    localStorage.setItem('unsent', 'text')
    return shell.call('account.signOut', { keep: false, changes: 'discard', ...more }).then(() => 'signed out', (e: { code: string }) => [e.code, localStorage.getItem('unsent'), shell.calls.includes('account.signOut.everything')])
  }, more)
  for (const more of [{}, { everything: true }]) assert.deepEqual(await said(more), ['unsent', 'text', true])
  assert.deepEqual([await cookies(), file()], untouched)
  assert.equal((await ask('/device/api/copies'))[0], 200)
  assert.deepEqual(log().filter((line) => /^(signOut|forget)/.test(line)).slice(-2), ['signOut discard', 'signOut everything'])
  rmSync(join(kept, 'engine', 'other'))

  // Signing out: the engine first, and then the sign-in.
  await page.evaluate(() => (globalThis as unknown as { petalbookShell: { call(name: string, payload: unknown): Promise<unknown> } }).petalbookShell.call('account.signOut', { keep: false, changes: 'send' }))
  assert.ok(log().includes('signOut send'))
  await until(() => log().at(-1) === 'end', 'the end of the process')
  assert.deepEqual(await ask('/device/api/copies'), [503, null, { error: 'closed' }])
  await quit(run)

  // And with the app.
  const again = await launch(own.dir, kept, started)
  await signIn(again.page)
  await until(() => log().at(-1)?.startsWith('open') === true, 'the account')
  await quit(again)
  assert.equal(log().at(-1), 'end')
})

test('the folder of the kept spaces cannot be made: the app starts all the same', { skip: process.platform === 'win32' }, async (t) => {
  const own = trial()
  const server = standIn()
  t.after(() => {
    server.close()
    own.clean()
  })
  const kept = await devApp(own.dir, await server.listen(), true)
  // A file is in its place.
  mkdirSync(own.data, { recursive: true })
  writeFileSync(join(own.data, 'account'), '')
  const run = await launch(own.dir, kept, started)
  assert.ok(await run.page.evaluate(() => document.body !== null))
  await quit(run)
})

test('notices: a click leads the window there, and without a window the app finds them itself until the sign-out', async (t) => {
  const own = trial()
  t.after(own.clean)
  const code = join(own.dir, 'first.cjs')
  // What the system is asked to show, and a minute that is short.
  writeFileSync(
    code,
    `const { Notification } = require('electron')
     globalThis.notices = []
     Notification.isSupported = () => true
     Notification.prototype.show = function () { notices.push(this) }
     Notification.prototype.close = function () { this.gone = true }
     const real = setInterval
     globalThis.setInterval = (fn, ms, ...more) => real(fn, ms === 60000 ? 200 : ms, ...more)`,
  )
  t.after(() => (server.state.unread = []))
  const run = await launch(own.dir, folder, started, code, ['--without-window=stay'])
  type Shown = { title: string; body: string; gone?: true; emit(name: string): void }
  const shown = () => run.electron.evaluate(() => (globalThis as unknown as { notices: Shown[] }).notices.map((n) => ({ title: n.title, body: n.body, gone: n.gone === true })))
  const click = (i: number) => run.electron.evaluate((_electron, i) => (globalThis as unknown as { notices: Shown[] }).notices[i]!.emit('click'), i)
  const call = (page: Page, name: string, payload?: object) => page.evaluate(([name, payload]) => (window as unknown as { petalbookShell: { call(name: string, payload?: object): Promise<unknown> } }).petalbookShell.call(name, payload), [name, payload] as const)
  await signIn(run.page)
  // Not while somebody looks at the window.
  await run.electron.evaluate(({ BrowserWindow }) => {
    ;(globalThis as { looking?: unknown }).looking = BrowserWindow.getFocusedWindow
    BrowserWindow.getFocusedWindow = () => null
  })
  const rent = { id: 'a', title: '交房租', body: '家', path: '/s/S/p/P' }
  await call(run.page, 'notify.show', rent)
  await call(run.page, 'notify.show', rent)
  assert.deepEqual(await shown(), [{ title: '交房租', body: '家', gone: false }])
  // How the last one went is kept and told. (Linux cannot say that one was shown.)
  const state = (page: Page) => call(page, 'notices.state')
  const said = () => run.page.evaluate(() => (window as unknown as { said: unknown[] }).said)
  const happens = (name: string) => run.electron.evaluate((_electron, name) => (globalThis as unknown as { notices: Shown[] }).notices[0]!.emit(name), name)
  const shownState = process.platform === 'linux' ? 'unknown' : 'on'
  await run.page.evaluate(() => {
    const said: unknown[] = []
    Object.assign(window, { said })
    ;(window as unknown as { petalbookShell: { on(n: string, h: (p: unknown) => void): void } }).petalbookShell.on('notices.stateChanged', (p) => said.push(p))
  })
  assert.deepEqual(await state(run.page), { state: 'unknown' })
  // While macOS asks the person, the first may fail: that says nothing yet.
  if (process.platform === 'darwin') {
    await happens('failed')
    assert.deepEqual(await state(run.page), { state: 'unknown' })
  }
  await happens('failed')
  assert.deepEqual(await state(run.page), { state: 'off' })
  await happens('show')
  await happens('show')
  assert.deepEqual(await state(run.page), { state: shownState })
  await until(async () => (await said()).length === 2, 'both changes')
  assert.deepEqual(await said(), [{ state: 'off' }, { state: shownState }])
  await happens('failed')
  // Back from elsewhere, perhaps from the system's settings: no longer known.
  await run.electron.evaluate(async ({ app, BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows()
    app.emit('browser-window-blur', {}, window)
    await new Promise((resolve) => setTimeout(resolve, 400))
    app.emit('browser-window-focus', {}, window)
  })
  await until(async () => ((await state(run.page)) as { state: string }).state === 'unknown', 'the state is not known again')
  await click(0)
  await until(() => new URL(run.page.url()).pathname === '/s/S/p/P', 'the page of the to-do')

  // Its last window closes and the app goes on.
  await call(run.page, 'notify.watch', { on: true, unread: 0 })
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.close()))
  await until(async () => (await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 0, 'no window')
  server.state.unread = [{ id: 'n1', kind: 'todo', ref: 'S', at: '2026-12-22T09:00:00Z', payload: { title: '浇花', space: '家', page: 'Q' } }]
  await until(async () => (await shown()).length === 2, 'the notice of the to-do')
  assert.deepEqual((await shown())[1], { title: '浇花', body: '家', gone: false })
  await click(1)
  const opened = () => run.electron.windows().find((w) => /^http/.test(w.url()) && !w.isClosed())
  await until(() => opened() !== undefined && new URL(opened()!.url()).pathname === '/s/S/p/Q', 'a window at the page')
  await opened()!.locator('#text').waitFor()

  // What is shown goes at the sign-out, and nothing is asked after it.
  await call(opened()!, 'notify.watch', { on: true, unread: 1 })
  await call(opened()!, 'notify.show', { ...rent, id: 'b' })
  await call(opened()!, 'account.signOut', { keep: false })
  assert.equal((await shown())[2]!.gone, true)
  // It is this computer's, not the account's.
  assert.equal(JSON.parse(readFileSync(join(own.dir, 'data', 'notices.json'), 'utf8')).state, 'unknown')
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.close()))
  const asked = () => server.seen.filter((s) => s.path.startsWith('/api/notifications')).length
  const before = asked()
  await new Promise((r) => setTimeout(r, 1_000))
  assert.equal(asked(), before)
  await quit(run)
})
