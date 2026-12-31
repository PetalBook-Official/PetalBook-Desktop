// The build switch: which address is compiled in, what the ordinary build holds
// and what a release refuses.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { bundle, developmentMark } from '../scripts/bundle.ts'
import { webAsset } from '../scripts/pins.ts'
import { checkPackaged, checkSources, released } from '../scripts/releaseCheck.ts'
import { checkOrigin, devServer, serverFor } from '../scripts/server.ts'
import { officialMark } from '../scripts/web.ts'
import { handleCall, type BridgeHost } from '../src/main/bridge.ts'
import { menuTemplate, type MenuActions } from '../src/main/menu.ts'
import { ofServer } from '../src/main/ofServer.ts'
import { dataRoot } from '../src/main/settings.ts'
import { strings } from '../src/main/strings.ts'

const dir = mkdtempSync(join(tmpdir(), 'pb-build-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const root = fileURLToPath(new URL('..', import.meta.url))

test('the address of a server', () => {
  assert.equal(checkOrigin('http://petalbook.example:8090', { dev: true }), 'http://petalbook.example:8090')
  assert.equal(checkOrigin('https://petalbook.example/', { dev: false }), 'https://petalbook.example')
  for (const bad of ['petalbook.example', 'ftp://x.example', 'http://x.example/path', 'http://u:p@x.example', 'http://x.example?a', 'http://X.example', '', 3])
    assert.throws(() => checkOrigin(bad, { dev: true }), String(bad))
  assert.throws(() => checkOrigin('http://secret.example', { dev: false }), (e: Error) => /plain http/.test(e.message) && !e.message.includes('secret'))
  assert.throws(() => checkOrigin('http://secret.example/x', { dev: true }), (e: Error) => !e.message.includes('secret'))
})

test('the development server: the variable, else the ignored file, else no build', () => {
  const file = join(dir, 'dev-server.json')
  assert.throws(() => devServer({}, file), /PETALBOOK_DEV_SERVER/)
  writeFileSync(file, '{"origin": "http://file.example:1"}')
  assert.equal(devServer({}, file), 'http://file.example:1')
  assert.equal(devServer({ PETALBOOK_DEV_SERVER: 'http://env.example:2' }, file), 'http://env.example:2')
  assert.match(readFileSync(join(root, '.gitignore'), 'utf8'), /^build\/dev-server\.json$/m)
  assert.equal(devServer({}, join(root, 'build', 'dev-server.example.json')), 'http://petalbook.example:8090')
})

test('the server of a build: a candidate goes to the one it is given, any other version to that in build/server.json', () => {
  const file = join(root, 'build', 'server.json')
  const official = 'https://web.petalbook.app'
  assert.deepEqual(serverFor('0.1.0', {}, file), { server: official, build: 'release' })
  assert.deepEqual(serverFor('0.1.0', { PETALBOOK_ORIGIN: '', PETALBOOK_DEV_SERVER: 'http://leak.example:8090' }, file), { server: official, build: 'release' })
  assert.deepEqual(serverFor('0.1.0', { PETALBOOK_ORIGIN: official }, file), { server: official, build: 'release' })
  assert.deepEqual(serverFor('0.1.0-rc.1', { PETALBOOK_ORIGIN: 'https://secret.example:8443' }, file), { server: 'https://secret.example:8443', build: 'test' })
  // Never another one than was meant, and never said which.
  const refused = (version: string, given: string | undefined, why: RegExp, trial = false) =>
    assert.throws(() => serverFor(version, { PETALBOOK_ORIGIN: given }, file, trial), (e: Error) => why.test(e.message) && !e.message.includes('secret'), `${version} ${given}`)
  refused('0.1.0', 'https://secret.example', /for candidates/)
  refused('0.1.0-rc.1', undefined, /needs the address/)
  refused('0.1.0-rc.1', '', /needs the address/)
  refused('0.1.0-rc.1', 'https://secret.example/path', /only/)
  refused('0.1.0-rc.1', 'http://secret.example', /plain http/)
  refused('0.1.0-beta.1', 'https://secret.example', /of the form/)
  // Without https only in a trial, which no release may be, and only this computer.
  refused('0.1.0-rc.1', 'http://127.0.0.1:8090', /plain http/)
  refused('0.1.0-rc.1', 'http://secret.example', /plain http/, true)
  assert.equal(serverFor('0.1.0-rc.1', { PETALBOOK_ORIGIN: 'http://127.0.0.1:8090' }, file, true).server, 'http://127.0.0.1:8090')
})

test('a candidate and a release are the app itself, with an account; only a development build is another app', async () => {
  const made = async (name: string, given: Omit<Parameters<typeof bundle>[0], 'out'>) => {
    await bundle({ ...given, out: join(dir, name) })
    return readFileSync(join(dir, name, 'main.cjs'), 'utf8')
  }
  const account = ['petalbook-carrier', 'persist:account', 'https://built.example']
  const apart = ['PetalBook Dev', 'petalbook-dev', 'app.petalbook.desktop.dev', developmentMark]
  const holds = (text: string, present: string[], absent: string[]) => {
    for (const one of present) assert.ok(text.includes(one), one)
    for (const one of absent) assert.ok(!text.includes(one), one)
  }
  for (const build of ['test', 'release'] as const) holds(await made(build, { server: 'https://built.example', build }), account, apart)
  holds(await made('dev', { server: 'https://built.example' }), [...account, ...apart], [])
  // Two that are marked although they have the app's own name.
  holds(await made('trial', { server: 'https://built.example', build: 'test', updates: { address: 'http://localhost:1', keys: [], trial: true } }), [...account, developmentMark], ['PetalBook Dev'])
  holds(await made('without', { server: null, build: 'release' }), [developmentMark], [...account, 'PetalBook Dev'])
})

test('what is kept of an account has a name for each server, which does not say which', () => {
  const [one, two] = [ofServer('/data', 'https://one.example'), ofServer('/data', 'https://one.example:8443')]
  for (const name of ['id', 'partition', 'credential', 'endings'] as const) {
    assert.notEqual(one[name], two[name])
    assert.equal(one[name], ofServer('/data', 'https://one.example')[name])
    assert.ok(!one[name].includes('example'))
  }
})

const nothing = () => {}
const actions: MenuActions = { settings: () => {}, newWindow: () => {}, saveFile: nothing, find: nothing, print: nothing, reload: nothing, downloads: nothing, zoom: nothing, back: nothing, forward: nothing, home: nothing, showData: nothing, copyDiagnostics: nothing, projectPage: nothing }
const labels = (a: MenuActions) => {
  const file = menuTemplate('linux', strings.en, a, false).find((m) => m.label === 'File')!
  return (file.submenu as { label?: string }[]).map((i) => i.label).filter(Boolean)
}

test('the File menu names both places only where there is a server', () => {
  assert.deepEqual(labels(actions), ['New Window', 'Save File As…', 'Print…', 'Close Window', 'Settings…', 'Quit PetalBook'])
  assert.deepEqual(labels({ ...actions, account: nothing, localPages: nothing }), ['New Window', 'Your Account', 'Pages on This Computer', 'Save File As…', 'Print…', 'Close Window', 'Settings…', 'Quit PetalBook'])
})

test('a development build keeps its data apart', () => {
  const where = { appData: '/a', home: '/h', env: {}, override: '', names: { folder: 'PetalBook Dev', linux: 'petalbook-dev' } }
  assert.equal(dataRoot({ ...where, platform: 'darwin' }), join('/a', 'PetalBook Dev'))
  assert.equal(dataRoot({ ...where, platform: 'linux' }), join('/h', '.local', 'share', 'petalbook-dev'))
})

test('the bridge: both places, and no frame of the API', async () => {
  const both = [
    { id: 'local', kind: 'local', name: '', used: false },
    { id: 'account', kind: 'account', name: '', used: true },
  ]
  const host = { origin: () => 'http://x.example', places: async () => both } as unknown as BridgeHost
  const sender = { ownWindow: true, topFrame: true, origin: 'http://x.example', calls: ['places.list' as const] }
  assert.deepEqual(await handleCall(host, sender, 'places.list', undefined), { ok: true, value: both })
  const refused = await handleCall(host, { ...sender, underApi: true }, 'places.list', undefined)
  assert.equal(refused.ok, false)
})

// An app.asar as electron-builder writes it.
function asar(files: Record<string, string>): Buffer {
  const tree: { files: Record<string, any> } = { files: {} }
  let offset = 0
  for (const [path, text] of Object.entries(files)) {
    const parts = path.split('/')
    let at = tree
    for (const part of parts.slice(0, -1)) at = at.files[part] ??= { files: {} }
    at.files[parts.at(-1)!] = { offset: String(offset), size: Buffer.byteLength(text) }
    offset += Buffer.byteLength(text)
  }
  const json = Buffer.from(JSON.stringify(tree))
  const padded = Math.ceil(json.length / 4) * 4
  const head = Buffer.alloc(16 + padded)
  head.writeUInt32LE(4, 0)
  head.writeUInt32LE(padded + 8, 4)
  head.writeUInt32LE(padded + 4, 8)
  head.writeUInt32LE(json.length, 12)
  json.copy(head, 16)
  return Buffer.concat([head, Buffer.from(Object.values(files).join(''))])
}

test('a release refuses a development build, another address and plain http', () => {
  const source = join(dir, 'source')
  const server = (origin: string) => writeFileSync(join(source, 'build', 'server.json'), JSON.stringify({ origin }))
  mkdirSync(join(source, 'build'), { recursive: true })
  const updates = (value: object) => writeFileSync(join(source, 'build', 'updates.json'), JSON.stringify(value))
  server('https://web.petalbook.app')
  updates({ address: 'https://updates.example/desktop', keys: [Buffer.alloc(32, 1).toString('base64')] })
  const version = (version: string) => writeFileSync(join(source, 'package.json'), JSON.stringify({ version }))
  const core = (...names: string[]) => writeFileSync(join(source, 'core.json'), JSON.stringify({ core: 'v9.0.0', sha256: Object.fromEntries(names.map((name) => [name, '00'])) }))
  version('1.0.0')
  core('petalbook-web-v9.0.0.tar.gz')
  assert.throws(() => checkSources(source, {}), /petalbook-web-official-v9\.0\.0/)
  core('petalbook-web-v9.0.0.tar.gz', 'petalbook-web-official-v9.0.0.tar.gz')
  checkSources(source, {})
  assert.throws(() => checkSources(source, { PETALBOOK_ORIGIN: 'https://secret.example' }), /for candidates/)
  version('1.0.0-rc.1')
  assert.throws(() => checkSources(source, {}), /needs the address/)
  assert.throws(() => checkSources(source, { PETALBOOK_ORIGIN: 'http://127.0.0.1:1' }), /plain http/)
  checkSources(source, { PETALBOOK_ORIGIN: 'https://secret.example' })
  assert.deepEqual(released(source, { PETALBOOK_ORIGIN: 'https://secret.example' }), { version: '1.0.0-rc.1', server: 'https://secret.example' })
  version('1.0.0')
  for (const name of ['PETALBOOK_DEV_WEB', 'PETALBOOK_DEV_ENGINE']) assert.throws(() => checkSources(source, { [name]: '/x' }), new RegExp(name))
  assert.throws(() => checkSources(source, { PETALBOOK_DEV_SERVER: 'x' }), /PETALBOOK_DEV_SERVER/)
  writeFileSync(join(source, 'build', 'dev-server.json'), '{}')
  assert.throws(() => checkSources(source, {}), /dev-server/)
  rmSync(join(source, 'build', 'dev-server.json'))
  server('https://other.example')
  assert.throws(() => checkSources(source, {}), /is not/)
  server('http://web.petalbook.app')
  assert.throws(() => checkSources(source, {}), /plain http/)
  server('https://web.petalbook.app')
  assert.throws(() => checkSources(source, { PETALBOOK_UPDATES: '{}' }), /PETALBOOK_UPDATES/)
  // A version that could not update itself is no release.
  updates({ address: null, keys: [] })
  assert.throws(() => checkSources(source, {}), /no address yet/)

  const out = join(dir, 'out')
  const resources = join(out, 'linux-unpacked', 'resources')
  const packed = (main: string, more: object = {}) => {
    mkdirSync(resources, { recursive: true })
    writeFileSync(join(resources, 'app.asar'), asar({ 'package.json': JSON.stringify({ name: 'petalbook-desktop', productName: 'PetalBook', version: '1.0.0', ...more }), 'dist/main.cjs': main }))
  }
  const good = 'petalbook-carrier "https://web.petalbook.app"'
  const check = () => checkPackaged(out, { version: '1.0.0', server: 'https://web.petalbook.app' })
  mkdirSync(out)
  assert.throws(check, /no packaged app/)
  packed(good)
  assert.throws(check, /no engine/)
  mkdirSync(join(resources, 'engine'))
  writeFileSync(join(resources, 'engine', 'petalbook-engine'), 'an engine for any server')
  assert.throws(check, /no interface/)
  mkdirSync(join(resources, 'web', 'assets'), { recursive: true })
  writeFileSync(join(resources, 'web', 'index.html'), '')
  writeFileSync(join(resources, 'web', 'assets', 'app.js'), 'for any server')
  assert.throws(check, /VITE_PETALBOOK_OFFICIAL/)
  writeFileSync(join(resources, 'web', 'assets', 'app.js'), `"${officialMark}"`)
  assert.equal(check(), 1)
  packed(good, { name: 'petalbook-dev', productName: 'PetalBook Dev' })
  assert.throws(check, /not the app/)
  packed(good, { version: '1.0.0-rc.1' })
  assert.throws(check, /version is not/)
  packed(`// ${developmentMark}\n${good}`)
  assert.throws(check, /development or trial/)
  packed('the pages of this computer alone')
  assert.throws(check, /no account/)
  packed('petalbook-carrier "https://secret.example"')
  assert.throws(check, (e: Error) => /another server/.test(e.message) && !e.message.includes('secret'))
})

test('the pinned interface: the one with the official defaults where core.json names it', () => {
  const core = { core: 'v9.0.0', release: 'https://github.com/x/y/releases/tag/v9.0.0', titleBar: true, accountEngine: true, sha256: { 'petalbook-web-v9.0.0.tar.gz': '11' } as Record<string, string> }
  assert.equal(webAsset(core).name, 'petalbook-web-v9.0.0.tar.gz')
  core.sha256['petalbook-web-official-v9.0.0.tar.gz'] = '22'
  assert.deepEqual(webAsset(core), { name: 'petalbook-web-official-v9.0.0.tar.gz', sha256: '22', url: 'https://github.com/x/y/releases/download/v9.0.0/petalbook-web-official-v9.0.0.tar.gz' })
})
