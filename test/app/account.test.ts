// The development build's server window against a small stand-in for a server
// and its interface. The app is bundled into a folder of its own with the
// stand-in's address, so dist/ stays the ordinary build.
import assert from 'node:assert/strict'
import { type ChildProcess, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { _electron, type Page } from 'playwright-core'
import { bundle } from '../../scripts/bundle.ts'
import { appRoot, args, enginePids, quit, type Run, trial, until } from './helpers.ts'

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
}
$('signin').addEventListener('submit', async (event) => {
  event.preventDefault()
  await fetch('/api/login', { method: 'POST', body: JSON.stringify({ user: $('user').value, password: $('password').value }) })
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
  const state = { text: 'Start.', session: randomBytes(12).toString('hex'), other: '', events: undefined as ServerResponse | undefined }
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? '/'
    const entry: Seen = { path, headers: req.headers, gone: false }
    seen.push(entry)
    res.on('close', () => (entry.gone ||= !res.writableFinished))
    req.on('aborted', () => (entry.gone = true))
    const parts: Buffer[] = []
    req.on('data', (part: Buffer) => parts.push(part))
    const signedIn = (req.headers.cookie ?? '').includes(`sid=${state.session}`)
    req.on('end', () => {
      const body = Buffer.concat(parts)
      const send = (status: number, type: string, text: string | Buffer, extra: Record<string, string> = {}) =>
        res.writeHead(status, { 'content-type': type, ...extra }).end(text)
      // One pixel, for anyone who asks.
      if (path.endsWith('/pic.png')) return void send(200, 'image/png', pixel)
      if (path === '/api/login') {
        if (JSON.parse(body.toString()).password !== password) return void send(401, 'text/plain', 'no')
        // Without HttpOnly, which the app adds.
        return void send(200, 'text/plain', 'ok', { 'set-cookie': `sid=${state.session}; Path=/; Max-Age=3600; SameSite=Lax` })
      }
      if (path.startsWith('/api/') && path !== '/api/html' && !signedIn) return void send(401, 'text/plain', 'sign in')
      if (path === '/api/session') return void send(200, 'application/json', '{}')
      if (path === '/api/page') {
        if (req.method === 'PUT') state.text = body.toString()
        return void send(200, 'text/plain', state.text)
      }
      if (path === '/api/html') return void send(200, 'text/html', `<script>window.opener?.postMessage('ran','*');parent.postMessage('ran','*');document.title='ran'</script>`)
      const redirect = /^\/api\/redirect\/(\d+)$/.exec(path)
      if (redirect) return void send(Number(redirect[1]), 'text/plain', '', { location: `${state.other}/landing` })
      if (path === '/api/hang') return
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

// A folder that runs as the app: the development build for this server, the
// stand-in's interface and the fetched engine.
async function devApp(dir: string, origin: string): Promise<string> {
  const app = join(dir, 'app')
  await bundle({ server: origin, out: join(app, 'dist') })
  copyFileSync(join(appRoot, 'package.json'), join(app, 'package.json'))
  mkdirSync(join(app, 'vendor-bin', 'web', 'assets'), { recursive: true })
  writeFileSync(join(app, 'vendor-bin', 'web', 'index.html'), index)
  writeFileSync(join(app, 'vendor-bin', 'web', 'assets', 'app.js'), script)
  const target = `${process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'}-${process.arch}`
  symlinkSync(join(appRoot, 'vendor-bin', target), join(app, 'vendor-bin', target), 'junction')
  return app
}

async function launch(dir: string, app: string, started: ChildProcess[]): Promise<Run> {
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  const electron = await _electron.launch({
    executablePath: electronPath,
    chromiumSandbox: true,
    cwd: app,
    args: ['.', ...args(join(dir, 'data'))],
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
  const page = await electron.firstWindow()
  await page.waitForSelector('h1')
  // Downloads go to a folder of the trial, without a dialog, and are listed.
  await electron.evaluate(({ dialog, session }, folder) => {
    // A message box needs a display.
    dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox
    const saved: string[] = []
    ;(globalThis as { saved?: string[] }).saved = saved
    session.fromPartition('persist:account').prependListener('will-download', (_event, item) => {
      item.setSavePath(`${folder}/download-${saved.length}`)
      saved.push(new URL(item.getURL()).pathname)
    })
  }, dir)
  return { electron, page, exited, pid: child.pid! }
}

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

test('what the carrier lets through and what not', async (t) => {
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
    assert.deepEqual(await page.evaluate(() => fetch('/device/api/x').then(async (r) => [r.status, await r.json()])), [503, { error: 'not_available' }])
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
    assert.deepEqual(places.map((p) => p.kind), ['account'])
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
    const opened = run.electron.waitForEvent('window', { timeout: 60_000 })
    await menu(run, ['Pages on This Computer', '本机页面'])
    const local = await opened
    await until(() => /^http:\/\/127\.0\.0\.1:\d+\/s\//.test(local.url()), 'this computer’s page', 60_000)
    await local.waitForSelector('h1')
    assert.equal((await enginePids(run.electron)).length, 1)
    assert.equal(await local.evaluate(() => (window as any).petalbookShell.place), 'local')
    await menu(run, ['Your Account', '你的账号'])
    await page.waitForTimeout(300)
    assert.equal(run.electron.windows().length, 2)
    await quit(run)
  })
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
})
