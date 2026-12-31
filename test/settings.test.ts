import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { choosePort, dataRoot, loadSettings, placeWindow, cascadeWindow, portFree, saveSettings } from '../src/main/settings.ts'

const dir = mkdtempSync(join(tmpdir(), 'pb-settings-'))
after(() => rmSync(dir, { recursive: true, force: true }))

test('saved atomically and read back', () => {
  const file = join(dir, 'app.json')
  const settings = { v: 1 as const, port: 23000, previousPorts: [22000], windows: [{ x: 1, y: 2, width: 900, height: 700, maximized: true }, { x: 3, y: 4, width: 800, height: 600, maximized: false, account: true as const }] }
  saveSettings(file, settings)
  saveSettings(file, settings)
  assert.deepEqual(loadSettings(file), settings)
  assert.deepEqual(readdirSync(dir), ['app.json'])
})

test('a broken file gives the defaults and is kept aside', () => {
  const file = join(dir, 'broken.json')
  for (const text of ['{', '{"v":2,"port":23000}', '{"v":1,"port":80}', '[]', 'null']) {
    writeFileSync(file, text)
    assert.equal(loadSettings(file), null)
    assert.equal(existsSync(file), false)
    assert.equal(readFileSync(`${file}.bad`, 'utf8'), text)
  }
  assert.equal(loadSettings(join(dir, 'none.json')), null)
})

test("the app's theme is kept, and one it does not know is dropped", () => {
  const file = join(dir, 'theme.json')
  saveSettings(file, { v: 1, port: 23000, theme: 'dark' })
  assert.deepEqual(loadSettings(file), { v: 1, port: 23000, theme: 'dark' })
  writeFileSync(file, '{"v":1,"port":23000,"theme":"purple"}')
  assert.deepEqual(loadSettings(file), { v: 1, port: 23000 })
})

test('the place used last is kept, and whether the pages of this computer were used', () => {
  const file = join(dir, 'last.json')
  const settings = { v: 1 as const, port: 23000, local: true as const, lastPlace: 'local' as const }
  saveSettings(file, settings)
  assert.deepEqual(loadSettings(file), settings)
  writeFileSync(file, '{"v":1,"port":23000,"local":"yes","lastPlace":"moon"}')
  assert.deepEqual(loadSettings(file), { v: 1, port: 23000 })
})

test('a window with a broken place is dropped, not the port', () => {
  const file = join(dir, 'place.json')
  writeFileSync(file, '{"v":1,"port":23000,"window":{"x":"a","width":1,"height":2}}')
  assert.deepEqual(loadSettings(file), { v: 1, port: 23000 })
})

const screen = { x: 0, y: 25, width: 1440, height: 875 }

test('the window comes back where it was', () => {
  const saved = { x: 100, y: 100, width: 800, height: 600, maximized: false }
  assert.deepEqual(placeWindow(saved, [screen]), saved)
})

test('a window saved on a display that is gone comes back on screen', () => {
  const placed = placeWindow({ x: 3000, y: 100, width: 2000, height: 1200, maximized: false }, [screen])
  assert.deepEqual(placed, { width: 1440, height: 875, maximized: false })
  // Above the top of every screen: the title bar could not be reached.
  assert.equal(placeWindow({ x: 10, y: -500, width: 800, height: 600, maximized: false }, [screen]).x, undefined)
})

test('the first window fits a small screen', () => {
  assert.deepEqual(placeWindow(undefined, [{ x: 0, y: 0, width: 1024, height: 600 }]), { width: 1024, height: 600, maximized: false })
  assert.deepEqual(placeWindow(undefined, [screen]), { width: 1200, height: 800, maximized: false })
})

test('a port is chosen in 20000-29999 and only when free', async () => {
  const taken = new Set<number>()
  let tries = 0
  const port = await choosePort(async (p) => {
    taken.add(p)
    return ++tries > 3
  })
  assert.equal(tries, 4)
  assert.equal(port >= 20000 && port < 30000, true)
  await assert.rejects(choosePort(async () => false), /no free port/)
})

test('portFree sees a listener', async () => {
  const server = createServer()
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  assert.equal(await portFree(port), false)
  await new Promise((r) => server.close(r))
  assert.equal(await portFree(port), true)
})

test('the data root of each system, and the override for trials', () => {
  const base = { appData: '/Users/a/Library/Application Support', home: '/home/a', env: {}, override: '' }
  // join and isAbsolute are those of the system the tests run on.
  assert.equal(dataRoot({ ...base, platform: 'darwin' }), join(base.appData, 'PetalBook'))
  assert.equal(dataRoot({ ...base, platform: 'linux' }), join('/home/a', '.local', 'share', 'petalbook'))
  assert.equal(dataRoot({ ...base, platform: 'linux', env: { XDG_DATA_HOME: '/x' } }), join('/x', 'petalbook'))
  assert.equal(dataRoot({ ...base, platform: 'linux', env: { XDG_DATA_HOME: 'rel' } }), join('/home/a', '.local', 'share', 'petalbook'))
  assert.equal(dataRoot({ ...base, platform: 'linux', override: '/tmp/t' }), '/tmp/t')
  assert.throws(() => dataRoot({ ...base, platform: 'linux', override: 'rel' }), /absolute/)
  // Not in the roaming folder, which a company's Windows copies to a server.
  const windows = { ...base, platform: 'win32' as const, appData: '/u/AppData/Roaming', home: '/u' }
  assert.equal(dataRoot({ ...windows, env: { LOCALAPPDATA: '/l' } }), join('/l', 'PetalBook'))
  assert.equal(dataRoot(windows), join('/u', 'AppData', 'Local', 'PetalBook'))
})

test('a new window stands lower and to the right, of the same size, inside its screen', () => {
  const area = { x: 0, y: 25, width: 1440, height: 875 }
  assert.deepEqual(cascadeWindow({ x: 100, y: 100, width: 900, height: 600 }, area), { x: 130, y: 130, width: 900, height: 600 })
  // No room to the right or below: from that edge again.
  assert.deepEqual(cascadeWindow({ x: 540, y: 300, width: 900, height: 600 }, area), { x: 0, y: 25, width: 900, height: 600 })
  // Partly off the screen, on the left or above.
  assert.deepEqual(cascadeWindow({ x: -400, y: -200, width: 900, height: 600 }, area), { x: 0, y: 25, width: 900, height: 600 })
  // Larger than the screen.
  assert.deepEqual(cascadeWindow({ x: 0, y: 25, width: 2000, height: 1200 }, area), area)
  // A second screen to the left.
  assert.deepEqual(cascadeWindow({ x: -1900, y: 50, width: 800, height: 600 }, { x: -1920, y: 0, width: 1920, height: 1080 }), { x: -1870, y: 80, width: 800, height: 600 })
})
