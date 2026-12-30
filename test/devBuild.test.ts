// The build switch: which address is compiled in, what the ordinary build holds
// and what a release refuses.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { bundle, developmentMark } from '../scripts/bundle.ts'
import { checkPackaged, checkSources, officialMark } from '../scripts/releaseCheck.ts'
import { checkOrigin, devServer } from '../scripts/server.ts'
import { handleCall, type BridgeHost } from '../src/main/bridge.ts'
import { menuTemplate, type MenuActions } from '../src/main/menu.ts'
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

test('the ordinary build has no carrier, no address and no second name', async () => {
  process.env['PETALBOOK_DEV_SERVER'] = 'http://leak.example:8090'
  await bundle({ server: null, out: join(dir, 'ordinary') })
  delete process.env['PETALBOOK_DEV_SERVER']
  const ordinary = readFileSync(join(dir, 'ordinary', 'main.cjs'), 'utf8')
  for (const absent of ['petalbook-carrier', 'persist:account', 'PetalBook Dev', 'petalbook-dev', 'leak.example', developmentMark])
    assert.ok(!ordinary.includes(absent), absent)
  await bundle({ server: 'http://built.example:8090', out: join(dir, 'dev') })
  const dev = readFileSync(join(dir, 'dev', 'main.cjs'), 'utf8')
  for (const present of ['petalbook-carrier', 'persist:account', 'PetalBook Dev', 'built.example', developmentMark]) assert.ok(dev.includes(present), present)
})

const nothing = () => {}
const actions: MenuActions = { settings: () => {}, newWindow: () => {}, saveFile: nothing, find: nothing, reload: nothing, downloads: nothing, zoom: nothing, back: nothing, forward: nothing, home: nothing, showData: nothing, copyDiagnostics: nothing, projectPage: nothing }
const labels = (a: MenuActions) => {
  const file = menuTemplate('linux', strings.en, a, false).find((m) => m.label === 'File')!
  return (file.submenu as { label?: string }[]).map((i) => i.label).filter(Boolean)
}

test('the File menu names both places only where there is a server', () => {
  assert.deepEqual(labels(actions), ['New Window', 'Save File As…', 'Close Window', 'Settings…', 'Quit PetalBook'])
  assert.deepEqual(labels({ ...actions, account: nothing, localPages: nothing }), ['New Window', 'Your Account', 'Pages on This Computer', 'Save File As…', 'Close Window', 'Settings…', 'Quit PetalBook'])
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
  checkSources(source, {})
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
  const packed = (name: string, productName: string, main: string) => {
    mkdirSync(join(out, 'linux-unpacked', 'resources'), { recursive: true })
    writeFileSync(join(out, 'linux-unpacked', 'resources', 'app.asar'), asar({ 'package.json': JSON.stringify({ name, productName }), 'dist/main.cjs': main }))
  }
  mkdirSync(out)
  assert.throws(() => checkPackaged(out), /no packaged app/)
  packed('petalbook-desktop', 'PetalBook', 'the ordinary app')
  assert.throws(() => checkPackaged(out), /no engine/)
  const engine = join(out, 'linux-unpacked', 'resources', 'engine')
  mkdirSync(engine)
  writeFileSync(join(engine, 'petalbook-engine'), 'an engine for any server')
  assert.throws(() => checkPackaged(out), /VITE_PETALBOOK_OFFICIAL/)
  writeFileSync(join(engine, 'petalbook-engine'), `an engine ${officialMark} and more`)
  assert.equal(checkPackaged(out), 1)
  packed('petalbook-dev', 'PetalBook Dev', 'the ordinary app')
  assert.throws(() => checkPackaged(out), /not the app/)
  packed('petalbook-desktop', 'PetalBook', `// ${developmentMark}`)
  assert.throws(() => checkPackaged(out), /compiled in/)
  packed('petalbook-desktop', 'PetalBook', 'petalbook-carrier')
  assert.throws(() => checkPackaged(out), /carrier/)
})
