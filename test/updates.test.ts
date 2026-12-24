// The updater against a server on this computer, with keys made here.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, type KeyObject, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { bundle, developmentMark } from '../scripts/bundle.ts'
import { packagesIn, publicHalf, signList, withoutRelease, withRelease } from '../scripts/updateList.ts'
import { updateSource } from '../scripts/updateSource.ts'
import { updateItems } from '../src/main/menu.ts'
import { AppImage, appImageFile, type Installer, Nsis, NotNow, startAfter, trialStart } from '../src/main/updates/install.ts'
import { choose, compareVersions, type List, type Package, readList, Refused } from '../src/main/updates/list.ts'
import { type AutoUpdater, Squirrel } from '../src/main/updates/squirrel.ts'
import { begin, type Kept, loadRecord, saveRecord } from '../src/main/updates/state.ts'
import { goBack, periods, Updates, type UpdatesOptions } from '../src/main/updates/updates.ts'
import type { UpdateState } from '../src/shared/updates.ts'
import { ManualClock } from './clock.ts'

const pair = () => generateKeyPairSync('ed25519').privateKey
const key = pair()
const sha = (data: Buffer) => createHash('sha512').update(data).digest('hex')
const linux = { os: 'linux', arch: 'x64', system: '6.8' } as const
const pack = (name: string, data: Buffer, over: Partial<Package> = {}): Package => ({ os: 'linux', arch: 'x64', name, size: data.length, sha512: sha(data), ...over })

function folderFor(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'pb-up-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

type Answer = (request: IncomingMessage, response: ServerResponse) => void

async function server(t: TestContext) {
  const files = new Map<string, Buffer | Answer>()
  const seen: { path: string; range: string | undefined }[] = []
  const http = createServer((request, response) => {
    const path = request.url!.slice(1)
    seen.push({ path, range: request.headers.range })
    const found = files.get(path)
    if (!found) return response.writeHead(404).end()
    if (typeof found === 'function') return found(request, response)
    ranged(found)(request, response)
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  t.after(() => (http.closeAllConnections(), http.close()))
  const publish = (serial: number, releases: [string, Package[]][], by: KeyObject = key) =>
    files.set('updates.json', Buffer.from(signList({ v: 1, serial, releases: releases.map(([version, packages]) => ({ version, date: '2027-01-01', packages })) }, by)))
  return { files, seen, publish, address: `http://127.0.0.1:${(http.address() as AddressInfo).port}` }
}

const ranged =
  (data: Buffer): Answer =>
  (request, response) => {
    const from = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? '')?.[1] ?? 0)
    if (from) response.writeHead(206, { 'content-range': `bytes ${from}-${data.length - 1}/${data.length}`, 'content-length': data.length - from })
    else response.writeHead(200, { 'content-length': data.length })
    response.end(data.subarray(from))
  }

// Sends a part and breaks the connection.
const broken =
  (data: Buffer, sent: number): Answer =>
  (_request, response) => {
    response.writeHead(200, { 'content-length': data.length })
    response.write(data.subarray(0, sent), () => setTimeout(() => response.destroy(), 50))
  }

class Fake implements Installer {
  readonly extension = 'exe'
  readonly done: string[] = []
  works = true
  failPrepare: Error | null = null
  async prepare(next: Kept) {
    if (this.failPrepare) throw this.failPrepare
    this.done.push(`prepare ${readFileSync(next.file).length}`)
  }
  async current() {
    return null
  }
  async install(_next: Kept, restart: boolean) {
    this.done.push(`install${restart ? ' and start' : ''}`)
    return this.works
  }
  async back() {
    this.done.push('back')
    return true
  }
  forget() {}
}

function updater(folder: string, address: string, over: Partial<UpdatesOptions> = {}) {
  const installer = new Fake()
  const states: UpdateState[] = []
  const clock = new ManualClock()
  const options: UpdatesOptions = {
    folder,
    running: '1.0.0',
    target: linux,
    address,
    keys: [publicHalf(key)],
    fetch,
    installer,
    metered: async () => false,
    changed: (state) => void states.push(state),
    clock,
    now: () => 42,
    ...over,
  }
  const updates = new Updates(options)
  return { updates, installer, states, clock, look: async () => (await updates.check(), await updates.settled(), updates.state()) }
}

const old = randomBytes(1000)
const next = randomBytes(300_000)

test('versions, and which release is taken', () => {
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0)
  assert.equal(compareVersions('14', '14.0'), 0)
  const a = pack('a', next)
  const list: List = {
    v: 1,
    serial: 1,
    releases: [
      { version: '1.1.0', date: '', packages: [a] },
      { version: '1.3.0', date: '', packages: [{ ...a, system: '7' }] },
      { version: '1.2.0', date: '', packages: [{ ...a, arch: 'arm64' }] },
      { version: '0.9.0', date: '', packages: [a] },
    ],
  }
  assert.equal(choose(list, '1.0.0', linux)?.version, '1.1.0')
  assert.equal(choose(list, '1.0.0', { ...linux, system: '7.1' })?.version, '1.3.0')
  assert.equal(choose(list, '1.0.0', linux, ['1.1.0']), null)
  assert.equal(choose(list, '1.1.0', linux), null)
})

test('a list is believed only with a signature of a known key over exactly its text', () => {
  const list: List = { v: 1, serial: 3, releases: [{ version: '1.1.0', date: 'x', packages: [pack('a.exe', next)] }] }
  const text = signList(list, key)
  const known = [publicHalf(key)]
  assert.deepEqual(readList(text, known), list)
  assert.deepEqual(readList(text, [publicHalf(pair()), ...known]), list)
  const refused = (value: string, keys = known) => assert.throws(() => readList(value, keys), Refused)
  refused(text, [publicHalf(pair())])
  refused(text, [])
  refused(text.replace('1.1.0', '1.2.0'))
  refused(text.slice(0, -20))
  refused('{}')
  refused('null')
  refused(JSON.stringify({ ...JSON.parse(text), signatures: [] }))
  // Signed, and still not taken: names that leave the address, wrong forms.
  const odd = (over: object) => signList({ ...list, releases: [{ ...list.releases[0]!, packages: [{ ...list.releases[0]!.packages[0]!, ...over }] }] }, key)
  for (const name of ['../a', 'a/b', '.a', 'a?b', '', 'https://x.example/a']) refused(odd({ name }))
  refused(odd({ size: 0 }))
  refused(odd({ sha512: 'aa' }))
  refused(signList({ ...list, v: 2 } as unknown as List, key))
  refused(signList({ ...list, serial: 0 }, key))
  refused(signList({ ...list, releases: [{ ...list.releases[0]!, version: '1.1' }] }, key))
})

test('a good version is fetched with its way back, and installed when the app ends', async (t) => {
  const dir = folderFor(t)
  const s = await server(t)
  s.files.set('new.exe', next)
  s.files.set('old.exe', old)
  s.publish(5, [['1.1.0', [pack('new.exe', next)]], ['1.0.0', [pack('old.exe', old)]]])
  const u = updater(dir, s.address)
  assert.deepEqual(await u.look(), { mode: 'self', step: 'ready', version: '1.0.0', next: '1.1.0', progress: null, checkedAt: 42, problem: null, metered: false, returnedFrom: null })
  const steps = u.states.map((x) => x.step).filter((x, i, all) => x !== all[i - 1])
  assert.deepEqual(steps, ['checking', 'downloading', 'ready'])
  assert.equal(await u.updates.end(false), true)
  assert.deepEqual(u.installer.done, ['prepare 300000', 'install'])
  const { trial } = loadRecord(dir)
  assert.equal(trial?.version, '1.1.0')
  assert.equal(trial?.from, '1.0.0')
  assert.deepEqual(readFileSync(trial!.previous!.file), old)
})

test('nothing new, a lower version and the running one: nothing is fetched', async (t) => {
  const s = await server(t)
  s.publish(5, [['1.0.0', [pack('a', next)]], ['0.9.0', [pack('b', next)]]])
  const u = updater(folderFor(t), s.address)
  assert.equal((await u.look()).step, 'none')
  assert.deepEqual(s.seen.map((x) => x.path), ['updates.json'])
  assert.equal(await u.updates.end(true), false)
  assert.deepEqual(u.installer.done, [])
})

test('a wrongly signed list, an older one and a redirect are refused; what is ready stays', async (t) => {
  const dir = folderFor(t)
  const s = await server(t)
  s.files.set('new.exe', next)
  s.publish(5, [['1.1.0', [pack('new.exe', next)]]], pair())
  const u = updater(dir, s.address)
  assert.deepEqual([(await u.look()).step, u.updates.state().problem], ['none', 'refused'])
  assert.deepEqual(s.seen.map((x) => x.path), ['updates.json'])

  s.publish(5, [['1.1.0', [pack('new.exe', next)]]])
  assert.equal((await u.look()).step, 'ready')
  // A true list of earlier, sent again, also to the next run of the app.
  s.publish(4, [['1.0.5', [pack('new.exe', next)]]])
  assert.deepEqual([(await u.look()).next, u.updates.state().problem], ['1.1.0', 'refused'])
  const later = updater(dir, s.address)
  assert.deepEqual([(await later.look()).step, later.updates.state().problem], ['none', 'refused'])

  const elsewhere = await server(t)
  elsewhere.publish(9, [['1.9.0', [pack('new.exe', next)]]])
  s.files.set('updates.json', (_request, response) => void response.writeHead(302, { location: `${elsewhere.address}/updates.json` }).end())
  assert.equal((await u.look()).problem, 'offline')
  assert.deepEqual(elsewhere.seen, [])
})

test('a package that is not the one of the list is deleted and never handed on', async (t) => {
  const dir = folderFor(t)
  const s = await server(t)
  const forged = Buffer.from(next)
  forged[1000]! ^= 1
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  for (const wrong of [forged, Buffer.concat([next, old])]) {
    s.files.set('new.exe', wrong)
    const u = updater(dir, s.address)
    assert.deepEqual([(await u.look()).step, u.updates.state().problem], ['none', 'refused'])
    assert.deepEqual(u.installer.done, [])
    assert.deepEqual(readdirSync(dir).sort(), ['list.json', 'state.json'])
  }
  // Truncated by the server, which says so little.
  s.files.set('new.exe', next.subarray(0, 5000))
  const u = updater(dir, s.address)
  assert.deepEqual([(await u.look()).step, u.updates.state().problem], ['none', 'offline'])
  assert.deepEqual(u.installer.done, [])
})

test('an interrupted download goes on where it stopped, also in the next run', async (t) => {
  const dir = folderFor(t)
  const s = await server(t)
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  s.files.set('new.exe', broken(next, 120_000))
  const first = updater(dir, s.address)
  assert.deepEqual([(await first.look()).step, first.updates.state().problem], ['none', 'offline'])
  // Sooner than usual.
  assert.deepEqual(first.clock.pending(), [periods.retry])
  s.files.set('new.exe', next)
  const second = updater(dir, s.address)
  assert.equal((await second.look()).step, 'ready')
  assert.equal(s.seen.at(-1)?.range, 'bytes=120000-')

  // What is on the disk was damaged meanwhile: once more, from the start.
  const other = folderFor(t)
  writeFileSync(join(other, '1.1.0.exe.part'), randomBytes(100))
  writeFileSync(join(other, 'list.json'), readFileSync(join(dir, 'list.json')))
  assert.equal((await updater(other, s.address).look()).step, 'ready')
  assert.deepEqual(s.seen.slice(-2).map((x) => x.range), ['bytes=100-', undefined])

  // A server that knows no ranges sends it all.
  const third = folderFor(t)
  writeFileSync(join(third, '1.1.0.exe.part'), next.subarray(0, 100))
  writeFileSync(join(third, 'list.json'), readFileSync(join(dir, 'list.json')))
  s.files.set('new.exe', (_request, response) => void response.end(next))
  assert.equal((await updater(third, s.address).look()).step, 'ready')
})

test('leaving in the middle of a download ends it, and installs nothing', async (t) => {
  const s = await server(t)
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  s.files.set('new.exe', (_request, response) => void (response.writeHead(200), response.write(next.subarray(0, 10))))
  const u = updater(folderFor(t), s.address)
  await u.updates.check()
  assert.equal(u.updates.state().step, 'downloading')
  assert.equal(await u.updates.end(true), false)
  await u.updates.settled()
  assert.deepEqual(u.installer.done, [])
  assert.deepEqual(u.clock.pending(), [])
})

test('only telling, and a metered connection', async (t) => {
  const s = await server(t)
  s.files.set('new.exe', next)
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  const tells = updater(folderFor(t), s.address, { installer: null })
  assert.deepEqual([(await tells.look()).step, tells.updates.state().mode, tells.updates.state().metered], ['available', 'tell', false])
  await tells.updates.download()
  assert.deepEqual(s.seen.map((x) => x.path), ['updates.json'])
  assert.deepEqual(updateItems(tells.updates.state()), { updateRestart: false, updateDownload: false, updateGet: true })

  const u = updater(folderFor(t), s.address, { metered: async () => true })
  assert.deepEqual([(await u.look()).step, u.updates.state().metered], ['available', true])
  assert.deepEqual(updateItems(u.updates.state()), { updateRestart: false, updateDownload: true, updateGet: false })
  await u.updates.download()
  assert.equal(u.updates.state().step, 'ready')
  assert.deepEqual(updateItems(u.updates.state()), { updateRestart: true, updateDownload: false, updateGet: false })
})

test('a release that was taken out is not installed; a newer one takes its place', async (t) => {
  const dir = folderFor(t)
  const s = await server(t)
  const newer = randomBytes(2000)
  s.files.set('new.exe', next)
  s.files.set('newer.exe', newer)
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  const u = updater(dir, s.address)
  assert.equal((await u.look()).step, 'ready')
  s.publish(2, [])
  assert.equal((await u.look()).step, 'none')
  assert.equal(existsSync(join(dir, '1.1.0.exe')), true)
  s.publish(3, [['1.1.0', [pack('new.exe', next)]], ['1.2.0', [pack('newer.exe', newer)]]])
  assert.equal((await u.look()).next, '1.2.0')
  assert.equal(existsSync(join(dir, '1.1.0.exe')), false)
})

test('looks: soon after the start, every few hours, and later and later after failures', async (t) => {
  const s = await server(t)
  const u = updater(folderFor(t), s.address)
  u.updates.start()
  assert.deepEqual(u.clock.pending(), [periods.first])
  for (const wait of [1, 2, 4, 8, 16, 24, 24]) {
    await u.look()
    assert.deepEqual(u.clock.pending(), [wait * periods.retry])
  }
  s.publish(1, [])
  await u.look()
  assert.deepEqual(u.clock.pending(), [periods.usual])
})

test('a version that cannot be got ready twice is left out, unless it was only a bad moment', async (t) => {
  const s = await server(t)
  s.files.set('new.exe', next)
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  const dir = folderFor(t)
  const u = updater(dir, s.address)
  u.installer.failPrepare = new NotNow('busy')
  for (let i = 0; i < 4; i++) assert.equal((await u.look()).problem, 'failed')
  assert.deepEqual(loadRecord(dir).left, [])
  u.installer.failPrepare = new Error('does not start')
  await u.look()
  await u.look()
  assert.deepEqual(loadRecord(dir).left, ['1.1.0'])
  assert.equal((await u.look()).step, 'none')
})

test('two starts that fail bring the version before back, which does not offer it again', async (t) => {
  const s = await server(t)
  s.files.set('new.exe', next)
  s.files.set('old.exe', old)
  const both: [string, Package[]][] = [['1.1.0', [pack('new.exe', next)]], ['1.0.0', [pack('old.exe', old)]]]
  s.publish(1, both)
  const dir = folderFor(t)
  const first = updater(dir, s.address)
  await first.look()
  await first.updates.end(true)

  const start = (running: string) => {
    const record = loadRecord(dir)
    const say = begin(record, running)
    saveRecord(dir, record)
    return { say, record }
  }
  assert.equal(start('1.1.0').say, 'go')
  assert.equal(start('1.1.0').say, 'go')
  const third = start('1.1.0')
  assert.equal(third.say, 'back')
  const installer = new Fake()
  assert.equal(await goBack(dir, third.record, installer), true)
  assert.deepEqual(installer.done, ['back'])

  assert.equal(start('1.0.0').say, 'go')
  const again = updater(dir, s.address)
  assert.deepEqual([(await again.look()).step, again.updates.state().returnedFrom], ['none', '1.1.0'])
  s.files.set('newest.exe', next)
  s.publish(2, [...both, ['1.1.1', [pack('newest.exe', next)]]])
  assert.equal((await again.look()).next, '1.1.1')
})

test('a second start that fails while the app runs goes back at once; quitting early is no failure', async (t) => {
  const dir = folderFor(t)
  const kept = join(dir, 'running.exe')
  const trial = (starts: number) => {
    writeFileSync(kept, old)
    saveRecord(dir, { v: 1, serial: 1, left: [], failures: {}, trial: { version: '1.1.0', from: '1.0.0', starts, backs: 0, previous: { file: kept, sha512: sha(old) } } })
  }
  const run = () => updater(dir, 'http://127.0.0.1:1', { running: '1.1.0' })
  trial(1)
  assert.equal(run().updates.failed(), false)
  trial(2)
  const u = run()
  assert.equal(u.updates.failed(), true)
  assert.equal(await u.updates.back(), true)
  assert.deepEqual(u.installer.done, ['back'])

  // Changed since: not run.
  trial(2)
  writeFileSync(kept, next)
  const changed = run()
  assert.equal(await changed.updates.back(), false)
  assert.deepEqual(changed.installer.done, [])

  trial(1)
  const quits = run()
  quits.updates.started()
  await quits.updates.end(false)
  assert.equal(loadRecord(dir).trial?.starts, 0)

  trial(1)
  const stays = run()
  stays.updates.started()
  stays.clock.advance(periods.sure)
  assert.equal(loadRecord(dir).trial, undefined)
  assert.equal(existsSync(kept), false)
})

test('while the running version is on trial nothing touches its way back', async (t) => {
  const dir = folderFor(t)
  const s = await server(t)
  s.files.set('new.exe', next)
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  const file = join(dir, 'running.exe')
  writeFileSync(file, old)
  saveRecord(dir, { v: 1, serial: 0, left: [], failures: {}, trial: { version: '1.0.0', from: '0.9.0', starts: 1, backs: 0, previous: { file, sha512: sha(old) } } })
  const u = updater(dir, s.address)
  assert.equal((await u.look()).step, 'none')
  assert.deepEqual(readFileSync(file), old)
  u.updates.started()
  u.clock.advance(periods.sure)
  assert.equal((await u.look()).step, 'ready')
})

test('a way back that is not there, or does not work, is not tried for ever', () => {
  const record = loadRecord('/nowhere')
  record.trial = { version: '1.1.0', from: '1.0.0', starts: 2, backs: 0 }
  assert.equal(begin(record, '1.1.0'), 'go')
  record.trial = { ...record.trial, previous: { file: 'x', sha512: 'y' }, backs: 2 }
  assert.equal(begin(record, '1.1.0'), 'go')
})

test('an installation that does not take place three times is left out', () => {
  const record = loadRecord('/nowhere')
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(record.left, [])
    record.trial = { version: '1.1.0', from: '1.0.0', starts: 0, backs: 0 }
    begin(record, '1.0.0')
  }
  assert.deepEqual(record.left, ['1.1.0'])
})

const unix = { skip: process.platform === 'win32' }

// A program that behaves as the app does with --smoke-test.
const program = (says: string) => `#!/bin/sh\nfor a in "$@"; do case "$a" in --data-root=*) echo '${says}' > "\${a#--data-root=}/smoke.json";; esac; done\n`

test('an AppImage: tried first, then in the place of the old file under its name, and back', unix, async (t) => {
  const dir = folderFor(t)
  const store = join(dir, 'updates')
  mkdirSync(store)
  const file = join(dir, 'My App 1.0.0.AppImage')
  writeFileSync(file, 'old', { mode: 0o755 })
  const started: string[] = []
  const make = () => new AppImage(file, (f) => void started.push(f), trialStart(store, process.env))
  const put = (text: string): Kept => {
    writeFileSync(join(store, 'new.AppImage'), text)
    return { file: join(store, 'new.AppImage'), sha512: sha(Buffer.from(text)) }
  }
  const good = put(program('{"ok":true}'))
  const image = make()
  const kept = await image.current(store)
  await image.prepare(good)
  assert.equal(readFileSync(file, 'utf8'), 'old')
  assert.equal(await image.install(good, true), true)
  assert.match(readFileSync(file, 'utf8'), /smoke/)
  assert.deepEqual(started, [file])
  assert.equal(await image.back({ file: kept, sha512: sha(Buffer.from('old')) }), true)
  assert.equal(readFileSync(file, 'utf8'), 'old')

  await assert.rejects(make().prepare(put(program('{"ok":false}'))), /does not start/)
  assert.deepEqual(readdirSync(dir).sort(), ['My App 1.0.0.AppImage', 'updates'])

  // The file was replaced by hand after the version was ready.
  const late = make()
  const again = put(program('{"ok":true}'))
  await late.prepare(again)
  rmSync(file)
  writeFileSync(file, 'by hand')
  assert.equal(await late.install(again, false), false)
  assert.equal(readFileSync(file, 'utf8'), 'by hand')
})

test('a trial start that hangs is ended, and says nothing against the version', unix, async (t) => {
  const dir = folderFor(t)
  const file = join(dir, 'hangs')
  writeFileSync(file, '#!/bin/sh\nsleep 60\n')
  chmodSync(file, 0o755)
  await assert.rejects(trialStart(dir, process.env, 200)(file), NotNow)
})

test('an AppImage starts again when the process has ended, with its arguments and nothing of the old mount', unix, async (t) => {
  const dir = folderFor(t)
  const file = join(dir, 'My app')
  const out = join(dir, 'out')
  writeFileSync(file, `#!/bin/sh\necho "$APPDIR|$XDG_DATA_DIRS|$1|$2" > '${out}.tmp'; mv '${out}.tmp' '${out}'\n`, { mode: 0o755 })
  const old = spawn('sleep', ['60'])
  startAfter(file, ['--a=b c', 'd'], { PATH: process.env['PATH'], APPDIR: '/tmp/.mount_x', XDG_DATA_DIRS: '/tmp/.mount_x/share:/usr/share' }, old.pid!)
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(existsSync(out), false)
  old.kill()
  while (!existsSync(out)) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(readFileSync(out, 'utf8'), '|/usr/share|--a=b c|d\n')
})

test('an AppImage is known by its mount, not by an inherited variable', unix, (t) => {
  const file = join(folderFor(t), 'a.AppImage')
  writeFileSync(file, '')
  assert.equal(appImageFile({ APPIMAGE: file, APPDIR: '/tmp/.mount_a' }, '/tmp/.mount_a/petalbook'), file)
  assert.equal(appImageFile({ APPIMAGE: file, APPDIR: '/tmp/.mount_a' }, '/opt/PetalBook/petalbook'), null)
  assert.equal(appImageFile({ APPIMAGE: file, APPDIR: '/tmp/.mount_a' }, '/tmp/.mount_ab/petalbook'), null)
  assert.equal(appImageFile({}, '/opt/PetalBook/petalbook'), null)
})

test('Windows: the checked installer runs silently, and the copy of the old one is the way back', async (t) => {
  const dir = folderFor(t)
  const ran: string[][] = []
  const nsis = new Nsis(dir, async (file, args) => (ran.push([file, ...args]), true))
  const file = join(dir, 'new.exe')
  writeFileSync(file, next)
  assert.equal(await nsis.current(dir), null)
  mkdirSync(join(dir, 'petalbook-desktop-updater'))
  writeFileSync(join(dir, 'petalbook-desktop-updater', 'installer.exe'), old)
  assert.deepEqual(readFileSync((await nsis.current(dir))!), old)
  await nsis.install({ file, sha512: sha(next) }, false)
  await nsis.install({ file, sha512: sha(next) }, true)
  assert.deepEqual(ran, [[file, '/S', '--updated'], [file, '/S', '--updated', '--force-run']])
  assert.equal(await nsis.install({ file, sha512: sha(old) }, true), false)
  assert.equal(ran.length, 2)
  // The folder of the copy is the one the installer writes.
  assert.match(readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8'), /petalbook-desktop-updater/)
})

test('macOS: Squirrel gets the checked zip from this computer, and nobody else does', async (t) => {
  const dir = folderFor(t)
  const file = join(dir, 'new.zip')
  writeFileSync(file, next)
  const heard = new Map<string, (...args: never[]) => void>()
  let feed = ''
  let got: Buffer | undefined
  const events: string[] = []
  const updater: AutoUpdater = {
    setFeedURL: ({ url }) => (feed = url),
    checkForUpdates: () =>
      void (async () => {
        assert.equal((await fetch(new URL('/', feed))).status, 404)
        const { url } = (await (await fetch(feed)).json()) as { url: string }
        got = Buffer.from(await (await fetch(url)).arrayBuffer())
        heard.get('update-downloaded')?.()
      })(),
    quitAndInstall: () => void events.push('quit and install'),
    once: (event, listener) => heard.set(event, listener),
    removeListener: (event) => heard.delete(event),
  }
  const squirrel = new Squirrel(updater)
  await squirrel.prepare({ file, sha512: sha(next) })
  assert.deepEqual(got, next)
  assert.equal(heard.size, 0)
  await assert.rejects(fetch(feed))
  await squirrel.install({ file, sha512: sha(next) }, false)
  assert.deepEqual(events, [])
  await squirrel.install({ file, sha512: sha(next) }, true)
  assert.deepEqual(events, ['quit and install'])
  await assert.rejects(squirrel.prepare({ file, sha512: sha(old) }), /changed/)
  updater.checkForUpdates = () => void heard.get('error')?.(new Error('Code signature did not pass validation') as never)
  await assert.rejects(squirrel.prepare({ file, sha512: sha(next) }), /signature/)
})

test('macOS: the system installs by itself, so the trial begins when it is ready', async (t) => {
  const dir = folderFor(t)
  const s = await server(t)
  s.files.set('new.zip', next)
  s.publish(1, [['1.1.0', [pack('new.zip', next)]]])
  const installer = Object.assign(new Fake(), { extension: 'zip', byItself: true as const })
  const u = updater(dir, s.address, { installer })
  assert.equal((await u.look()).step, 'ready')
  assert.equal(loadRecord(dir).trial?.version, '1.1.0')
  const after = updater(dir, s.address, { installer, running: '1.1.0' })
  const record = loadRecord(dir)
  assert.equal(begin(record, '1.1.0'), 'go')
  after.updates.started()
  after.clock.advance(periods.sure)
  // Kept for the way back from the next one.
  assert.deepEqual(readFileSync(join(dir, 'running.zip')), next)
})

test('where updates come from: https, or this computer for a development build', async (t) => {
  const dir = folderFor(t)
  const file = join(dir, 'updates.json')
  const keys = [publicHalf(key)]
  const from = (value: unknown) => (writeFileSync(file, JSON.stringify(value)), updateSource({}, file))
  assert.equal(updateSource({}, fileURLToPath(new URL('../build/updates.json', import.meta.url)))?.trial ?? null, null)
  assert.equal(from({ address: null, keys: [] }), null)
  assert.deepEqual(from({ address: 'https://updates.example/desktop', keys }), { address: 'https://updates.example/desktop', keys, trial: false })
  for (const address of ['http://updates.example', 'http://localhost:1', 'https://localhost', 'https://u:p@updates.example', 'https://updates.example/', 'https://updates.example/?a', 'x'])
    assert.throws(() => from({ address, keys }), address)
  assert.throws(() => from({ address: 'https://updates.example', keys: [] }), /no key/)
  assert.throws(() => from({ address: 'https://updates.example', keys: ['AAAA'] }), /32 bytes/)
  const trial = (address: string) => updateSource({ PETALBOOK_UPDATES: JSON.stringify({ address, keys }) }, file)
  assert.equal(trial('http://localhost:8000')?.trial, true)
  assert.throws(() => trial('https://updates.example'), /this computer only/)

  await bundle({ server: null, out: join(dir, 'trial'), updates: trial('http://localhost:8000') })
  assert.ok(readFileSync(join(dir, 'trial', 'main.cjs'), 'utf8').includes(developmentMark))
  await bundle({ server: null, out: join(dir, 'none') })
  assert.ok(!readFileSync(join(dir, 'none', 'main.cjs'), 'utf8').includes('localhost:8000'))
})

test('the list as the script makes it', (t) => {
  const dir = folderFor(t)
  for (const name of ['PetalBook-1.1.0-linux-x86_64.AppImage', 'PetalBook-1.1.0-linux-amd64.deb', 'PetalBook-1.1.0-mac-arm64.zip', 'PetalBook-1.1.0-mac-arm64.dmg', 'PetalBook-1.1.0-win-x64.exe', 'PetalBook-1.0.0-win-x64.exe'])
    writeFileSync(join(dir, name), name)
  const packages = packagesIn(dir, '1.1.0', '13.0')
  assert.deepEqual(packages.map((p) => [p.os, p.arch, p.system]).sort(), [['linux', 'x64', undefined], ['mac', 'arm64', '13.0'], ['win', 'x64', undefined]])
  const one = withRelease(null, { version: '1.1.0', date: '2027-01-01', packages })
  const two = withRelease(one, { version: '1.2.0', date: '2027-01-02', packages })
  assert.deepEqual([two.serial, two.releases.map((r) => r.version)], [2, ['1.2.0', '1.1.0']])
  assert.throws(() => withRelease(two, two.releases[0]!), /already/)
  assert.throws(() => withRelease(two, { version: '1.3.0', date: '', packages: [] }), /no packages/)
  const three = withoutRelease(two, '1.2.0')
  assert.deepEqual([three.serial, three.releases.length], [3, 1])
  assert.deepEqual(readList(signList(three, key), [publicHalf(key)]), three)
})
