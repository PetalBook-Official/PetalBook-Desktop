// The AppImage from end to end, without a display: packaged in several versions,
// it updates itself from a server on this computer, keeps its pages, and comes
// back from versions that do not start. Needs the engine (npm run fetch) and
// unprivileged user namespaces. The key lives in this process only.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { type Browser, chromium, type Page } from 'playwright-core'
import { bundle } from '../../scripts/bundle.ts'
import { packagesIn, publicHalf, signList } from '../../scripts/updateList.ts'
import type { List } from '../../src/main/updates/list.ts'
import type { UpdateState } from '../../src/shared/updates.ts'
import { appRoot, editorText, newPage, skipWelcome, type, until } from '../app/helpers.ts'

const skip = process.platform !== 'linux'
const dir = mkdtempSync(join(tmpdir(), 'pb-ai-'))
const { privateKey } = generateKeyPairSync('ed25519')
const served = join(dir, 'served')
let data = join(dir, 'data')
const home = join(dir, 'home')
let app = join(dir, 'My PetalBook.AppImage')
const list: List = { v: 1, channel: 'stable', serial: 0, releases: [] }
const requests: { url: string; headers: IncomingHttpHeaders }[] = []
const http = createServer((request, response) => {
  requests.push({ url: request.url!, headers: request.headers })
  const file = join(served, request.url!.slice(1))
  if (!existsSync(file)) return response.writeHead(404).end()
  const all = readFileSync(file)
  const from = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? '')?.[1] ?? 0)
  response.writeHead(from ? 206 : 200, { 'content-length': all.length - from, ...(from ? { 'content-range': `bytes ${from}-${all.length - 1}/${all.length}` } : {}) })
  response.end(all.subarray(from))
})

const name = (version: string) => `PetalBook-${version}-linux-x86_64.AppImage`

const builder = (version: string, args: string[]) =>
  execFileSync(process.execPath, [join(appRoot, 'node_modules/electron-builder/cli.js'), '--config', 'electron-builder.json', '--publish', 'never', `-c.extraMetadata.version=${version}`, `-c.directories.output=${join(dir, 'out')}`, '-c.compression=store', '--linux', ...args], { cwd: appRoot, stdio: ['ignore', 'ignore', 'inherit'] })

// The app is put together once; each version is that one with another number, and
// with what change does to it.
const unpacked = join(dir, 'out', 'linux-unpacked')
function pack(version: string, change?: (unpacked: string) => void): void {
  if (!existsSync(unpacked)) builder('0.1.0', ['dir'])
  const own = join(dir, 'unpacked')
  rmSync(own, { recursive: true, force: true })
  cpSync(unpacked, own, { recursive: true, verbatimSymlinks: true })
  const archive = join(own, 'resources', 'app.asar')
  const text = readFileSync(archive).toString('latin1')
  assert.equal(text.split('"version": "0.1.0"').length, 2)
  writeFileSync(archive, text.replace('"version": "0.1.0"', `"version": "${version}"`), 'latin1')
  change?.(own)
  builder(version, ['AppImage', '--prepackaged', own])
  renameSync(join(dir, 'out', name(version)), join(served, name(version)))
}

function publish(version: string): void {
  list.releases.unshift({ version, date: '2027-01-01', packages: packagesIn(served, version, '13.0') })
  sign()
}

function withdraw(version: string): void {
  list.releases = list.releases.filter((r) => r.version !== version)
  sign()
}

function sign(): void {
  list.serial++
  writeFileSync(join(served, 'updates.json'), signList(list, privateKey))
}

const debugging = 20_000 + (process.pid % 10_000)
let running: Browser | undefined

function start(): void {
  const { DISPLAY: _x, WAYLAND_DISPLAY: _w, APPIMAGE: _a, APPDIR: _d, ...env } = process.env
  const child = spawn(app, ['--ozone-platform=headless', '--disable-gpu', `--data-root=${data}`, `--remote-debugging-port=${debugging}`], {
    env: { ...env, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'share'), XDG_CACHE_HOME: join(home, 'cache') },
    stdio: ['ignore', 'ignore', 'inherit'],
    detached: true,
  })
  child.unref()
}

// The program itself, found by its data folder.
function pids(): number[] {
  return readdirSync('/proc')
    .filter((n) => /^\d+$/.test(n))
    .filter((n) => {
      try {
        // Chromium may rewrite it with spaces between the arguments.
        const line = readFileSync(`/proc/${n}/cmdline`, 'utf8').replaceAll('\0', ' ')
        return line.includes(`--data-root=${data} `) && line.includes('/petalbook ') && !line.includes(' --type=')
      } catch {
        return false
      }
    })
    .map(Number)
}
const gone = () => until(() => pids().length === 0, 'the app ended', 60_000)

async function pages(n = 1, kind = /^http:.*\/s\//): Promise<Page[]> {
  let found: Page[] = []
  await until(
    async () => {
      await running?.close().catch(() => {})
      running = await chromium.connectOverCDP(`http://127.0.0.1:${debugging}`, { timeout: 5_000 }).catch(() => undefined)
      found = running?.contexts().flatMap((c) => c.pages()).filter((p) => kind.test(p.url())) ?? []
      return found.length >= n
    },
    `${n} pages`,
    90_000,
  )
  for (const page of found) await page.waitForSelector('h1, .ProseMirror, #restart', { state: 'attached' })
  return found
}

type Shell = { petalbookShell: { call(name: string): Promise<UpdateState> } }
const call = (page: Page, what: string) => page.evaluate((what) => (window as unknown as Shell).petalbookShell.call(what), what)
const state = (page: Page) => call(page, 'update.state')
const record = () => JSON.parse(readFileSync(join(data, 'updates', 'state.json'), 'utf8'))

async function ready(page: Page, version: string): Promise<void> {
  // Again and again: a look that began before the list was published knows nothing of it.
  await until(async () => (await call(page, 'update.check')).step === 'ready', `${version} ready`, 180_000)
  assert.equal((await state(page)).next, version)
}

// By closing the last window, as a person may.
async function quit(): Promise<void> {
  for (const page of await pages()) await page.close().catch(() => {})
  await gone()
}

// Starts out of sight, and not in earnest.
const instead = (does: string) => (unpacked: string) => {
  const engine = join(unpacked, 'resources', 'engine', 'petalbook-engine')
  renameSync(engine, `${engine}-real`)
  writeFileSync(engine, `#!/bin/sh\ncase "$*" in */updates/trial*) exec "$0-real" "$@";; esac\n${does}\n`, { mode: 0o755 })
}
const broken = instead(`echo 'error: broken' >&2\nexit 1`)
let address = ''

before(async () => {
  if (skip) return
  for (const d of [served, home]) mkdirSync(d)
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  address = `http://localhost:${(http.address() as AddressInfo).port}`
  await bundle({ server: null, out: join(appRoot, 'dist'), updates: { address, keys: [publicHalf(privateKey)], trial: true } })
  pack('0.1.0')
  copyFileSync(join(served, name('0.1.0')), app)
  chmodSync(app, 0o755)
  pack('0.1.1')
  pack('0.1.2', broken)
  pack('0.1.3')
  // Not even out of sight.
  pack('0.1.4', (unpacked) => writeFileSync(join(unpacked, 'resources', 'app.asar'), 'nothing'))
  // Is ready, and ends soon after.
  pack('0.1.5', instead('exec timeout -s KILL 8 "$0-real" "$@"'))
  pack('0.1.6', broken)
  pack('0.1.7')
}, { timeout: 3_600_000 })

after(async () => {
  if (skip) return rmSync(dir, { recursive: true, force: true })
  await running?.close().catch(() => {})
  for (const pid of pids()) process.kill(pid, 'SIGKILL')
  for (const server of [http, front]) {
    server.closeAllConnections()
    server.close()
  }
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

test('restart to update: the new version, the same pages, the text just typed', { skip }, async () => {
  start()
  let [page] = await pages()
  assert.deepEqual((await state(page!)).version, '0.1.0')
  await skipWelcome(page!)
  const address = await newPage(page!, 'Updating')
  publish('0.1.1')
  await ready(page!, '0.1.1')
  // The page is busy with the last key for longer than Chromium waits for it.
  await page!.evaluate(() => {
    addEventListener('input', () => {
      if (!document.querySelector('.ProseMirror')!.textContent!.includes('before the restart.')) return
      for (const end = Date.now() + 2_500; Date.now() < end; );
    })
  })
  await type(page!, ' Typed just before the restart')
  void page!.evaluate(() => (window as unknown as Shell).petalbookShell.call('update.restart')).catch(() => {})
  void page!.keyboard.press('.').catch(() => {})
  await until(async () => readFileSync(app).equals(readFileSync(join(served, name('0.1.1')))), 'the new file', 60_000)
  ;[page] = await pages()
  assert.equal((await state(page!)).version, '0.1.1')
  assert.equal(page!.url(), address)
  await until(async () => (await editorText(page!)).includes('Typed just before the restart.'), 'the typed text')
  await until(() => record().trial === undefined, 'the trial over', 30_000)
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.')), [])
  // What the server got to know.
  for (const { headers } of requests) {
    assert.deepEqual(Object.keys(headers).filter((h) => !['host', 'connection', 'accept', 'accept-encoding', 'user-agent', 'cache-control', 'pragma', 'range'].includes(h)), [], JSON.stringify(headers))
    assert.match(headers['user-agent']!, /^PetalBook\/0\.1\.[01] \(linux; x64\)$/)
  }
})

test('not pressed: installed at the next quit; it fails twice, and the version before is back', { skip }, async () => {
  let [page] = await pages()
  publish('0.1.2')
  await ready(page!, '0.1.2')
  await quit()
  assert.ok(readFileSync(app).equals(readFileSync(join(served, name('0.1.2')))))

  start()
  await until(() => record().trial?.starts === 1, 'the first start', 60_000)
  const [failed] = await pages(1, /start\.html$/)
  await failed!.locator('#quit').click({ timeout: 60_000 }).catch(() => {})
  await gone()
  assert.equal(record().trial.starts, 1)
  start()
  // Goes back by itself, and starts it.
  await until(() => readFileSync(app).equals(readFileSync(join(served, name('0.1.1')))), 'the file of before', 90_000)
  ;[page] = await pages()
  const now = await call(page!, 'update.check')
  assert.deepEqual([now.version, now.step, now.returnedFrom], ['0.1.1', 'none', '0.1.2'])
})

test('a version that is ended at once each time: the third start brings the one before', { skip }, async () => {
  const [page] = await pages()
  publish('0.1.3')
  await ready(page!, '0.1.3')
  await quit()
  for (const n of [1, 2]) {
    start()
    await until(() => record().trial?.starts === n, `start ${n}`, 60_000)
    for (const pid of pids()) process.kill(pid, 'SIGKILL')
    await gone()
  }
  start()
  await until(() => readFileSync(app).equals(readFileSync(join(served, name('0.1.1')))), 'the file of before', 60_000)
  const [back] = await pages()
  assert.deepEqual([(await state(back!)).version, (await state(back!)).returnedFrom], ['0.1.1', '0.1.3'])
})

test('a version whose program does not run at all never takes the place', { skip }, async () => {
  const [page] = await pages()
  publish('0.1.4')
  await call(page!, 'update.check')
  await until(async () => (await state(page!)).problem === 'failed', 'the trial start failed', 180_000)
  assert.equal((await state(page!)).step, 'none')
  await quit()
  assert.ok(readFileSync(app).equals(readFileSync(join(served, name('0.1.1')))))
  withdraw('0.1.4')
})

test('a version whose engine ends soon after it was ready is no good one', { skip }, async () => {
  start()
  const [page] = await pages()
  publish('0.1.5')
  await ready(page!, '0.1.5')
  await quit()
  start()
  const [stopped] = await pages(1, /crash\.html$/)
  // Longer than a version needs to be there to have started.
  await new Promise((resolve) => setTimeout(resolve, 12_000))
  assert.deepEqual([record().trial?.version, record().trial?.starts], ['0.1.5', 1])
  await stopped!.locator('#quit').click().catch(() => {})
  await gone()
  assert.equal(record().trial?.starts, 1)
  start()
  await until(() => readFileSync(app).equals(readFileSync(join(served, name('0.1.1')))), 'the file of before', 90_000)
  const [back] = await pages()
  assert.deepEqual([(await state(back!)).version, (await state(back!)).returnedFrom], ['0.1.1', '0.1.5'])
})

test('no way back into a folder that cannot be written: the app says so, and takes the repaired version later', { skip: skip || process.getuid?.() === 0 }, async () => {
  if (pids().length === 0) start()
  const [page] = await pages()
  publish('0.1.6')
  await ready(page!, '0.1.6')
  await quit()
  const fails = async () => {
    const [failed] = await pages(1, /start\.html$/)
    await failed!.locator('#quit').waitFor({ timeout: 60_000 })
    return failed!
  }
  const leave = async (failed: Page) => {
    await failed.locator('#quit').click().catch(() => {})
    await gone()
  }
  start()
  await leave(await fails())
  chmodSync(dir, 0o555)
  try {
    start()
    await until(() => record().trial?.backs === 2, 'both ways back tried', 60_000)
    const failed = await fails()
    const [pid] = pids()
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    assert.deepEqual(pids(), [pid])
    await leave(failed)
  } finally {
    chmodSync(dir, 0o755)
  }

  publish('0.1.7')
  start()
  const failed = await fails()
  // It has no page to ask: ready when the trial start is over.
  const beside = () => readdirSync(dir).some((n) => n.endsWith('.new'))
  await until(() => beside() && existsSync(join(data, 'updates', 'trial')), 'the trial start', 180_000)
  await until(() => !existsSync(join(data, 'updates', 'trial')), 'the end of the trial start', 180_000)
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  await leave(failed)
  assert.ok(readFileSync(app).equals(readFileSync(join(served, name('0.1.7')))))
  start()
  const [repaired] = await pages()
  assert.equal((await state(repaired!)).version, '0.1.7')
})

// The same app with an account, whose pages are in front: nobody asks for this
// computer's pages. Its server is away, does not answer, or knows one person.
let server: 'away' | 'silent' | 'there' = 'away'
const front = createServer((request, response) => {
  if (server === 'away') return void request.socket.destroy()
  if (server === 'silent') return
  const path = request.url!.replace(/\?.*/, '')
  const session = { 'set-cookie': 'petalbook_session=one; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax' }
  const say = (status: number, value: object, headers = {}) => response.writeHead(status, { 'content-type': 'application/json', 'petalbook-api': '1', ...headers }).end(JSON.stringify(value))
  request.resume()
  if (path === '/api/app/signin') return void say(200, { secret: 'pbs_1', attempt: 'a' })
  if (path === '/api/login') return void say(200, {}, session)
  if (path === '/api/app/signin/finish') return void say(200, { device: { id: 'device' }, access_token: 'pba_1', refresh_token: 'pbr_1', expires_in: 3_600, token_type: 'Bearer' })
  if (path === '/api/session') return void say(200, { mode: 'accounts', user: request.headers.cookie?.includes('petalbook_session=one') ? { id: 'person' } : null, setup: false, hold: null, methods: { password: true }, token: null, defaultLanguage: 'en-US' })
  if (path === '/api/logout' || path === '/oauth/revoke') return void say(200, {}, { 'set-cookie': 'petalbook_session=; Path=/; Max-Age=0' })
  say(404, { error: 'not_found' })
})

// Its one page, once there is something on it.
async function accountPage(): Promise<Page> {
  const at = `http://127.0.0.1:${(front.address() as AddressInfo).port}/`
  let found: Page | undefined
  await until(
    async () => {
      await running?.close().catch(() => {})
      running = await chromium.connectOverCDP(`http://127.0.0.1:${debugging}`, { timeout: 5_000 }).catch(() => undefined)
      found = running?.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith(at))
      return found !== undefined
    },
    'the page of the account',
    90_000,
  )
  return found!
}
const isDrawn = (page: Page) => page.waitForFunction(() => Boolean(document.getElementById('root')?.innerText.trim()), undefined, { polling: 100 })
async function leave(): Promise<void> {
  await (await accountPage()).close().catch(() => {})
  await gone()
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const trialNow = () => [record().trial?.version, record().trial?.starts]
// The engine of this computer's pages.
const engines = () =>
  readdirSync('/proc').filter((n) => {
    try {
      return /^\d+$/.test(n) && readFileSync(`/proc/${n}/cmdline`, 'utf8').includes(`serve\0--data\0${data}\0`)
    } catch {
      return false
    }
  })

test('with an account: its page alone does not prove a version whose engine does not start', { skip, timeout: 3_600_000 }, async () => {
  if (pids().length > 0) await quit()
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve))
  await bundle({ server: `http://127.0.0.1:${(front.address() as AddressInfo).port}`, build: 'release', out: join(appRoot, 'dist'), updates: { address, keys: [publicHalf(privateKey)], trial: true } })
  rmSync(unpacked, { recursive: true, force: true })
  list.releases = []
  data = join(dir, 'data-account')
  app = join(dir, 'With an account.AppImage')
  pack('0.2.0')
  copyFileSync(join(served, name('0.2.0')), app)
  chmodSync(app, 0o755)
  pack('0.2.1', broken)
  // Its interface draws nothing.
  pack('0.2.2', (unpacked) => writeFileSync(join(unpacked, 'resources', 'web', 'index.html'), '<!doctype html><title>PetalBook</title><div id="root"></div>'))
  pack('0.2.3')

  start()
  let page = await accountPage()
  await isDrawn(page)
  // An ordinary start needs no engine for it.
  await wait(3_000)
  assert.deepEqual(engines(), [])
  publish('0.2.1')
  await ready(page, '0.2.1')
  await leave()

  start()
  page = await accountPage()
  await isDrawn(page)
  // Longer than a version needs to be there to have started.
  await wait(20_000)
  assert.deepEqual(trialNow(), ['0.2.1', 1])
  // The person sees nothing of it.
  assert.equal((await state(page)).version, '0.2.1')
  await leave()
  assert.deepEqual(trialNow(), ['0.2.1', 1])
  start()
  await until(() => readFileSync(app).equals(readFileSync(join(served, name('0.2.0')))), 'the file of before', 90_000)
  page = await accountPage()
  assert.deepEqual([(await state(page)).version, (await state(page)).returnedFrom], ['0.2.0', '0.2.1'])
})

test('with an account: a version whose page stays empty gives way', { skip, timeout: 900_000 }, async () => {
  publish('0.2.2')
  await ready(await accountPage(), '0.2.2')
  await leave()
  start()
  await accountPage()
  await wait(70_000)
  assert.deepEqual(trialNow(), ['0.2.2', 1])
  await leave()
  assert.deepEqual(trialNow(), ['0.2.2', 1])
  start()
  await until(() => readFileSync(app).equals(readFileSync(join(served, name('0.2.0')))), 'the file of before', 150_000)
  assert.equal((await state(await accountPage())).returnedFrom, '0.2.2')
})

test('with an account: quitting, signing out and a server that does not answer are no failures; then it has started', { skip, timeout: 900_000 }, async () => {
  publish('0.2.3')
  await ready(await accountPage(), '0.2.3')
  await leave()

  // The page waits for the server. After some seconds it says so, which is not the page:
  // longer than a version needs to be there to have started passes. (Later the web shows
  // the sign-in page without the server's answer, and that would be.)
  server = 'silent'
  start()
  await (await accountPage()).waitForSelector('[data-connection="loading"]')
  await wait(14_000)
  // The engine of this computer's pages is started as soon as the page counts as there.
  assert.deepEqual(engines(), [])
  assert.deepEqual(trialNow(), ['0.2.3', 1])
  await leave()
  assert.deepEqual(trialNow(), ['0.2.3', 0])

  server = 'away'
  front.closeAllConnections()
  start()
  await isDrawn(await accountPage())
  await leave()
  assert.deepEqual(trialNow(), ['0.2.3', 0])

  server = 'there'
  start()
  const page = await accountPage()
  await isDrawn(page)
  const shell = (name: string, value?: object) => page.evaluate(([name, value]) => (window as any).petalbookShell.call(name, value), [name, value] as const)
  await shell('account.signIn', {})
  await page.evaluate(() => fetch('/api/login', { method: 'POST', body: '{}' }))
  await shell('signin.finish')
  await shell('account.signOut', { keep: false })
  await until(() => record().trial === undefined, 'the trial over', 60_000)
  assert.equal(record().returnedFrom, undefined)
  // It took this computer's engine, which is not the person's use of its pages.
  assert.equal(engines().length, 1)
  const places = (await (await accountPage()).evaluate(() => (window as any).petalbookShell.call('places.list'))) as { id: string; used: boolean }[]
  assert.equal(places.find((p) => p.id === 'local')!.used, false)
  await leave()
  assert.deepEqual(engines(), [])

  start()
  await isDrawn(await accountPage())
  await wait(3_000)
  assert.deepEqual(engines(), [])
  await leave()
})
