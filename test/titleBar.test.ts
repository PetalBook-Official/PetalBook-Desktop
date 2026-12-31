import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bundle } from '../scripts/bundle.ts'
import { readPins } from '../scripts/pins.ts'
import { findPlace, findView, integrated, minWidth, stripHeight, widened, windowOptions } from '../src/main/titleBar.ts'
import { callsOf, eventsOf } from '../src/shared/bridge.ts'

const systems = ['darwin', 'win32', 'linux'] as const
const common = ['shell.info', 'link.openExternal', 'window.open', 'nav.changed', 'notify.show', 'notices.state', 'theme.set', 'places.list', 'downloads.state', 'downloads.show', 'update.state', 'update.check', 'update.download', 'update.restart']

test('core.json alone says whether the pinned web draws the title row', () => {
  assert.equal(typeof readPins().core.titleBar, 'boolean')
  const run = { packaged: true, own: false, on: false, off: false }
  for (const packaged of [true, false]) {
    assert.equal(integrated({ titleBar: false }, { ...run, packaged }), false)
    assert.equal(integrated({ titleBar: true }, { ...run, packaged }), true)
  }
  // The switches do nothing in a package.
  for (const titleBar of [true, false]) for (const own of [true, false]) assert.equal(integrated({ titleBar }, { ...run, own, on: true, off: true }), titleBar || own)
  assert.equal(integrated({ titleBar: false }, { ...run, packaged: false, on: true }), true)
})

test('an interface of one’s own draws the title row, and a run from the sources can turn it off', () => {
  const run = { packaged: false, own: true, on: false, off: false }
  assert.equal(integrated({ titleBar: false }, run), true)
  assert.equal(integrated({ titleBar: false }, { ...run, packaged: true }), true)
  assert.equal(integrated({ titleBar: false }, { ...run, off: true }), false)
  assert.equal(integrated({ titleBar: true }, { ...run, own: false, off: true }), false)
})

// The server's pages have the interface that was named, this computer's the one in the engine.
test('a build says for each place whether its interface is one’s own', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-title-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const drawn = async (given: { ownWeb?: boolean; keepsSpaces?: boolean; ownEngine?: boolean }, server: string | null = 'http://built.example:8090') => {
    await bundle({ server, out: join(dir, 'dist'), ...given })
    const text = readFileSync(join(dir, 'dist', 'main.cjs'), 'utf8')
    return ['account', 'local'].map((place) => new RegExp(`${place}: (true|false|!0|!1)`).exec(/ownInterface = \{[^}]*\}/.exec(text)![0])![1]).map((v) => v === 'true' || v === '!0')
  }
  assert.deepEqual(await drawn({}), [false, false])
  assert.deepEqual(await drawn({ ownWeb: true }), [true, false])
  assert.deepEqual(await drawn({ ownWeb: true, ownEngine: true }), [true, true])
  assert.deepEqual(await drawn({ ownWeb: true, ownEngine: true }, null), [false, false])
})

test('Core v0.3.0 has no title row, so it keeps the system frame', () => {
  const { core } = readPins()
  if (core.core === 'v0.3.0') assert.equal(core.titleBar, false)
})

test('what a window lists follows its frame and its system', () => {
  // Sending a copy to another app is macOS's alone.
  const mac = [...common, 'share.open', 'share.open.pdf']
  for (const platform of systems) assert.deepEqual(callsOf(platform, false), platform === 'darwin' ? mac : common, platform)
  assert.deepEqual(callsOf('darwin', true), [...mac, 'titlebar.set'])
  assert.deepEqual(callsOf('win32', true), [...common, 'titlebar.set', 'menu.popup'])
  assert.deepEqual(callsOf('linux', true), [...common, 'titlebar.set', 'menu.popup'])
  // The way to the other place is there only where there is one.
  assert.deepEqual(callsOf('linux', false, 'local', true), [...common, 'places.open'])
  for (const kind of ['account', 'copies'] as const) assert.ok(callsOf('linux', false, kind).includes('places.open'), kind)
  const events = ['app.focus', 'downloads.changed', 'menu.command', 'nav.open', 'notices.stateChanged', 'update.changed']
  assert.deepEqual(eventsOf('local'), events)
  assert.deepEqual(eventsOf('account'), [...events, 'account.changed'])
})

test('the frame of a window', () => {
  for (const platform of systems)
    assert.deepEqual(windowOptions(platform, { integrated: false, dark: true, headless: false }), { minWidth: 360 }, platform)
  assert.deepEqual(windowOptions('darwin', { integrated: true, dark: true, headless: false }), {
    minWidth: 600,
    titleBarStyle: 'hidden',
    titleBarOverlay: true,
    trafficLightPosition: { x: 18, y: 20 },
  })
  for (const platform of ['win32', 'linux'] as const) {
    assert.deepEqual(windowOptions(platform, { integrated: true, dark: false, headless: false }), {
      minWidth: 600,
      titleBarStyle: 'hidden',
      titleBarOverlay: { height: 55, color: '#ffffff00', symbolColor: '#0a0a0a' },
    })
    assert.deepEqual(windowOptions(platform, { integrated: true, dark: true, headless: false }).titleBarOverlay, {
      height: 55,
      color: '#0a0a0a00',
      symbolColor: '#fafafa',
    })
  }
  // Electron 45 crashes there when it draws the controls.
  assert.equal('titleBarOverlay' in windowOptions('linux', { integrated: true, dark: false, headless: true }), false)
  assert.equal(minWidth(true), 600)
})

test('the height of the controls follows the zoom', () => {
  assert.deepEqual([1, 1.25, 1.5, 0.8].map((zoom) => stripHeight(55, zoom)), [55, 69, 83, 44])
})

test('a page zoomed in keeps the width its row needs, as far as the screen has it', () => {
  // At every zoom at least 380 CSS px stay beside controls of 140 px, which keep their size.
  assert.deepEqual([0.5, 1, 1.25, 1.5, 1.75, 2, 3].map((zoom) => minWidth(true, zoom)), [600, 600, 615, 710, 805, 900, 1280])
  assert.equal(minWidth(true, 3, 1024), 1024)
  assert.equal(minWidth(true, 2, 500), 600)
  assert.equal(minWidth(false, 3), 360)
})

test('a window made wider stays on its screen', () => {
  const area = { x: 100, y: 0, width: 1200, height: 800 }
  assert.deepEqual(widened({ x: 150, y: 20, width: 600, height: 500 }, 900, area), { x: 150, y: 20, width: 900, height: 500 })
  assert.deepEqual(widened({ x: 700, y: 20, width: 600, height: 500 }, 900, area), { x: 400, y: 20, width: 900, height: 500 })
  // One that already hangs over the left edge is not moved further out.
  assert.deepEqual(widened({ x: 40, y: 20, width: 600, height: 500 }, 1200, area), { x: 40, y: 20, width: 1200, height: 500 })
})

test('the find bar is below the title row and stays in the window', () => {
  assert.deepEqual(findPlace(1200, 0), { x: 824, y: 8, width: 360, height: 48 })
  assert.deepEqual(findPlace(1200, 55), { x: 824, y: 63, width: 360, height: 48 })
  assert.deepEqual(findPlace(1200, 69).y, 77)
  assert.deepEqual(findPlace(360, 55), { x: 16, y: 63, width: 328, height: 48 })
  // The room around it is what the page's style leaves.
  assert.deepEqual(findView(1200, 55), { x: 812, y: 57, width: 384, height: 66 })
  assert.match(readFileSync(new URL('../src/pages/float.css', import.meta.url), 'utf8'), /\.float \{[^}]*margin: 6px 12px 12px;/)
})

test('the crash view makes no window of its own', () => {
  const source = readFileSync(new URL('../src/main/crashView.ts', import.meta.url), 'utf8')
  assert.equal(/new BrowserWindow|titleBar|frame:/.test(source), false)
})
