// The two sources of an update, asked by Electron itself: ours, and the release on
// GitHub, both stood in for by servers on this computer. On every system: it installs
// nothing and opens no window. Needs openssl.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, type KeyObject, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type RequestListener, type Server } from 'node:http'
import { createServer as createSecure } from 'node:https'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, type TestContext, test } from 'node:test'
import { build } from 'esbuild'
import { publicHalf, signList } from '../../scripts/updateList.ts'
import { appRoot } from '../app/helpers.ts'

const dir = mkdtempSync(join(tmpdir(), 'pb-src-'))
const key = generateKeyPairSync('ed25519').privateKey
const good = randomBytes(400_000)
const bad = Buffer.from(good).fill(0, 1_000, 2_000)
const name = 'PetalBook-1.1.0-linux-x86_64.AppImage'
const list = (serial: number, by: KeyObject = key) =>
  signList({ v: 1, channel: 'stable', serial, releases: [{ version: '1.1.0', date: '2027-01-01', packages: [{ os: 'linux', arch: 'x64', name, size: good.length, sha512: createHash('sha512').update(good).digest('hex') }] }] }, by)
// Where each of the two has them.
const ours = { list: '/updates.json', package: `/${name}` }
const github = { latest: '/o/r/releases/latest/download/updates-stable.json', list: '/o/r/releases/download/v1.1.0/updates-stable.json', package: `/o/r/releases/download/v1.1.0/${name}` }

type Answer = Buffer | string | RequestListener
interface Served {
  server: Server
  origin: string
  files: Record<string, Answer>
  seen: { path: string; headers: IncomingHttpHeaders }[]
}

async function serve(t: TestContext, files: Record<string, Answer> = {}, secure?: { key: string; cert: string }): Promise<Served> {
  const seen: Served['seen'] = []
  const answer: RequestListener = (request, response) => {
    const path = request.url!
    seen.push({ path, headers: request.headers })
    const found = files[path]
    if (found === undefined) return void response.writeHead(404).end()
    if (typeof found === 'function') return void found(request, response)
    // A cookie that must not come back.
    response.writeHead(200, { 'content-length': Buffer.byteLength(found), 'set-cookie': 'who=me; Path=/' }).end(found)
  }
  const server = secure ? createSecure(secure, answer) : createServer(answer)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => (server.closeAllConnections(), server.close()))
  return { server, origin: `${secure ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`, files, seen }
}

const to = (location: string): RequestListener => (_request, response) => void response.writeHead(302, { location }).end()

// GitHub as it is: the latest release leads to its files, and these to another host.
async function release(t: TestContext, files: { list?: Answer; package?: Answer } = {}): Promise<{ front: Served; store: Served; second: { address: string; origins: string[] } }> {
  const store = await serve(t, { '/list?sig=1': files.list ?? list(1), '/package?sig=1': files.package ?? good })
  const front = await serve(t, { [github.latest]: to(github.list), [github.list]: to(`${store.origin}/list?sig=1`), [github.package]: to(`${store.origin}/package?sig=1`) })
  return { front, store, second: { address: `${front.origin}/o/r/releases`, origins: [front.origin, store.origin] } }
}

function folderFor(t: TestContext): string {
  const folder = mkdtempSync(join(dir, 'data-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}

async function look(t: TestContext, address: string, second: object | null, limits: object = {}, folder = folderFor(t)) {
  const { DISPLAY: _x, WAYLAND_DISPLAY: _w, ...env } = process.env
  const electron = createRequire(import.meta.url)('electron') as unknown as string
  // No page is loaded, so nothing needs the sandbox, which Ubuntu allows only installed programs.
  const own = process.platform === 'linux' ? ['--ozone-platform=headless', '--disable-gpu', '--no-sandbox'] : []
  await new Promise<void>((resolve, reject) =>
    execFile(electron, [...own, `--user-data-dir=${join(folder, 'electron')}`, join(dir, 'app.cjs')], { timeout: 60_000, env: { ...env, SOURCES: JSON.stringify({ folder: join(folder, 'updates'), result: join(folder, 'result.json'), address, second, keys: [publicHalf(key)], limits }) } }, (error) => (error ? reject(error) : resolve())),
  )
  const { state, log } = JSON.parse(readFileSync(join(folder, 'result.json'), 'utf8')) as { state: { step: string; next: string | null; problem: string | null }; log: string[] }
  const file = join(folder, 'updates', '1.1.0.AppImage')
  // Said in words: a failed comparison of the bytes themselves takes all the memory there is.
  return { step: state.step, problem: state.problem, log, package: !existsSync(file) ? 'none' : readFileSync(file).equals(good) ? 'the right one' : 'another', left: readdirSync(join(folder, 'updates')).filter((n) => n.includes('1.1.0')) }
}
type Looked = Awaited<ReturnType<typeof look>>

const isReady = (found: Looked) => {
  assert.deepEqual([found.step, found.problem, found.package], ['ready', null, 'the right one'], found.log.join('\n'))
}
const isNone = (found: Looked, problem: string) => {
  assert.deepEqual([found.step, found.problem, found.package], ['none', problem, 'none'], found.log.join('\n'))
}
const paths = (served: Served) => served.seen.map((s) => s.path)

before(async () => {
  await build({ absWorkingDir: appRoot, entryPoints: ['test/update/sourcesApp.ts'], outfile: join(dir, 'app.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'error', logOverride: { 'empty-import-meta': 'silent' }, define: { __UPDATES__: 'null' } })
})
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))

test('ours works: the second is not asked', async (t) => {
  const { front, second } = await release(t)
  const own = await serve(t, { [ours.list]: list(1), [ours.package]: good })
  isReady(await look(t, own.origin, second))
  assert.deepEqual(paths(front), [])
})

test('ours is down: the same list and package from the release, with nothing about the person', async (t) => {
  const own = await serve(t)
  own.server.close()
  const { front, store, second } = await release(t)
  isReady(await look(t, own.origin, second))
  assert.deepEqual([paths(front), paths(store)], [[github.latest, github.list, github.package], ['/list?sig=1', '/package?sig=1']])
  for (const { headers } of [...front.seen, ...store.seen]) {
    assert.deepEqual(Object.keys(headers).filter((h) => !['host', 'connection', 'accept', 'accept-encoding', 'user-agent', 'cache-control', 'pragma', 'range'].includes(h)), [], JSON.stringify(headers))
    assert.equal(headers['user-agent'], 'PetalBook/1.0.0 (linux; x64)')
  }
})

test('ours has a certificate nobody vouches for, answers an error, or leads elsewhere: the release', async (t) => {
  // With a file of its own, as each system's openssl has other defaults.
  writeFileSync(join(dir, 'tls.cnf'), '[req]\ndistinguished_name = name\nx509_extensions = more\nprompt = no\n[name]\nCN = 127.0.0.1\n[more]\nsubjectAltName = IP:127.0.0.1\n')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', join(dir, 'tls.cnf'), '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.pem')], { stdio: 'ignore' })
  const files = { [ours.list]: list(1), [ours.package]: good }
  const secure = await serve(t, files, { key: readFileSync(join(dir, 'tls.key'), 'utf8'), cert: readFileSync(join(dir, 'tls.pem'), 'utf8') })
  const elsewhere = await serve(t, files)
  const failing = await serve(t, { [ours.list]: (_q, r) => void r.writeHead(503).end() })
  const leading = await serve(t, { [ours.list]: to(`${elsewhere.origin}${ours.list}`) })
  for (const own of [secure, failing, leading]) {
    const { second } = await release(t)
    isReady(await look(t, own.origin, second))
    assert.deepEqual([paths(secure), paths(elsewhere)], [[], []])
    // Without the second it is as before.
    isNone(await look(t, own.origin, null), 'offline')
  }
})

test('the package differs at ours: the right one from the release; differs at both: none', async (t) => {
  const own = await serve(t, { [ours.list]: list(1), [ours.package]: bad })
  isReady(await look(t, own.origin, (await release(t)).second))
  const both = await look(t, own.origin, (await release(t, { package: bad })).second)
  isNone(both, 'refused')
  assert.deepEqual(both.left, [])
})

test('the list of the release obeys the rules of ours: an older one, one with another key, and one of beta', async (t) => {
  const beta = signList({ v: 1, channel: 'beta', serial: 3, releases: [] }, key)
  for (const other of [list(1, generateKeyPairSync('ed25519').privateKey), beta, 'x'.repeat(100)]) {
    const own = await serve(t)
    const { store, second } = await release(t, { list: other })
    const found = await look(t, own.origin, second)
    isNone(found, 'offline')
    assert.deepEqual(paths(store), ['/list?sig=1'])
    assert.ok(found.log.some((line) => /not signed|another channel|not JSON/.test(line)), found.log.join('\n'))
  }
  // Ours was seen with number 2 and is then gone; the release still has number 1.
  const own = await serve(t, { [ours.list]: list(2) })
  const folder = folderFor(t)
  isNone(await look(t, own.origin, null, {}, folder), 'offline')
  delete own.files[ours.list]
  const { front, second } = await release(t)
  const older = await look(t, own.origin, second, {}, folder)
  isNone(older, 'offline')
  assert.ok(older.log.some((line) => line.includes('older than one seen before')), older.log.join('\n'))
  assert.deepEqual(paths(front), [github.latest, github.list])
})

test('the release leads to a foreign host, or away from https: nobody there is asked', async (t) => {
  const own = await serve(t)
  const foreign = await serve(t, { '/list': list(1) })
  const { front, second } = await release(t)
  front.files[github.list] = to(`${foreign.origin}/list`)
  // The same host with https is allowed; plain http is another one.
  for (const origins of [second.origins, [...second.origins, foreign.origin.replace('http:', 'https:')]]) isNone(await look(t, own.origin, { ...second, origins }), 'offline')
  assert.deepEqual(paths(front), [github.latest, github.list, github.latest, github.list])
  assert.deepEqual(foreign.seen, [])
  // And with it allowed it would have been taken.
  const allowed = await look(t, own.origin, { ...second, origins: [...second.origins, foreign.origin] })
  assert.equal(allowed.step, 'ready')
})

test('a body without an end, and one that stands still, at ours and at the release', { timeout: 120_000 }, async (t) => {
  const endless: RequestListener = (_request, response) => {
    response.writeHead(200)
    const more = () => {
      while (!response.destroyed && response.write(Buffer.alloc(65_536, 1)));
      if (!response.destroyed) response.once('drain', more)
    }
    more()
  }
  const still = (data: Buffer | string): RequestListener => (_request, response) => void response.writeHead(200, { 'content-length': Buffer.byteLength(data) }).write(data.slice(0, 50))
  const short = { list: 1_000, silence: 1_000 }
  for (const [what, problem] of [[endless, 'refused'], [still(list(1)), 'offline']] as const) {
    const own = await serve(t, { [ours.list]: what })
    isReady(await look(t, own.origin, (await release(t)).second, short))
    isNone(await look(t, own.origin, (await release(t, { list: what })).second, short), problem)
  }
  for (const [what, problem] of [[endless, 'refused'], [still(good), 'offline']] as const) {
    const own = await serve(t, { [ours.list]: list(1), [ours.package]: what })
    isReady(await look(t, own.origin, (await release(t)).second, short))
    isNone(await look(t, own.origin, (await release(t, { package: what })).second, short), problem)
  }
})
