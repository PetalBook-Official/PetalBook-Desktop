// A provider's sign-in in the running app. The server and the provider are stand-ins,
// and so is the system's browser: a script in place of xdg-open that notes what it is
// asked to open. The test then does what a browser would.
import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { bundle } from '../../scripts/bundle.ts'
import { visit } from '../visit.ts'
import { appRoot, args, isStarted, listening, startScreen, trial, until } from './helpers.ts'

const electronPath = createRequire(import.meta.url)('electron') as string
const skip = process.platform !== 'linux' && 'the browser’s stand-in is of Linux'

const index = '<!doctype html><meta charset="utf-8"><title>Stand-in</title><h1>Stand-in</h1><p id="who"></p><script src="/assets/app.js"></script>'
const script = `
const show = async () => (document.getElementById('who').textContent = (await (await fetch('/api/session')).json()).user ?? 'nobody')
petalbookShell.on('account.changed', show)
window.go = async (way, call = 'signin.external') => {
  const answer = await petalbookShell.call(call, way)
  if (answer.result === 'signedIn' && call === 'signin.external' && !way.link) answer.finished = await petalbookShell.call('signin.finish')
  await show()
  return answer
}
show()
`

function standIn() {
  let count = 0
  const state = { origin: '', desktop: true, sessions: new Map<string, string>(), attempts: new Map<string, { name: string; link: string | undefined }>(), access: '', refresh: '', codes: new Map<string, string>(), paths: [] as string[], ended: 0 }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, state.origin)
    state.paths.push(url.pathname)
    let text = ''
    req.on('data', (part: Buffer) => (text += part.toString()))
    req.on('end', () => {
      const json = (status: number, value: object, cookie?: string) => res.writeHead(status, { 'content-type': 'application/json', ...(cookie ? { 'set-cookie': cookie } : {}) }).end(JSON.stringify(value))
      const session = (user: string) => {
        const id = `s${++count}`
        state.sessions.set(id, user)
        return `petalbook_session=${id}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`
      }
      const here = state.sessions.get(/petalbook_session=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? '')
      const secret = req.headers['petalbook-signin'] as string
      const tokens = () => ({ access_token: (state.access = `pba_${++count}`), refresh_token: (state.refresh = `pbr_${count}`), expires_in: 600, token_type: 'Bearer' })
      const signedIn = req.headers.authorization === `Bearer ${state.access}` && state.access !== ''
      switch (url.pathname) {
        case '/oauth/clients/desktop':
          return void (state.desktop ? json(200, { client_id: `${state.origin}/oauth/clients/desktop` }) : json(404, { error: 'not_found' }))
        case '/api/app/signin': {
          const made = `pbs_${++count}`
          state.attempts.set(made, { name: `a${count}`, link: (JSON.parse(text) as { link?: string }).link })
          return void json(200, { secret: made, attempt: `a${count}`, expires: '' })
        }
        case '/api/app/signin/code': {
          const { code, verifier, redirect_uri: redirect } = JSON.parse(text) as { code: string; verifier?: string; redirect_uri?: string }
          const good = state.codes.get(code) === secret && verifier?.length === 43 && /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirect ?? '')
          state.codes.delete(code)
          if (code === '') state.ended++
          if (!good) return void json(409, { error: 'signin_expired' })
          return void res.writeHead(204, state.attempts.get(secret)!.link ? {} : { 'set-cookie': session('ada') }).end()
        }
        case '/api/app/signin/finish':
          return void (here ? json(200, { device: { id: 'device-1', name: 'x' }, ...tokens() }) : json(409, { error: 'signin_expired' }))
        case '/oauth/token':
          return void json(200, tokens())
        case '/api/app/session':
          return void (signedIn ? res.writeHead(204, { 'set-cookie': session('ada') }).end() : json(401, { error: 'token_expired' }))
        case '/api/session':
          return void (signedIn ? json(200, { user: { id: 'ada' } }) : json(200, { user: here ?? null }))
      }
      json(404, { error: 'not_found' })
    })
  })
  return { state, server }
}

const { state, server } = standIn()
const place = trial()
const started: ChildProcess[] = []
const [folder, bin, opened] = [join(place.dir, 'app'), join(place.dir, 'bin'), join(place.dir, 'opened')]
// While these are there the engine of this computer's pages waits, or cannot run.
const [held, broken] = [join(place.dir, 'held'), join(place.dir, 'broken')]

before(async () => {
  if (skip) return
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  await bundle({ server: state.origin, keepsSpaces: false, out: join(folder, 'dist') })
  copyFileSync(join(appRoot, 'package.json'), join(folder, 'package.json'))
  mkdirSync(join(folder, 'vendor-bin', 'web', 'assets'), { recursive: true })
  writeFileSync(join(folder, 'vendor-bin', 'web', 'index.html'), index)
  writeFileSync(join(folder, 'vendor-bin', 'web', 'assets', 'app.js'), script)
  const [target, real] = [join(folder, 'vendor-bin', `linux-${process.arch}`), join(appRoot, 'vendor-bin', `linux-${process.arch}`)]
  mkdirSync(join(target, 'engine'), { recursive: true })
  if (existsSync(join(real, 'git'))) symlinkSync(join(real, 'git'), join(target, 'git'))
  writeFileSync(join(target, 'engine', 'petalbook-engine'), `#!/bin/sh\nwhile [ -e "${held}" ]; do sleep 0.1; done\n[ ! -e "${broken}" ] || exit 1\nexec "${join(real, 'engine', 'petalbook-engine')}" "$@"\n`, { mode: 0o755 })
  mkdirSync(bin)
  writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh\n[ -z "$NO_BROWSER" ] || exit 3\necho "$1" >> "${opened}"\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'xdg-mime'), `#!/bin/sh\n[ -z "$NO_BROWSER" ] || exit 0\necho browser.desktop\n`, { mode: 0o755 })
})
after(() => {
  for (const child of started) child.kill('SIGKILL')
  server.closeAllConnections()
  server.close()
  place.clean()
})

async function launch(t: TestContext, env: Record<string, string> = {}, switches: string[] = []): Promise<{ electron: ElectronApplication; page: Page; said: () => string; exited: Promise<void> }> {
  const own = trial()
  rmSync(opened, { force: true })
  state.sessions.clear()
  state.paths.length = 0
  state.ended = 0
  for (const file of [held, broken]) rmSync(file, { force: true })
  const home = join(own.dir, 'home')
  const electron = await _electron.launch({
    executablePath: electronPath,
    chromiumSandbox: true,
    cwd: folder,
    args: ['.', ...args(own.data), ...switches],
    env: { ...(process.env as Record<string, string>), HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'share'), XDG_CACHE_HOME: join(home, 'cache'), PATH: `${bin}:${process.env['PATH']}`, ...env },
  })
  const child = electron.process()
  started.push(child)
  let text = ''
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (part: Buffer) => (text += part.toString()))
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  t.after(async () => {
    child.kill('SIGKILL')
    await exited
    own.clean()
  })
  const shown = () => electron.windows().find((w) => w.url().startsWith(state.origin))
  await until(async () => shown() !== undefined && (await isStarted(electron)), 'the server’s page', 60_000)
  const page = shown()!
  await page.waitForFunction(() => document.getElementById('who')?.textContent === 'nobody')
  return { electron, page, said: () => text, exited }
}

type Way = Record<string, string>
const go = (page: Page, way: Way, call?: string) => page.evaluate(([way, call]) => (window as unknown as { go(way: unknown, call?: string): Promise<{ result: string }> }).go(way, call), [way, call] as const)
// What xdg-open was started with, which every user of the computer can read.
const starts = () => (existsSync(opened) ? readFileSync(opened, 'utf8').trim().split('\n') : [])
// Where the browser goes from there.
const nth = async (n: number) => {
  await until(() => starts().length >= n, 'the browser')
  const start = starts()[n - 1]!
  assert.match(start, /^http:\/\/127\.0\.0\.1:\d+\/start\/[\w-]{43}$/)
  const { status, location } = await visit(start)
  assert.equal(status, 302)
  return new URL(location!)
}
// The server and the provider have done their part, and the browser goes on.
function answers(at: URL): Promise<Response> {
  const attempt = [...state.attempts].find(([, one]) => one.name === at.searchParams.get('attempt'))!
  const code = `code-${state.codes.size}-${attempt[0].length}${Date.now()}`
  state.codes.set(code, attempt[0])
  return fetch(`${at.searchParams.get('redirect_uri')}?${new URLSearchParams({ code, state: at.searchParams.get('state')!, iss: state.origin })}`)
}
const portOf = (at: URL) => Number(new URL(at.searchParams.get('redirect_uri')!).port)

test('the button opens the system’s browser, and its answer signs in, brings the window back and tells the others', { skip }, async (t) => {
  const { electron, page, said } = await launch(t)
  const other = electron.waitForEvent('window')
  await page.evaluate(() => (window as unknown as { petalbookShell: { call(name: string, payload: unknown): Promise<void> } }).petalbookShell.call('window.open', { path: '/' }))
  const second = await other
  await second.waitForFunction(() => document.getElementById('who')?.textContent === 'nobody')
  await electron.evaluate(({ BrowserWindow }) => {
    const calls = ((globalThis as { fronts?: number[] }).fronts = [] as number[])
    for (const window of BrowserWindow.getAllWindows()) {
      const focus = window.focus.bind(window)
      window.focus = () => (calls.push(window.id), focus())
    }
  })
  const answer = go(page, { provider: 'acme', url: 'https://evil.example/' })
  const at = await nth(1)
  assert.equal(at.origin + at.pathname, `${state.origin}/oauth/authorize`)
  assert.equal(at.searchParams.get('provider'), 'acme')
  const last = await answers(at)
  assert.equal(last.url, at.searchParams.get('redirect_uri'))
  assert.match(await last.text(), /return to PetalBook/)
  assert.deepEqual(await answer, { result: 'signedIn', finished: { result: 'done' } })
  await page.waitForFunction(() => document.getElementById('who')?.textContent === 'ada')
  await second.waitForFunction(() => document.getElementById('who')?.textContent === 'ada')
  const asking = await (await electron.browserWindow(page)).evaluate((window) => window.id)
  assert.deepEqual(await electron.evaluate(() => (globalThis as { fronts?: number[] }).fronts), [asking])
  assert.equal(await listening(portOf(at)), false)

  // As the device: it is you again, and a link.
  for (const [n, call, way] of [[2, 'account.reauthenticate', { provider: 'acme' }], [3, 'account.reauthenticate', { provider: 'acme', tenant: 'globex' }], [4, 'signin.external', { provider: 'acme', link: 'ticket' }]] as const) {
    const next = go(page, way, call)
    await answers(await nth(n))
    assert.deepEqual(await next, { result: 'signedIn' })
    assert.equal(await page.locator('#who').textContent(), 'ada')
  }
  assert.equal(/code-|state=|pb[ras]_|oauth\/authorize/.test(said()), false, 'the log')
})

test('a second window’s attempt ends the first’s; the window that asks is closed, or loads again; the app is quit', { skip }, async (t) => {
  const { electron, page, exited } = await launch(t)
  const other = electron.waitForEvent('window')
  await page.evaluate(() => (window as unknown as { petalbookShell: { call(name: string, payload: unknown): Promise<void> } }).petalbookShell.call('window.open', { path: '/' }))
  const second = await other
  await second.waitForFunction(() => document.getElementById('who')?.textContent === 'nobody')
  const first = go(page, { provider: 'one' })
  const one = await nth(1)
  void go(second, { provider: 'two' }).catch(() => {})
  assert.deepEqual(await first, { result: 'canceled' })
  const two = await nth(2)
  await assert.rejects(answers(one))
  await second.close()
  await until(async () => !(await listening(portOf(two))), 'the listener is closed')
  await until(() => state.ended === 2, 'the server hears of both')

  void go(page, { provider: 'three' }).catch(() => {})
  const three = await nth(3)
  assert.equal(await listening(portOf(three)), true)
  await page.reload()
  await until(async () => !(await listening(portOf(three))), 'the listener is closed')

  void go(page, { provider: 'four' }).catch(() => {})
  const four = await nth(4)
  await electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await exited
  await assert.rejects(answers(four))
  assert.equal(state.sessions.size, 0)
})

test('the browser’s address is opened twice: it is over here and at the server, and the next try is good', { skip }, async (t) => {
  const { page, said } = await launch(t)
  const answer = go(page, { provider: 'acme' })
  const at = await nth(1)
  const second = await visit(starts()[0]!)
  assert.equal(second.status, 400)
  assert.match(second.text, /opened twice/)
  assert.deepEqual(await answer, { result: 'failed', code: 'expired' })
  await until(() => state.ended === 1, 'the server hears it')
  await assert.rejects(answers(at))
  const next = go(page, { provider: 'acme' })
  await answers(await nth(2))
  assert.deepEqual(await next, { result: 'signedIn', finished: { result: 'done' } })
  assert.equal(/start\/|state=|oauth\/authorize/.test(said()), false, 'the log')
})

test('no browser, and a server without this for desktops: the page hears it, and nothing is opened', { skip }, async (t) => {
  const { page } = await launch(t, { NO_BROWSER: '1', BROWSER: '' })
  assert.deepEqual(await go(page, { provider: 'acme' }), { result: 'failed' })
  state.desktop = false
  t.after(() => void (state.desktop = true))
  assert.deepEqual(await go(page, { provider: 'acme' }), { result: 'failed', code: 'provider_unavailable' })
  assert.deepEqual(starts(), [])
})

// ---- Where it meets this computer's pages

const isLocal = (url: string) => /^http:\/\/127\.0\.0\.1:\d+\/s\//.test(url)
const openPlace = (page: Page, id: string) =>
  page.evaluate((id) => (window as unknown as { petalbookShell: { call(name: string, payload: unknown): Promise<void> } }).petalbookShell.call('places.open', { id }).then(() => 'ok', (e: { code: string }) => e.code), id)
// The addresses of the windows that are on the screen.
const inSight = (electron: ElectronApplication) =>
  electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed() && w.isVisible()).map((w) => w.webContents.getURL()))
const shows = (electron: ElectronApplication, ...what: ((url: string) => boolean)[]) =>
  until(async () => {
    const urls = await inSight(electron).catch(() => [])
    return startScreen(electron) === undefined && urls.length === what.length && what.every((is) => urls.some(is))
  }, `${what.length} windows as expected`, 60_000)
const isAt = (path: string) => (url: string) => url === `${state.origin}${path}`
const signInPage = async (page: Page) => {
  await page.goto(`${state.origin}/login`)
  await page.waitForFunction(() => document.getElementById('who')?.textContent === 'nobody')
}

test('this computer’s pages are chosen while the browser is out: the sign-in is over at once, and whoever comes back signs in nobody', { skip }, async (t) => {
  const { electron, page } = await launch(t)
  await signInPage(page)
  const answer = go(page, { provider: 'acme' })
  const at = await nth(1)
  writeFileSync(held, '')
  const chosen = openPlace(page, 'local').catch(() => 'gone')
  // Before the pages are there, which takes a while.
  assert.deepEqual(await answer, { result: 'canceled' })
  assert.deepEqual(await inSight(electron), [`${state.origin}/login`])
  await assert.rejects(answers(at))
  await until(() => state.ended === 1, 'the server hears it')
  rmSync(held)
  await chosen
  await shows(electron, isLocal)
  assert.equal(state.sessions.size, 0)

  // Back to the sign-in from there, and through the browser: one window, of the account.
  void openPlace(electron.windows().find((w) => isLocal(w.url()))!, 'account').catch(() => {})
  await shows(electron, isAt('/'))
  const again = electron.windows().find((w) => isAt('/')(w.url()))!
  await again.waitForFunction(() => document.getElementById('who')?.textContent === 'nobody')
  const next = go(again, { provider: 'acme' })
  await answers(await nth(2))
  assert.deepEqual(await next, { result: 'signedIn', finished: { result: 'done' } })
  await shows(electron, isAt('/'))
})

test('somebody signs in while this computer’s pages are still on their way: the account’s window stays beside them', { skip }, async (t) => {
  const { electron, page } = await launch(t)
  await signInPage(page)
  writeFileSync(held, '')
  const chosen = openPlace(page, 'local').catch(() => 'gone')
  const answer = go(page, { provider: 'acme' })
  await answers(await nth(1))
  assert.deepEqual(await answer, { result: 'signedIn', finished: { result: 'done' } })
  await page.evaluate(() => history.replaceState(null, '', '/s/notes'))
  rmSync(held)
  assert.equal(await chosen, 'ok')
  await shows(electron, isAt('/s/notes'), (url) => isLocal(url) && !url.startsWith(state.origin))
  assert.equal(await page.locator('#who').textContent(), 'ada')
})

test('this computer’s pages cannot be opened: the sign-in page is as it was, and signs in at the next try', { skip }, async (t) => {
  const { electron, page } = await launch(t)
  await signInPage(page)
  writeFileSync(broken, '')
  const answer = go(page, { provider: 'acme' })
  await nth(1)
  assert.equal(await openPlace(page, 'local'), 'failed')
  assert.deepEqual(await answer, { result: 'canceled' })
  await shows(electron, isAt('/login'))
  const next = go(page, { provider: 'acme' })
  await answers(await nth(2))
  assert.deepEqual(await next, { result: 'signedIn', finished: { result: 'done' } })
})

test('another window’s sign-in goes on when this computer’s pages take the place of a sign-in page', { skip }, async (t) => {
  const { electron, page } = await launch(t)
  await signInPage(page)
  const other = electron.waitForEvent('window')
  await page.evaluate(() => (window as unknown as { petalbookShell: { call(name: string, payload: unknown): Promise<void> } }).petalbookShell.call('window.open', { path: '/login' }))
  const second = await other
  await second.waitForFunction(() => document.getElementById('who')?.textContent === 'nobody')
  const answer = go(second, { provider: 'acme' })
  const at = await nth(1)
  await openPlace(page, 'local').catch(() => {})
  await shows(electron, isAt('/login'), isLocal)
  await answers(at)
  assert.deepEqual(await answer, { result: 'signedIn', finished: { result: 'done' } })
})

test('the last window goes while the browser is out, and the app stays: the sign-in is over, and the icon leads to a new one', { skip }, async (t) => {
  const { electron, page, exited } = await launch(t, {}, ['--without-window=stay'])
  await signInPage(page)
  void go(page, { provider: 'acme' }).catch(() => {})
  const at = await nth(1)
  await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.close()))
  await shows(electron)
  await until(() => state.ended === 1, 'the server hears it')
  await assert.rejects(answers(at))
  // Nothing opens by itself.
  assert.deepEqual(await inSight(electron), [])
  await electron.evaluate(({ app }) => void app.emit('activate', {}, false))
  await shows(electron, isAt('/'))
  // Playwright may hear of the window a little after the app has it.
  const shown = () => electron.windows().find((w) => isAt('/')(w.url()))
  await until(() => shown() !== undefined, 'the new window')
  const again = shown()!
  await again.waitForFunction(() => document.getElementById('who')?.textContent === 'nobody')
  const next = go(again, { provider: 'acme' })
  await answers(await nth(2))
  assert.deepEqual(await next, { result: 'signedIn', finished: { result: 'done' } })

  // Quit with this computer's pages in front, and another one out.
  void go(again, { provider: 'acme' }, 'account.reauthenticate').catch(() => {})
  const last = await nth(3)
  // From the menu, which gives them a window of their own; the page's own way would take this one, and end its sign-in.
  await electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.flatMap((item) => item.submenu?.items ?? []).find((item) => ['Pages on This Computer', '本机页面'].includes(item.label))!.click())
  await shows(electron, isAt('/'), isLocal)
  assert.equal(await listening(portOf(last)), true)
  await electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await exited
  await assert.rejects(answers(last))
})
