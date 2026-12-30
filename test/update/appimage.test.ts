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
const data = join(dir, 'data')
const home = join(dir, 'home')
const app = join(dir, 'My PetalBook.AppImage')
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
  if (!existsSync(unpacked)) builder(version, ['dir'])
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

before(async () => {
  if (skip) return
  for (const d of [served, home]) mkdirSync(d)
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  const address = `http://localhost:${(http.address() as AddressInfo).port}`
  await bundle({ server: null, out: join(appRoot, 'dist'), updates: { address, keys: [publicHalf(privateKey)], trial: true } })
  pack('0.1.0')
  copyFileSync(join(served, name('0.1.0')), app)
  chmodSync(app, 0o755)
  pack('0.1.1')
  // Starts out of sight, and not in earnest.
  const instead = (does: string) => (unpacked: string) => {
    const engine = join(unpacked, 'resources', 'engine', 'petalbook-engine')
    renameSync(engine, `${engine}-real`)
    writeFileSync(engine, `#!/bin/sh\ncase "$*" in */updates/trial*) exec "$0-real" "$@";; esac\n${does}\n`, { mode: 0o755 })
  }
  const broken = instead(`echo 'error: broken' >&2\nexit 1`)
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
  await running?.close().catch(() => {})
  for (const pid of pids()) process.kill(pid, 'SIGKILL')
  http.closeAllConnections()
  http.close()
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
