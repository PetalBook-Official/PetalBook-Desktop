// The updater against a server on this computer, with keys made here.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, type KeyObject, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { bundle, developmentMark } from '../scripts/bundle.ts'
import { packagesIn, publicHalf, signList, withoutRelease, withRelease } from '../scripts/updateList.ts'
import { sourceFor, updateSource } from '../scripts/updateSource.ts'
import { updateItems } from '../src/main/menu.ts'
import { enginePaths } from '../src/main/engineEnv.ts'
import { AppImage, appImageFile, forAllUsers, givesWay, type Installer, Nsis, NotNow, startAfter, trialStart } from '../src/main/updates/install.ts'
import { archHere, type Channel, choose, compareVersions, isVersion, type List, maxSerial, type Package, readList, Refused } from '../src/main/updates/list.ts'
import { type AutoUpdater, Squirrel } from '../src/main/updates/squirrel.ts'
import { begin, type Kept, loadRecord, saveRecord } from '../src/main/updates/state.ts'
import { limits } from '../src/main/updates/fetch.ts'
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
  const publish = (serial: number, releases: [string, Package[]][], by: KeyObject = key, channel: Channel = 'stable') =>
    files.set('updates.json', Buffer.from(signList({ v: 1, channel, serial, releases: releases.map(([version, packages]) => ({ version, date: '2027-01-01', packages })) }, by)))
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
  async install(_next: Kept, restart: () => boolean) {
    this.done.push(`install${restart() ? ' and start' : ''}`)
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
  // A candidate comes before its version, and is for candidates only.
  const ordered = ['1.1.9', '1.2.0-rc.2', '1.2.0-rc.10', '1.2.0', '1.2.1-rc.1']
  assert.deepEqual(ordered.toReversed().sort(compareVersions), ordered)
  assert.equal(compareVersions('1.2.0-rc.2', '1.2.0-rc.2'), 0)
  for (const version of ['1.2.0', '1.2.0-rc.1']) assert.ok(isVersion(version))
  for (const version of ['1.2', '1.2.0-rc', '1.2.0-rc.0', '1.2.0-rc.01', '1.2.0-beta.1', '1.2.0-rc.1.2']) assert.ok(!isVersion(version), version)
  const a = pack('a', next)
  const list: List = {
    v: 1,
    channel: 'stable',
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
  const list: List = { v: 1, channel: 'stable', serial: 3, releases: [{ version: '1.1.0', date: 'x', packages: [pack('a.exe', next)] }] }
  const text = signList(list, key)
  const known = [publicHalf(key)]
  assert.deepEqual(readList(text, known, 'stable'), list)
  assert.deepEqual(readList(text, [publicHalf(pair()), ...known], 'stable'), list)
  const refused = (value: string, keys = known) => assert.throws(() => readList(value, keys, 'stable'), Refused)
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
  // With a number that high no later list would ever be taken.
  assert.equal(readList(signList({ ...list, serial: maxSerial }, key), known, 'stable').serial, maxSerial)
  refused(signList({ ...list, serial: maxSerial + 1 }, key))
  // Signed, but for the other channel, or for none.
  refused(signList({ ...list, channel: 'beta' }, key))
  assert.equal(readList(signList({ ...list, channel: 'beta' }, key), known, 'beta').channel, 'beta')
  refused(signList({ ...list, channel: undefined } as unknown as List, key))
  // A candidate has no place in the list of the others.
  refused(signList({ ...list, releases: [{ ...list.releases[0]!, version: '1.1.0-rc.1' }] }, key))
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
  assert.equal(await u.updates.end(() => false), true)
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
  assert.equal(await u.updates.end(() => true), false)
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

test('each channel has its own numbers: from a candidate to the version and back', async (t) => {
  const dir = folderFor(t)
  const s = await server(t)
  s.publish(40, [['1.2.0', [pack('a', next)]], ['1.2.0-rc.1', [pack('b', next)]]], key, 'beta')
  const candidate = updater(dir, s.address, { running: '1.2.0-rc.1', installer: null })
  assert.deepEqual([(await candidate.look()).next, candidate.updates.state().problem], ['1.2.0', null])
  s.publish(7, [['1.2.1', [pack('a', next)]], ['1.2.0', [pack('b', next)]]])
  const stable = updater(dir, s.address, { running: '1.2.0', installer: null })
  assert.deepEqual([(await stable.look()).next, stable.updates.state().problem], ['1.2.1', null])
  // Neither forgets its own, also when only the list still knows it.
  for (const lost of [false, true]) {
    if (lost) rmSync(join(dir, 'state.json'))
    s.publish(6, [['1.2.2', [pack('a', next)]]])
    assert.equal((await updater(dir, s.address, { running: '1.2.0', installer: null }).look()).problem, 'refused')
    s.publish(39, [['1.3.0-rc.1', [pack('a', next)]]], key, 'beta')
    assert.equal((await updater(dir, s.address, { running: '1.2.0-rc.1', installer: null }).look()).problem, 'refused')
  }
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
    assert.deepEqual(readdirSync(dir).sort(), ['list-stable.json', 'state.json'])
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
  writeFileSync(join(other, 'list-stable.json'), readFileSync(join(dir, 'list-stable.json')))
  assert.equal((await updater(other, s.address).look()).step, 'ready')
  assert.deepEqual(s.seen.slice(-2).map((x) => x.range), ['bytes=100-', undefined])

  // A server that knows no ranges sends it all.
  const third = folderFor(t)
  writeFileSync(join(third, '1.1.0.exe.part'), next.subarray(0, 100))
  writeFileSync(join(third, 'list-stable.json'), readFileSync(join(dir, 'list-stable.json')))
  s.files.set('new.exe', (_request, response) => void response.end(next))
  assert.equal((await updater(third, s.address).look()).step, 'ready')
})

// The release on GitHub beside our server, with this version's package.
async function twoSources(t: TestContext, version = '1.1.0') {
  const [ours, github] = [await server(t), await server(t)]
  const at = `o/r/releases/download/v${version}/new.exe`
  const names = [['1.1.0', [pack('new.exe', next)]]] as [string, Package[]][]
  ours.publish(1, names)
  ours.files.set('new.exe', next)
  github.publish(1, names)
  github.files.set('o/r/releases/latest/download/updates-stable.json', github.files.get('updates.json')!)
  github.files.set(at, next)
  return { ours, github, at, second: { address: `${github.address}/o/r/releases`, fetch } }
}

// Gives a little of what is left again and again.
const drip =
  (data: Buffer, each: number, every: number): Answer =>
  (request, response) => {
    let from = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? '')?.[1] ?? 0)
    response.writeHead(from ? 206 : 200, { 'content-length': data.length - from, ...(from ? { 'content-range': `bytes ${from}-${data.length - 1}/${data.length}` } : {}) })
    const timer = setInterval(() => {
      response.write(data.subarray(from, (from += each)))
      if (from >= data.length) response.end()
    }, every)
    response.on('close', () => clearInterval(timer))
  }

function within(t: TestContext, over: Partial<typeof limits>): void {
  const before = { ...limits }
  Object.assign(limits, over)
  t.after(() => Object.assign(limits, before))
}

test('a source that stays very slow: the second goes on where it stopped; one that is only a bit slow is kept', async (t) => {
  within(t, { slow: { every: 100, times: 4, bytes: 1_000 } })
  const { ours, github, at, second } = await twoSources(t)
  ours.files.set('new.exe', drip(next, 100, 30))
  const slow = updater(folderFor(t), ours.address, { second })
  assert.equal((await slow.look()).step, 'ready')
  const asked = github.seen.filter((s) => s.path === at)
  assert.equal(asked.length, 1)
  assert.match(asked[0]!.range!, /^bytes=[1-9]\d*-$/)
  assert.deepEqual(github.seen.map((s) => s.path), [at])

  ours.files.set('new.exe', drip(next, 15_000, 50))
  assert.equal((await updater(folderFor(t), ours.address, { second }).look()).step, 'ready')
  assert.equal(github.seen.length, 1)

  // Neither when there is nowhere else to go: it takes as long as it takes.
  within(t, { slow: { every: 20, times: 3, bytes: 1_000_000 } })
  assert.equal((await updater(folderFor(t), ours.address).look()).step, 'ready')
  // The second is given up as well. The next look begins with ours, and with what is there.
  ours.files.set('new.exe', drip(next, 15_000, 50))
  github.files.set(at, drip(next, 15_000, 50))
  const both = updater(folderFor(t), ours.address, { second })
  const given = await both.look()
  assert.deepEqual([given.step, given.problem], ['none', 'offline'])
  assert.deepEqual(both.clock.pending(), [periods.retry])
  assert.equal(github.seen.length, 2)
  ours.files.set('new.exe', next)
  assert.equal((await both.look()).step, 'ready')
  assert.match(ours.seen.at(-1)!.range!, /^bytes=[1-9]\d*-$/)
  assert.equal(github.seen.length, 2)
})

test('a package that is wrong at both is fetched from each once a day, or when there is a new list', async (t) => {
  const { ours, github, at, second } = await twoSources(t)
  const list = ours.files.get('updates.json')!
  ours.files.set('new.exe', Buffer.alloc(next.length))
  github.files.set(at, Buffer.alloc(next.length))
  let now = 1_000_000
  const a = updater(folderFor(t), ours.address, { second, now: () => now })
  const asked = () => [ours, github].map((s) => s.seen.filter((x) => x.path.endsWith('new.exe')).length)
  for (let n = 0; n < 4; n++) {
    const { step, problem } = await a.look()
    assert.deepEqual([step, problem, ...asked()], ['none', 'refused', 1, 1])
    now += 60 * 60_000
  }
  now += 24 * 60 * 60_000
  await a.look()
  assert.deepEqual(asked(), [2, 2])
  // The same package under a new number: it may have been put right.
  ours.publish(2, [['1.1.0', [pack('new.exe', next)]]])
  assert.notDeepEqual(ours.files.get('updates.json'), list)
  ours.files.set('new.exe', next)
  assert.equal((await a.look()).step, 'ready')
  assert.deepEqual(asked(), [3, 2])
})

test('what the second goes on with was wrong already: all of it once more from there', async (t) => {
  const { ours, github, at, second } = await twoSources(t)
  ours.files.set('new.exe', broken(Buffer.alloc(next.length), 120_000))
  assert.equal((await updater(folderFor(t), ours.address, { second }).look()).step, 'ready')
  assert.deepEqual(github.seen, [{ path: at, range: 'bytes=120000-' }, { path: at, range: undefined }])
})

test('the next look goes back to ours, unless ours has another package', async (t) => {
  const { ours, github, at, second } = await twoSources(t)
  const hangs: Answer = (_request, response) => void response.writeHead(200, { 'content-length': next.length }).write(next.subarray(0, 5_000))
  const until = async (is: () => boolean) => {
    for (const end = Date.now() + 5_000; !is(); await new Promise((r) => setTimeout(r, 10))) assert.ok(Date.now() < end)
  }
  ours.files.delete('new.exe')
  github.files.set(at, hangs)
  const a = updater(folderFor(t), ours.address, { second })
  await a.updates.check()
  await until(() => (a.updates.state().progress ?? 0) > 0)
  // The list of ours fails too: what comes from the second goes on.
  const list = ours.files.get('updates.json')!
  ours.files.delete('updates.json')
  await a.updates.check()
  assert.equal(github.seen.filter((s) => s.path === at).length, 1)
  assert.equal(a.updates.state().step, 'downloading')
  ours.files.set('updates.json', list).set('new.exe', next)
  assert.equal((await a.look()).step, 'ready')
  assert.deepEqual(ours.seen.at(-1), { path: 'new.exe', range: 'bytes=5000-' })
  assert.equal(github.seen.filter((s) => s.path === at).length, 1)
  assert.equal(a.updates.state().problem, null)

  ours.files.set('new.exe', Buffer.alloc(next.length))
  const b = updater(folderFor(t), ours.address, { second })
  await b.updates.check()
  await until(() => github.seen.filter((s) => s.path === at).length === 2)
  const asked = () => ours.seen.filter((s) => s.path === 'new.exe').length
  const before = asked()
  await b.updates.check()
  assert.equal(asked(), before)
  await b.updates.end(() => false)
})

test('an error of this computer is no reason to ask the second; leaving is none either', async (t) => {
  const { ours, github, second } = await twoSources(t)
  const dir = folderFor(t)
  const { updates } = updater(dir, ours.address, { second })
  mkdirSync(join(dir, '1.1.0.exe.part'))
  await updates.check()
  await updates.settled()
  assert.equal(updates.state().problem, 'failed')
  ours.files.set('new.exe', () => {})
  const other = updater(folderFor(t), ours.address, { second })
  await other.updates.check()
  await other.updates.end(() => false)
  await other.updates.settled()
  assert.deepEqual(github.seen, [])
})

test('the way back comes from the release of its own version', async (t) => {
  const { ours, github, second } = await twoSources(t)
  ours.publish(1, [['1.1.0', [pack('new.exe', next)]], ['1.0.0', [pack('old.exe', old)]]])
  github.files.set('o/r/releases/download/v1.0.0/old.exe', old)
  assert.equal((await updater(folderFor(t), ours.address, { second }).look()).step, 'ready')
  assert.deepEqual(github.seen.map((s) => s.path), ['o/r/releases/download/v1.0.0/old.exe'])
})

test('leaving in the middle of a download ends it, and installs nothing', async (t) => {
  const s = await server(t)
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  s.files.set('new.exe', (_request, response) => void (response.writeHead(200), response.write(next.subarray(0, 10))))
  const u = updater(folderFor(t), s.address)
  await u.updates.check()
  assert.equal(u.updates.state().step, 'downloading')
  assert.equal(await u.updates.end(() => true), false)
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
  await first.updates.end(() => true)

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
    saveRecord(dir, { v: 1, serials: { stable: 1 }, left: [], failures: {}, trial: { version: '1.1.0', from: '1.0.0', starts, backs: 0, previous: { file: kept, sha512: sha(old) } } })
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
  await quits.updates.end(() => false)
  assert.equal(loadRecord(dir).trial?.starts, 0)

  trial(1)
  const stays = run()
  stays.updates.started()
  stays.clock.advance(periods.sure)
  assert.equal(loadRecord(dir).trial, undefined)
  assert.equal(existsSync(kept), false)
})

test('Restart where the app says that it cannot start is a second start', async (t) => {
  const dir = folderFor(t)
  const kept = join(dir, 'running.exe')
  writeFileSync(kept, old)
  const trial = { version: '1.1.0', from: '1.0.0', starts: 1, backs: 0, previous: { file: kept, sha512: sha(old) } }
  saveRecord(dir, { v: 1, serials: { stable: 1 }, left: [], failures: {}, trial })
  const { updates } = updater(dir, 'http://127.0.0.1:1', { running: '1.1.0' })
  // Nothing has failed yet.
  updates.startedOver()
  assert.equal(loadRecord(dir).trial?.starts, 1)
  assert.equal(updates.failed(), false)
  updates.startedOver()
  assert.equal(loadRecord(dir).trial?.starts, 2)
  assert.equal(updates.failed(), true)
})

test('while the running version is on trial nothing touches its way back', async (t) => {
  const dir = folderFor(t)
  const s = await server(t)
  s.files.set('new.exe', next)
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  const file = join(dir, 'running.exe')
  writeFileSync(file, old)
  saveRecord(dir, { v: 1, serials: { stable: 0 }, left: [], failures: {}, trial: { version: '1.0.0', from: '0.9.0', starts: 1, backs: 0, previous: { file, sha512: sha(old) } } })
  const u = updater(dir, s.address)
  assert.equal((await u.look()).step, 'none')
  // Whoever asks is not told that there is none.
  assert.equal(u.updates.later(), '1.1.0')
  assert.deepEqual(readFileSync(file), old)
  u.updates.started()
  u.clock.advance(periods.sure)
  assert.equal(u.updates.later(), null)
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

test('going back ends when the app cannot replace itself', async (t) => {
  const dir = folderFor(t)
  const file = join(dir, 'running.exe')
  writeFileSync(file, old)
  saveRecord(dir, { v: 1, serials: { stable: 1 }, left: [], failures: {}, trial: { version: '1.1.0', from: '1.0.0', starts: 2, backs: 0, previous: { file, sha512: sha(old) } } })
  // As src/main/updates/atStart.ts does, each round a start of the app.
  const start = async () => {
    const record = loadRecord(dir)
    const say = begin(record, '1.1.0')
    saveRecord(dir, record)
    if (say === 'back') assert.equal(await goBack(dir, record, null), false)
    return say
  }
  const said: string[] = []
  while (said.at(-1) !== 'go' && said.length < 10) said.push(await start())
  assert.deepEqual(said, ['back', 'back', 'go'])
})

test('a version that does not start and has no way back takes the repaired one', async (t) => {
  const s = await server(t)
  s.files.set('new.exe', next)
  s.publish(1, [['1.1.1', [pack('new.exe', next)]]])
  const previous = { file: '/nowhere/running.exe', sha512: sha(old) }
  for (const way of [{ backs: 0 }, { backs: 2, previous }]) {
    const dir = folderFor(t)
    saveRecord(dir, { v: 1, serials: { stable: 0 }, left: [], failures: {}, trial: { version: '1.1.0', from: '1.0.0', starts: 2, ...way } })
    const u = updater(dir, s.address, { running: '1.1.0' })
    u.updates.failed()
    assert.deepEqual([(await u.look()).step, u.updates.state().next], ['ready', '1.1.1'])
    assert.equal(await u.updates.end(() => true), true)
    assert.equal(loadRecord(dir).trial?.version, '1.1.1')
  }
})

test('while a way back is kept the list is not asked for every minute, and soon after it is over', async (t) => {
  const s = await server(t)
  s.files.set('new.exe', next)
  s.publish(1, [['1.1.1', [pack('new.exe', next)]]])
  const dir = folderFor(t)
  const file = join(dir, 'running.exe')
  writeFileSync(file, old)
  const trial = { version: '1.1.0', from: '1.0.0', starts: 1, backs: 0 }
  saveRecord(dir, { v: 1, serials: { stable: 0 }, left: [], failures: {}, trial: { ...trial, previous: { file, sha512: sha(old) } } })
  const u = updater(dir, s.address, { running: '1.1.0' })
  assert.equal((await u.look()).step, 'none')
  assert.deepEqual(u.clock.pending(), [periods.usual])
  u.updates.started()
  u.clock.advance(periods.sure)
  assert.deepEqual(u.clock.pending(), [periods.first])

  // Without a way back too, a start that may still turn out good is waited for.
  const other = folderFor(t)
  saveRecord(other, { v: 1, serials: { stable: 0 }, left: [], failures: {}, trial })
  const v = updater(other, s.address, { running: '1.1.0' })
  v.updates.started()
  assert.equal((await v.look()).step, 'none')
  v.clock.advance(periods.sure)
  assert.equal((await v.look()).step, 'ready')
})

test('a full disk is not held against a version', async (t) => {
  const s = await server(t)
  s.files.set('new.exe', next)
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC', syscall: 'copyfile' })
  const dir = folderFor(t)
  const u = updater(dir, s.address)
  for (const error of [full, full, Object.assign(new Error('input/output error'), { code: 'EIO' })]) {
    u.installer.failPrepare = error
    assert.equal((await u.look()).problem, error === full ? 'space' : 'failed')
  }
  u.installer.failPrepare = null
  assert.equal((await u.look()).step, 'ready')
  assert.deepEqual(loadRecord(dir).left, [])

  // The trial start itself had no room, and could not say so.
  let room = 1000
  const other = folderFor(t)
  const v = updater(other, s.address, { room: async () => room })
  v.installer.failPrepare = new Error('does not start')
  for (let i = 0; i < 3; i++) assert.equal((await v.look()).problem, 'space')
  assert.deepEqual(loadRecord(other).left, [])
  room = 1e9
  for (let i = 0; i < 2; i++) assert.equal((await v.look()).problem, 'failed')
  assert.deepEqual(loadRecord(other).left, ['1.1.0'])
})

// Answers when it is told to.
function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { open, opened }
}
const soon = async (what: () => boolean) => {
  for (let i = 0; !what(); i++) {
    assert.ok(i < 500, 'it did not happen')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('a release taken out while it is downloaded is not made ready', async (t) => {
  const s = await server(t)
  const g = gate()
  s.files.set('new.exe', (request, response) => void g.opened.then(() => ranged(next)(request, response)))
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  const u = updater(folderFor(t), s.address)
  await u.updates.check()
  await soon(() => s.seen.some((x) => x.path === 'new.exe'))
  s.publish(2, [])
  await u.updates.check()
  assert.equal(u.updates.state().step, 'none')
  g.open()
  await u.updates.settled()
  assert.deepEqual([u.updates.state().step, u.updates.state().problem], ['none', null])
  assert.deepEqual(u.installer.done, [])
  assert.equal(await u.updates.end(() => false), false)
})

test('a release taken out while it is tried is not made ready; one that replaces it is', async (t) => {
  const s = await server(t)
  const newer = randomBytes(2000)
  s.files.set('new.exe', next)
  s.files.set('newer.exe', newer)
  for (const later of [[], [['1.2.0', [pack('newer.exe', newer)]]]] as [string, Package[]][][]) {
    s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
    const u = updater(folderFor(t), s.address)
    const g = gate()
    const done: number[] = []
    let forgotten = 0
    u.installer.prepare = async (kept) => {
      done.push(readFileSync(kept.file).length)
      if (done.length === 1) await g.opened
    }
    u.installer.forget = () => void forgotten++
    await u.updates.check()
    await soon(() => done.length === 1)
    s.publish(2, later)
    await u.updates.check()
    forgotten = 0
    g.open()
    await u.updates.settled()
    assert.ok(forgotten > 0)
    assert.deepEqual([u.updates.state().step, u.updates.state().next], later.length ? ['ready', '1.2.0'] : ['none', null])
    assert.deepEqual(done, later.length ? [300_000, 2000] : [300_000])
  }
})

test('a package that fails again and again is fetched later and later, until another is offered', async (t) => {
  const s = await server(t)
  s.files.set('new.exe', old)
  s.publish(1, [['1.1.0', [pack('new.exe', randomBytes(1000))]]])
  const u = updater(folderFor(t), s.address)
  for (const wait of [1, 2, 4, 8, 16, 24, 24]) {
    assert.equal((await u.look()).problem, 'refused')
    assert.deepEqual(u.clock.pending(), [wait * periods.retry])
  }
  s.publish(2, [['1.1.1', [pack('new.exe', randomBytes(1000))]]])
  await u.look()
  assert.deepEqual(u.clock.pending(), [periods.retry])
  // The same for a trial start that comes at a bad moment.
  s.publish(3, [['1.1.2', [pack('new.exe', old)]]])
  u.installer.failPrepare = new NotNow('busy')
  for (const wait of [1, 2, 4]) {
    await u.look()
    assert.deepEqual(u.clock.pending(), [wait * periods.retry])
  }
  u.installer.failPrepare = null
  assert.equal((await u.look()).step, 'ready')
  assert.deepEqual(u.clock.pending(), [periods.usual])
})

test('a download that ends during a look that fails is not shown as going on', async (t) => {
  const s = await server(t)
  let cut = () => {}
  s.files.set('new.exe', (_request, response) => {
    response.writeHead(200, { 'content-length': next.length })
    response.write(next.subarray(0, 10))
    cut = () => response.destroy()
  })
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  const u = updater(folderFor(t), s.address)
  await u.updates.check()
  await soon(() => s.seen.some((x) => x.path === 'new.exe'))
  const g = gate()
  s.files.set('updates.json', (_request, response) => void g.opened.then(() => response.destroy()))
  const looking = u.updates.check()
  cut()
  await soon(() => u.updates.state().problem === 'offline')
  g.open()
  await looking
  await u.updates.settled()
  assert.deepEqual([u.updates.state().step, u.updates.state().progress, u.updates.state().problem], ['none', null, 'offline'])
})

test('an error of the server leaves what has arrived; only a range it cannot give does not', async (t) => {
  const s = await server(t)
  s.publish(1, [['1.1.0', [pack('new.exe', next)]]])
  const dir = folderFor(t)
  const part = join(dir, '1.1.0.exe.part')
  s.files.set('new.exe', broken(next, 120_000))
  const u = updater(dir, s.address)
  await u.look()
  const fails = (status: number) => s.files.set('new.exe', (_request, response) => void response.writeHead(status).end())
  for (const status of [503, 404]) {
    fails(status)
    await u.look()
    assert.equal(readFileSync(part).length, 120_000)
  }
  fails(416)
  await u.look()
  assert.equal(existsSync(part), false)
})

test('an older list is refused also when only the list itself still knows the number', async (t) => {
  const s = await server(t)
  const dir = folderFor(t)
  s.publish(5, [])
  await updater(dir, s.address).look()
  writeFileSync(join(dir, 'state.json'), '{"v":')
  s.publish(2, [])
  assert.equal((await updater(dir, s.address).look()).problem, 'refused')
})

const unix = { skip: process.platform === 'win32' }
// What belongs to an AppImage alone. A Mac has its own answer to a file that is no program, and a link as its temporary folder.
const onLinux = { skip: process.platform !== 'linux' }

// A program that behaves as the app does with --smoke-test.
const program = (says: string) => `#!/bin/sh\nfor a in "$@"; do case "$a" in --data-root=*) echo '${says}' > "\${a#--data-root=}/smoke.json";; esac; done\n`

test('an AppImage: tried first, then in the place of the old file under its name, and back', unix, async (t) => {
  const dir = folderFor(t)
  const store = join(dir, 'updates')
  mkdirSync(store)
  const file = join(dir, 'My App 1.0.0.AppImage')
  writeFileSync(file, 'old', { mode: 0o755 })
  const started: string[] = []
  const make = () => new AppImage(file, (f) => void started.push(f), trialStart(store, process.env), store)
  const put = (text: string): Kept => {
    writeFileSync(join(store, 'new.AppImage'), text)
    return { file: join(store, 'new.AppImage'), sha512: sha(Buffer.from(text)) }
  }
  const good = put(program('{"ok":true}'))
  const image = make()
  const kept = await image.current(store)
  await image.prepare(good)
  assert.equal(readFileSync(file, 'utf8'), 'old')
  assert.equal(await image.install(good, () => true), true)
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
  assert.equal(await late.install(again, () => false), false)
  assert.equal(readFileSync(file, 'utf8'), 'by hand')
})

test('an AppImage that was replaced since the app started is neither kept nor overwritten', unix, async (t) => {
  const dir = folderFor(t)
  const store = join(dir, 'updates')
  mkdirSync(store)
  const file = join(dir, 'a.AppImage')
  writeFileSync(file, 'old', { mode: 0o755 })
  const image = new AppImage(file, () => {}, async () => {}, store)
  rmSync(file)
  writeFileSync(file, 'newer, by hand')
  writeFileSync(join(store, 'new.AppImage'), 'new')
  await assert.rejects(image.current(store), NotNow)
  await assert.rejects(image.prepare({ file: join(store, 'new.AppImage'), sha512: sha(Buffer.from('new')) }), NotNow)
  assert.equal(readFileSync(file, 'utf8'), 'newer, by hand')
  assert.deepEqual(readdirSync(dir).sort(), ['a.AppImage', 'updates'])
})

test('two data folders with one AppImage leave each other\'s prepared file alone', unix, async (t) => {
  const dir = folderFor(t)
  const s = await server(t)
  s.files.set('new.AppImage', next)
  s.publish(1, [['1.1.0', [pack('new.AppImage', next)]]])
  const file = join(dir, 'a.AppImage')
  writeFileSync(file, 'old', { mode: 0o755 })
  const copy = (name: string) => updater(join(dir, name), s.address, { installer: new AppImage(file, () => {}, async () => {}, join(dir, name)) })
  const a = copy('a')
  assert.equal((await a.look()).step, 'ready')
  copy('b')
  // Gone all the same: nothing is installed, and the version is not to blame.
  const beside = readdirSync(dir).filter((n) => n.endsWith('.new'))
  assert.equal(beside.length, 1)
  const held = readFileSync(join(dir, beside[0]!))
  rmSync(join(dir, beside[0]!))
  assert.equal(await a.updates.end(() => true), false)
  assert.deepEqual(loadRecord(join(dir, 'a')).failures, {})
  assert.equal(loadRecord(join(dir, 'a')).trial, undefined)
  writeFileSync(join(dir, beside[0]!), held, { mode: 0o755 })
  assert.equal(await a.updates.end(() => true), true)
  assert.deepEqual(readFileSync(file), next)
})

test('asked to start again while the new file is still being checked, the app does', unix, async (t) => {
  const dir = folderFor(t)
  const file = join(dir, 'a.AppImage')
  writeFileSync(file, 'old', { mode: 0o755 })
  const started: string[] = []
  const image = new AppImage(file, (f) => void started.push(f), async () => {}, dir)
  const kept = { file: join(dir, 'new'), sha512: sha(next) }
  writeFileSync(kept.file, next)
  await image.prepare(kept)
  let again = false
  const installing = image.install(kept, () => again)
  again = true
  assert.equal(await installing, true)
  assert.deepEqual(started, [file])
  const quits = new AppImage(file, () => assert.fail('nobody asked for it'), async () => {}, dir)
  await quits.prepare(kept)
  assert.equal(await quits.install(kept, () => false), true)

  const ran: string[][] = []
  const nsis = new Nsis(dir, shown, async (_file, args) => (ran.push(args), 7))
  again = false
  const running = nsis.install(kept, () => again)
  again = true
  await running
  assert.deepEqual(ran[0], ['/S', '/currentuser', '--updated', '--force-run'])
})

test('a trial start: only what the version does itself counts against it', onLinux, async (t) => {
  const dir = folderFor(t)
  const file = join(dir, 'program')
  const run = async (text: string): Promise<Error> => {
    writeFileSync(file, text, { mode: 0o755 })
    return trialStart(dir, process.env)(file).then(() => assert.fail('it passed'), (error: Error) => error)
  }
  const bad = (error: Error) => !(error instanceof NotNow) && (error as NodeJS.ErrnoException).code === undefined
  assert.ok((await run(`${program('{"ok":false,"late":true}')}exit 1\n`)) instanceof NotNow)
  // Ended from outside, as by a system that is out of memory.
  assert.ok((await run('#!/bin/sh\nkill -9 $$\n')) instanceof NotNow)
  assert.ok(bad(await run(`${program('{"ok":false}')}exit 1\n`)))
  assert.ok(bad(await run('#!/bin/sh\nexit 0\n')))
  assert.ok(bad(await run(program('null'))))
  assert.ok(bad(await run('not a program')))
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

test('an AppImage is known by its mount, not by an inherited variable', onLinux, (t) => {
  const file = join(folderFor(t), 'a.AppImage')
  writeFileSync(file, '')
  assert.equal(appImageFile({ APPIMAGE: file, APPDIR: '/tmp/.mount_a' }, '/tmp/.mount_a/petalbook'), file)
  assert.equal(appImageFile({ APPIMAGE: file, APPDIR: '/tmp/.mount_a' }, '/opt/PetalBook/petalbook'), null)
  assert.equal(appImageFile({ APPIMAGE: file, APPDIR: '/tmp/.mount_a' }, '/tmp/.mount_ab/petalbook'), null)
  assert.equal(appImageFile({}, '/opt/PetalBook/petalbook'), null)
})

const shown = () => ({ title: 'Updating', line: 'It opens by itself', failed: 'Install it again', font: 'Segoe UI', theme: 'dark' as const, program: 'C:\\应用 程序\\PetalBook.exe', x: 10, y: -20 })

test('Windows: the window of an update knows what it waits for, and only a restart has one', async (t) => {
  const dir = folderFor(t)
  const file = join(dir, 'new.exe')
  writeFileSync(file, next)
  const kept = { file, sha512: sha(next) }
  const variables: (Record<string, string> | undefined)[] = []
  let second = 8
  const nsis = new Nsis(dir, shown, async (_file, args, env) => (variables.push(env), args.includes('--updating') ? second : 7))
  assert.equal(await nsis.install(kept, () => false), true)
  assert.deepEqual(variables, [undefined])
  assert.equal(await nsis.back(kept), true)
  assert.deepEqual(variables[2], {
    PETALBOOK_TITLE: 'Updating', PETALBOOK_LINE: 'It opens by itself', PETALBOOK_FAILED: 'Install it again', PETALBOOK_FONT: 'Segoe UI',
    PETALBOOK_THEME: 'dark', PETALBOOK_PROGRAM: 'C:\\应用 程序\\PetalBook.exe', PETALBOOK_X: '10', PETALBOOK_Y: '-20', PETALBOOK_INSTALLER: '7',
  })
  // Every one of them is read there, and no other.
  const script = readFileSync(new URL('../build/updating.nsh', import.meta.url), 'utf8')
  assert.deepEqual([...new Set(script.match(/PETALBOOK_[A-Z]+/g))].sort(), Object.keys(variables[2]!).sort())
  // It waits longer than the app gives way, or the app it starts would end at once.
  assert.ok(Number(/!define UPD_LONGEST (\d+)/.exec(script)?.[1]) > 10 * 60_000)
  // Without the window the version is installed all the same, and without the
  // installer there is none.
  second = 0
  assert.equal(await nsis.install(kept, () => true), true)
  let runs = 0
  const broken = new Nsis(dir, () => assert.fail('no window'), async () => (runs++, 0))
  await assert.rejects(broken.install(kept, () => true))
  assert.equal(runs, 1)
  const unknown = new Nsis(dir, () => { throw new Error('no screen') }, async () => 7)
  assert.equal(await unknown.install(kept, () => true), true)
})

test('Windows: the installer looks at the files that run', () => {
  const script = readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8')
  const { engine } = enginePaths({ packaged: true, resources: '$INSTDIR\\resources', appRoot: '', platform: 'win32', arch: 'x64', path: win32 })
  assert.ok(script.includes(`!insertmacro tryFile "${engine}"`), engine)
  assert.ok(script.includes('!insertmacro tryFile "$INSTDIR\\${APP_EXECUTABLE_FILENAME}"'))
})

test('Windows: the checked installer runs silently, and the copy of the old one is the way back', async (t) => {
  const dir = folderFor(t)
  const ran: string[][] = []
  const nsis = new Nsis(dir, shown, async (file, args) => (ran.push([file, ...args]), 7))
  const file = join(dir, 'new.exe')
  writeFileSync(file, next)
  assert.equal(await nsis.current(dir), null)
  mkdirSync(join(dir, 'petalbook-desktop-updater'))
  writeFileSync(join(dir, 'petalbook-desktop-updater', 'installer.exe'), old)
  assert.deepEqual(readFileSync((await nsis.current(dir))!), old)
  await nsis.install({ file, sha512: sha(next) }, () => false)
  await nsis.install({ file, sha512: sha(next) }, () => true)
  // Without /currentuser it would take the one installed for all users, when there
  // is one too, and ask for an administrator.
  // For a restart alone, the same checked file also shows the window.
  assert.deepEqual(ran, [[file, '/S', '/currentuser', '--updated'], [file, '/S', '/currentuser', '--updated', '--force-run'], [file, '/NCRC', '--start-only', '--updating']])
  assert.equal(await nsis.install({ file, sha512: sha(old) }, () => true), false)
  assert.equal(ran.length, 3)
  // The folder of the copy is the one the installer writes.
  assert.match(readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8'), /petalbook-desktop-updater/)
})

test('Windows: a new installer is started once beforehand, when Windows looks through it', async (t) => {
  const dir = folderFor(t)
  const started: string[] = []
  const nsis = new Nsis(dir, shown, async () => assert.fail('nothing is installed yet'), async (file) => void started.push(file))
  const file = join(dir, 'new.exe')
  writeFileSync(file, next)
  await nsis.prepare({ file, sha512: sha(next) })
  assert.deepEqual(started, [file])
  await assert.rejects(nsis.prepare({ file, sha512: sha(old) }), NotNow)
  assert.equal(started.length, 1)
  // It ends before it does anything, and before it is asked who it is for.
  const script = readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8')
  assert.match(script, /!macro preInit\n(?:(?!!macroend)[\s\S])*"--start-only"(?:(?!!macroend)[\s\S])*Quit/)
})

test('Windows: installed for all users, whatever letters its folder has', async () => {
  const asked: string[][] = []
  const at = 'C:\\应用 程序\\PetalBook\\Uninstall PetalBook.exe'
  const query = (code: number | string | null) => async (args: string[]) => (asked.push(args), code)
  // reg.exe writes such letters as question marks: only how it ends says something.
  assert.equal(await forAllUsers(at, query(0)), true)
  assert.equal(await forAllUsers(at, query(1)), false)
  // It could not be asked: better only to tell.
  for (const code of ['ENOENT', null]) assert.equal(await forAllUsers(at, query(code)), true)
  assert.deepEqual(asked[0], ['query', 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/f', at, '/d'])
})

test('Windows: the app opened while its installer is at work gives way, and only then', (t) => {
  const dir = folderFor(t)
  const installer = join(dir, '1.1.0.exe')
  const previous = { file: join(dir, 'running.exe'), sha512: '' }
  const asked = join(dir, 'start')
  const way = (running: string, busy: string | null, over = {}, later = 0) => {
    rmSync(asked, { force: true })
    const record = { v: 1 as const, serials: {}, left: [], failures: {}, trial: { version: '1.1.0', from: '1.0.0', starts: 0, backs: 0, previous, ...over } }
    saveRecord(dir, record)
    const gives = givesWay(dir, record, running, busy === null ? undefined : (file) => file === busy, Date.now() + later)
    // Then the installer is told to open the app.
    assert.equal(existsSync(asked), gives)
    return gives
  }
  assert.equal(way('1.0.0', installer), true)
  // One that hangs must not keep the app from opening for ever.
  assert.equal(way('1.0.0', installer, {}, 11 * 60_000), false)
  // Opened by the installer itself, which has not quite ended.
  assert.equal(way('1.1.0', installer), false)
  assert.equal(way('1.0.0', previous.file, { starts: 2, backs: 1 }), false)
  // On the way back.
  assert.equal(way('1.1.0', previous.file, { starts: 2, backs: 1 }), true)
  // Opened by the window of an update that did not take place, which runs from the
  // installer's file.
  assert.equal(givesWay(dir, loadRecord(dir), '1.1.0', () => true, Date.now(), ['PetalBook.exe', '--updated']), false)
  assert.equal(givesWay(dir, { v: 1, serials: {}, left: [], failures: {} }, '1.0.0', () => true), false)
  // A file that is not there, or merely is, is no installer at work.
  assert.equal(way('1.0.0', null), false)
  writeFileSync(installer, old)
  assert.equal(way('1.0.0', null), false)
  const script = readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8')
  assert.match(script, /!macro customInstall\n(?:(?!!macroend)[\s\S])*FileExists\} "\$EXEDIR\\start"/)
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
  await squirrel.install({ file, sha512: sha(next) }, () => false)
  assert.deepEqual(events, [])
  await squirrel.install({ file, sha512: sha(next) }, () => true)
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
  // The file of the releases, with a second key kept for when the first is lost.
  const real = updateSource({}, fileURLToPath(new URL('../build/updates.json', import.meta.url)))
  assert.equal(real?.trial, false)
  assert.equal(real?.keys.length, 2)
  assert.equal(from({ address: null, keys: [] }), null)
  assert.deepEqual(from({ address: 'https://updates.example/desktop', keys }), { address: 'https://updates.example/desktop', keys, second: null, trial: false })
  for (const address of ['http://updates.example', 'http://localhost:1', 'https://localhost', 'https://u:p@updates.example', 'https://updates.example/', 'https://updates.example/?a', 'x'])
    assert.throws(() => from({ address, keys }), address)
  assert.throws(() => from({ address: 'https://updates.example', keys: [] }), /no key/)
  assert.throws(() => from({ address: 'https://updates.example', keys: ['AAAA'] }), /32 bytes/)
  const trial = (address: string) => updateSource({ PETALBOOK_UPDATES: JSON.stringify({ address, keys }) }, file)
  assert.equal(trial('http://localhost:8000')?.trial, true)
  assert.throws(() => trial('https://updates.example'), /this computer only/)

  // The second one: releases of a repository on GitHub, which may lead to GitHub's hosts for files.
  const address = 'https://updates.example/desktop'
  const releases = 'https://github.com/owner/some.name/releases'
  const both = from({ address, keys, second: releases })!
  assert.equal(both.second!.address, releases)
  assert.ok(both.second!.origins.includes('https://github.com') && both.second!.origins.includes('https://release-assets.githubusercontent.com'))
  assert.ok(both.second!.origins.every((origin) => new URL(origin).origin === origin && /^https:\/\/([a-z-]+\.githubusercontent|github)\.com$/.test(origin)))
  for (const second of ['http://github.com/o/r/releases', 'https://github.com.example/o/r/releases', 'https://github.com/o/r', `${releases}/`, 'https://github.com/../r/releases', 7]) assert.throws(() => from({ address, keys, second }), /second/, String(second))
  // Only a version has it: nobody can say where the newest candidate is.
  assert.deepEqual(sourceFor(both, '1.1.0'), { ...both, address: `${address}/stable` })
  assert.deepEqual(sourceFor(both, '1.1.0-rc.1'), { ...both, address: `${address}/beta`, second: null })
  const trialBoth = (second: string) => updateSource({ PETALBOOK_UPDATES: JSON.stringify({ address: 'http://localhost:8000', keys, second }) }, file)
  assert.deepEqual(trialBoth('http://localhost:8001/o/r/releases')!.second, { address: 'http://localhost:8001/o/r/releases', origins: ['http://localhost:8001'] })
  assert.throws(() => trialBoth(releases), /this computer only/)
  // What the repository has.
  assert.equal(JSON.parse(readFileSync(new URL('../build/updates.json', import.meta.url), 'utf8')).second, 'https://github.com/PetalBook-Official/PetalBook-Desktop/releases')

  await bundle({ server: null, out: join(dir, 'trial'), updates: trial('http://localhost:8000') })
  assert.ok(readFileSync(join(dir, 'trial', 'main.cjs'), 'utf8').includes(developmentMark))
  await bundle({ server: null, out: join(dir, 'none') })
  assert.ok(!readFileSync(join(dir, 'none', 'main.cjs'), 'utf8').includes('localhost:8000'))
})

test('a Mac gets the package for its chip, also when the app runs translated', () => {
  assert.deepEqual([archHere('mac', 'arm64', false), archHere('mac', 'x64', false), archHere('mac', 'x64', true)], ['arm64', 'x64', 'arm64'])
  // Windows on ARM: the only package is the one for x64.
  assert.equal(archHere('win', 'x64', true), 'x64')
})

test('the list as the script makes it', (t) => {
  const dir = folderFor(t)
  for (const name of ['PetalBook-1.1.0-linux-x86_64.AppImage', 'PetalBook-1.1.0-linux-amd64.deb', 'PetalBook-1.1.0-mac-arm64.zip', 'PetalBook-1.1.0-mac-x64.zip', 'PetalBook-1.1.0-mac-universal.dmg', 'PetalBook-1.1.0-win-x64.exe', 'PetalBook-1.0.0-win-x64.exe'])
    writeFileSync(join(dir, name), name)
  const packages = packagesIn(dir, '1.1.0', '13.0')
  assert.deepEqual(packages.map((p) => [p.os, p.arch, p.system]).sort(), [['linux', 'x64', undefined], ['mac', 'arm64', '13.0'], ['mac', 'x64', '13.0'], ['win', 'x64', undefined]])
  const one = withRelease(null, { version: '1.1.0', date: '2027-01-01', packages }, 'stable')
  const two = withRelease(one, { version: '1.2.0', date: '2027-01-02', packages }, 'stable')
  assert.deepEqual([two.serial, two.releases.map((r) => r.version)], [2, ['1.2.0', '1.1.0']])
  assert.throws(() => withRelease(two, two.releases[0]!, 'stable'), /already/)
  assert.throws(() => withRelease(two, { version: '1.3.0', date: '', packages: [] }, 'stable'), /no packages/)
  const three = withoutRelease(two, '1.2.0')
  assert.deepEqual([three.serial, three.releases.length], [3, 1])
  assert.deepEqual(readList(signList(three, key), [publicHalf(key)], 'stable'), three)
})

test('the script changes the key: the old list is read with the old public half', (t) => {
  const dir = folderFor(t)
  const at = (name: string) => join(dir, name)
  const [before, now] = [pair(), pair()]
  writeFileSync(at('old.pem'), before.export({ type: 'pkcs8', format: 'pem' }))
  writeFileSync(at('new.pem'), now.export({ type: 'pkcs8', format: 'pem' }))
  for (const v of ['1.1.0', '1.2.0', '1.3.0']) writeFileSync(at(`PetalBook-${v}-win-x64.exe`), v)
  const run = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/updateList.ts', import.meta.url)), ...args], { encoding: 'utf8' })
  const add = (key: string, version: string, out: string, ...more: string[]) => run('add', '--key', at(key), '--version', version, '--files', dir, '--out', at(out), ...more)
  const first = add('old.pem', '1.1.0', 'l1.json')
  assert.equal(first.status, 0)
  assert.match(first.stderr, /--list/)
  const refused = add('new.pem', '1.2.0', 'l2.json', '--list', at('l1.json'))
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /--old-key/)
  const second = add('new.pem', '1.2.0', 'l2.json', '--list', at('l1.json'), '--old-key', publicHalf(before))
  assert.deepEqual([second.status, second.stderr], [0, ''])
  // An app that knows only the old key still takes a list signed with both.
  assert.throws(() => readList(readFileSync(at('l2.json'), 'utf8'), [publicHalf(before)], 'stable'), Refused)
  const both = add('new.pem', '1.2.0', 'l3.json', '--list', at('l1.json'), '--second-key', at('old.pem'))
  assert.deepEqual([both.status, both.stderr], [0, ''])
  for (const known of [before, now]) assert.equal(readList(readFileSync(at('l3.json'), 'utf8'), [publicHalf(known)], 'stable').serial, 2)
  const list = readList(readFileSync(at('l2.json'), 'utf8'), [publicHalf(now)], 'stable')
  assert.deepEqual([list.serial, list.releases.map((r) => r.version)], [2, ['1.2.0', '1.1.0']])
})
