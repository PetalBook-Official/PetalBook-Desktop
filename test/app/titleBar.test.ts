// A window without a title bar of its own: what the shell does for the page's
// row. The page's part is Core's; the calls are made here by hand, so the
// pinned engine need not have it.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import type { Page } from 'playwright-core'
import { quit, type Run, skipWelcome, trial, until } from './helpers.ts'

interface Shell {
  calls: string[]
  events: string[]
  call(name: string, payload?: unknown): Promise<unknown>
  on(name: string, handler: (payload: unknown) => void): () => void
}
declare const petalbookShell: Shell

const mac = process.platform === 'darwin'
const own = mac ? ['titlebar.set'] : ['titlebar.set', 'menu.popup']
const app = trial()
let run: Run
before(async () => {
  run = await app.launch({}, ['--integrated-title-bar'])
  await skipWelcome(run.page)
})
after(app.clean)

const listed = (page: Page) => page.evaluate(() => petalbookShell.calls.filter((c) => c === 'titlebar.set' || c === 'menu.popup'))
const call = (page: Page, name: string, payload: unknown) =>
  page.evaluate(([name, payload]) => petalbookShell.call(name as string, payload).then(() => 'ok', (e: { code: string }) => e.code), [name, payload])
const smallest = (at: Run) => at.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getMinimumSize()[0]))
const bar = (height: number) => ({ height, color: '#0a0a0a', symbolColor: '#fafafa' })

test('the window lists the calls of the title row and takes no call it does not list', async () => {
  assert.deepEqual(await listed(run.page), own)
  assert.deepEqual(await run.page.evaluate(() => petalbookShell.events), ['app.focus', 'downloads.changed', 'menu.command', 'nav.open', 'update.changed'])
  assert.deepEqual(await smallest(run), [600])
  assert.equal(await call(run.page, 'titlebar.set', bar(55)), 'ok')
  assert.equal(await call(run.page, 'titlebar.set', bar(200)), 'denied')
  assert.equal(await call(run.page, 'menu.popup', { x: 1e6, y: 0 }), mac ? 'unsupported' : 'denied')
})

// The place of the find bar in the main window, or null.
const findBar = () =>
  run.electron.evaluate(({ BrowserWindow }) => {
    const views = BrowserWindow.getAllWindows().flatMap((w) => w.contentView.children) as Electron.WebContentsView[]
    const view = views.find((v) => v.webContents?.getURL().endsWith('find.html'))
    // Without the room its shadow has above it.
    return view ? { y: view.getBounds().y + 6 } : null
  })

test('the find bar is below the row and follows its height and the zoom', async () => {
  const opened = run.electron.waitForEvent('window', (w) => w.url().endsWith('find.html'))
  await run.electron.evaluate(({ Menu }) => {
    const edit = Menu.getApplicationMenu()?.items.find((i) => i.label === 'Edit')
    edit?.submenu?.items.find((i) => i.label.startsWith('Find'))?.click()
  })
  const view = await opened
  await until(async () => (await findBar()) !== null, 'the find bar')
  assert.equal((await findBar())?.y, 63)
  await call(run.page, 'titlebar.set', bar(40))
  assert.equal((await findBar())?.y, 48)
  const zoom = (to: number) => run.electron.evaluate(({ BrowserWindow }, to) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(to), to)
  await zoom(1.25)
  await call(run.page, 'titlebar.set', bar(55))
  assert.equal((await findBar())?.y, 77)
  await zoom(1)
  await call(run.page, 'titlebar.set', bar(55))
  assert.equal((await findBar())?.y, 63)
  await view.locator('#text').press('Escape').catch(() => {})
  await until(async () => (await findBar()) === null, 'no find bar')
})

test('a narrow window gets wider when its page is zoomed in, and may be narrow again after', async () => {
  const set = (zoom: number) =>
    run.electron.evaluate(({ BrowserWindow }, zoom) => {
      const window = BrowserWindow.getAllWindows()[0]!
      if (zoom === 1) window.setSize(600, 600)
      window.webContents.setZoomFactor(zoom)
    }, zoom)
  const width = () => run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getSize()[0])
  await set(1)
  await until(async () => (await width()) === 600, 'the narrow window')
  await set(2)
  await call(run.page, 'titlebar.set', bar(55))
  assert.deepEqual(await smallest(run), [900])
  await until(async () => (await width()) === 900, 'the wider window')
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(1))
  await call(run.page, 'titlebar.set', bar(55))
  assert.deepEqual(await smallest(run), [600])
  assert.equal(await width(), 900)
})

test('the menu opens at the point times the zoom, and the call answers when it closes', { skip: mac }, async () => {
  await run.electron.evaluate(({ BrowserWindow, Menu }) => {
    const window = BrowserWindow.getAllWindows()[0]!
    window.webContents.setZoomFactor(1.25)
    // Whichever window the system has in front, on the test machine too.
    window.isFocused = () => false
    const menu = Menu.getApplicationMenu()!
    // A real menu waits for a person.
    menu.popup = (options) => void ((globalThis as { popped?: unknown }).popped = options)
  })
  assert.equal(await call(run.page, 'menu.popup', { x: 12, y: 46 }), 'denied')
  await run.electron.evaluate(({ BrowserWindow }) => void (BrowserWindow.getAllWindows()[0]!.isFocused = () => true))
  const answer = call(run.page, 'menu.popup', { x: 12, y: 46 })
  const popped = () =>
    run.electron.evaluate(({ BrowserWindow }) => {
      const at = (globalThis as { popped?: Electron.PopupOptions }).popped
      return at ? { x: at.x, y: at.y, own: at.window === BrowserWindow.getAllWindows()[0] } : null
    })
  await until(async () => (await popped()) !== null, 'the menu')
  assert.deepEqual(await popped(), { x: 15, y: 58, own: true })
  assert.equal(await Promise.race([answer, new Promise((r) => setTimeout(() => r('waits'), 300))]), 'waits')
  // While it is open there is no second one, which would leave the first call without its answer.
  assert.equal(await call(run.page, 'menu.popup', { x: 20, y: 46 }), 'denied')
  assert.deepEqual(await popped(), { x: 15, y: 58, own: true })
  await run.electron.evaluate(({ BrowserWindow }) => {
    ;(globalThis as { popped?: Electron.PopupOptions }).popped!.callback!()
    BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(1)
  })
  assert.equal(await answer, 'ok')
  const again = call(run.page, 'menu.popup', { x: 20, y: 50 })
  await until(async () => (await popped())?.x === 20, 'the menu again')
  await run.electron.evaluate(() => (globalThis as { popped?: Electron.PopupOptions }).popped!.callback!())
  assert.equal(await again, 'ok')
})

test('app.focus is heard until it is unsubscribed, and only it', async () => {
  await run.page.evaluate(() => {
    const seen: string[] = []
    const stop = petalbookShell.on('app.focus', (p) => seen.push(`first ${JSON.stringify(p)}`))
    petalbookShell.on('app.focus', (p) => seen.push(`second ${JSON.stringify(p)}`))
    petalbookShell.on('menu.command', (p) => seen.push(`other ${JSON.stringify(p)}`))
    Object.assign(window, { seen, stop })
  })
  const turn = (focused: boolean) =>
    run.electron.evaluate(({ BrowserWindow }, focused) => {
      const window = BrowserWindow.getAllWindows()[0]!
      // Whichever window the system has in front, on the test machine too.
      window.isFocused = () => focused
      window.emit(focused ? 'focus' : 'blur')
    }, focused)
  const seen = () => run.page.evaluate(() => (window as unknown as { seen: string[] }).seen.splice(0))
  await run.page.waitForTimeout(200)
  await seen()
  await turn(false)
  await turn(true)
  await run.page.waitForTimeout(200)
  assert.deepEqual(await seen(), ['first {"focused":false}', 'second {"focused":false}', 'first {"focused":true}', 'second {"focused":true}'])
  await run.page.evaluate(() => (window as unknown as { stop(): void }).stop())
  await turn(false)
  await run.page.waitForTimeout(200)
  assert.deepEqual(await seen(), ['second {"focused":false}'])
  await turn(true)
})

test('a second window has a row of its own', async () => {
  const opened = run.electron.waitForEvent('window')
  await run.page.evaluate(() => void window.open(location.pathname, '_blank', 'noopener'))
  const second = await opened
  await second.waitForSelector('h1')
  assert.deepEqual(await listed(second), own)
  assert.deepEqual(await smallest(run), [600, 600])
  assert.equal(await call(second, 'titlebar.set', bar(80)), 'ok')
  // The first window's find bar still stands below its own row.
  await run.electron.evaluate(({ BrowserWindow, Menu }) => {
    const first = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id)[0]!
    first.focus()
    BrowserWindow.getFocusedWindow = () => first
    const edit = Menu.getApplicationMenu()?.items.find((i) => i.label === 'Edit')
    edit?.submenu?.items.find((i) => i.label.startsWith('Find'))?.click()
  })
  await until(async () => (await findBar()) !== null, 'the find bar')
  assert.equal((await findBar())?.y, 63)
  await second.close()
})

// The file is the whole document, so nothing in it could draw a row.
test('a text file opened in a window keeps the system’s frame', async () => {
  const opened = run.electron.waitForEvent('window')
  await run.page.evaluate(async () => {
    const space = location.pathname.split('/')[2]
    const made = await (await fetch(`/api/spaces/${space}/pages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"meta":{"title":"Text"}}' })).json()
    const asset = await (
      await fetch(`/api/spaces/${space}/pages/${made.meta.id}/assets?name=words.txt`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'some words' })
    ).json()
    window.open(`/api/spaces/${space}/files${asset.path}`, '_blank', 'noopener')
  })
  const file = await opened
  await until(async () => (await file.locator('body').innerText()) === 'some words', 'the text')
  // The least width is that of a window with a frame, too.
  assert.deepEqual((await smallest(run)).sort(), [360, 600])
  await file.close()
})

test('with the pinned engine the window has the frame core.json says', async () => {
  const other = trial()
  try {
    const plain = await other.launch()
    const { default: core } = await import('../../core.json', { with: { type: 'json' } })
    assert.deepEqual(await listed(plain.page), core.titleBar ? own : [])
    assert.deepEqual(await smallest(plain), [core.titleBar ? 600 : 360])
    if (!core.titleBar) assert.equal(await call(plain.page, 'titlebar.set', bar(55)), 'unsupported')
    await quit(plain)
  } finally {
    other.clean()
  }
})
