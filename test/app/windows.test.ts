// Several windows: opened from the menu, a link and the system, closed one at a
// time, and back after a restart.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import type { Page } from 'playwright-core'
import { appRoot, args, fitting, newPage, placePage, type Run, skipWelcome, trial, until, workArea } from './helpers.ts'

const electronPath = createRequire(import.meta.url)('electron') as string

async function start(t: TestContext) {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  return { app, run }
}

// The windows, the oldest first.
const windows = (run: Run) =>
  run.electron.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed())
      .sort((a, b) => a.id - b.id)
      .map((w) => ({ id: w.id, url: w.webContents.getURL(), bounds: w.getNormalBounds() })),
  )
const count = (run: Run, n: number) => until(async () => (await windows(run)).length === n, `${n} windows`)

const newWindow = (run: Run) =>
  run.electron.evaluate(({ Menu }) => {
    const file = Menu.getApplicationMenu()?.items.find((i) => i.label === 'File')
    file?.submenu?.items.find((i) => i.label === 'New Window')?.click()
  })

// The page of the window made last.
async function added(run: Run, make: () => Promise<unknown>): Promise<Page> {
  const opened = run.electron.waitForEvent('window', (w) => !w.url().endsWith('.html'))
  await make()
  const page = await opened
  await page.waitForSelector('h1')
  return page
}

const close = (run: Run, id: number) => run.electron.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.close(), id)

test('New Window: the same place, a little lower and to the right, of the same size', async (t) => {
  const { run } = await start(t)
  await newPage(run.page, 'Here')
  // Small enough that the next one has room on any screen.
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setBounds({ x: 60, y: 60, width: 800, height: 500 }))
  const [first] = await windows(run)
  const second = await added(run, () => newWindow(run))
  await count(run, 2)
  const [, other] = await windows(run)
  assert.deepEqual(other!.bounds, { ...first!.bounds, x: first!.bounds.x + 30, y: first!.bounds.y + 30 })
  assert.equal(new URL(second.url()).origin, new URL(run.page.url()).origin)
  assert.equal(await second.evaluate(() => typeof (window as { petalbookShell?: unknown }).petalbookShell), 'object')
})

test('closing one of two closes that one alone, also the first', async (t) => {
  const { run } = await start(t)
  const second = await added(run, () => newWindow(run))
  const [first] = await windows(run)
  await close(run, first!.id)
  await count(run, 1)
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(second.isClosed(), false)
  // The one left serves the menu.
  await added(run, () => newWindow(run))
  await count(run, 2)
})

test('two windows come back after a restart, each where it was', async (t) => {
  const { app, run } = await start(t)
  await added(run, () => newWindow(run))
  const [a, b] = await windows(run)
  const places = [
    fitting({ x: 40, y: 50, width: 800, height: 600 }),
    fitting({ x: 500, y: 200, width: 700, height: 500 }),
  ]
  await run.electron.evaluate(({ BrowserWindow }, to) => {
    for (const [id, bounds] of to) BrowserWindow.fromId(id)!.setBounds(bounds)
  }, [[a!.id, places[0]!], [b!.id, places[1]!]] as const)
  await run.page.waitForTimeout(800)
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited

  const again = await app.launch()
  await count(again, 2)
  await until(async () => (await windows(again)).every((w) => /\/s\//.test(w.url)), 'both pages')
  const found = (await windows(again)).map((w) => w.bounds).sort((p, q) => p.x - q.x)
  assert.deepEqual(found, places)
})

// The system does this, as a window is first shown.
test('a window kept where the screen has no room for it is moved into the screen', { skip: process.platform !== 'darwin' }, async (t) => {
  const { app, run } = await start(t)
  const screens = await run.electron.evaluate(({ screen }) => screen.getAllDisplays().length)
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  // Over the edge of one screen may be on another.
  if (screens > 1) return t.skip('more than one screen')
  const file = join(app.data, 'app.json')
  const room = workArea()
  const { width, height } = fitting({ x: 0, y: 0, width: 800, height: 560 })
  const right = room.x + room.width
  const bottom = room.y + room.height
  const cases = [
    // Over the edges at the right and below: as large as it was.
    [{ x: right - 300, y: bottom - 200, width, height }, { x: right - width, y: bottom - height, width, height }],
    // Higher than the screen: as high as there is room.
    [{ x: room.x + 60, y: room.y + 40, width, height: room.height + 100 }, { x: room.x + 60, y: room.y, width, height: room.height }],
  ] as const
  for (const [kept, expected] of cases) {
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), windows: [{ ...kept, maximized: false }] }))
    const again = await app.launch()
    assert.deepEqual((await windows(again)).map((w) => w.bounds), [expected])
    await again.electron.evaluate(({ app }) => app.quit()).catch(() => {})
    await again.exited
  }
})

test('windows that were kept with their pages, as before an update, open them once', async (t) => {
  const { app, run } = await start(t)
  const paths = [new URL(await newPage(run.page, 'One')).pathname, new URL(await newPage(run.page, 'Two')).pathname]
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  const file = join(app.data, 'app.json')
  const settings = JSON.parse(readFileSync(file, 'utf8'))
  const place = { x: 40, y: 50, width: 800, height: 600, maximized: false }
  settings.windows = [{ ...place, path: paths[0] }, { ...place, x: 300, path: paths[1] }, { ...place, x: 400, path: '//elsewhere.example/' }]
  writeFileSync(file, JSON.stringify(settings))

  const again = await app.launch()
  await count(again, 3)
  const open = async () => (await windows(again)).map((w) => new URL(w.url || 'about:blank').pathname)
  await until(async () => (await open()).filter((path) => paths.includes(path)).length === 2, 'both pages')
  await until(async () => (await windows(again)).every((w) => w.url.startsWith('http://127.0.0.1:')), 'no other site')
  await again.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await again.exited
  const kept = JSON.parse(readFileSync(file, 'utf8')).windows as { path?: string }[]
  assert.deepEqual([kept.length, kept.some((w) => w.path !== undefined)], [3, false])
})

test('windows that come back stay behind the one last used', async (t) => {
  const { app, run } = await start(t)
  await added(run, () => newWindow(run))
  await run.page.waitForTimeout(800)
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited

  // A window that is shown lies on top on Windows, also one that does not get the
  // keyboard. There is no order to ask for without a display: only what was called.
  const first = join(app.dir, 'first.cjs')
  writeFileSync(
    first,
    `globalThis.raised = []
    require('electron').app.on('browser-window-created', (_event, window) => {
      for (const name of ['show', 'showInactive', 'moveTop']) {
        const call = window[name].bind(window)
        window[name] = () => (globalThis.raised.push(name + ' ' + window.id), call())
      }
    })`,
  )
  const again = await app.launch({}, [], first)
  await count(again, 2)
  const raised = () => again.electron.evaluate(() => (globalThis as unknown as { raised: string[] }).raised)
  await until(async () => (await raised()).some((call) => call.startsWith('showInactive')), 'the second window')
  const [used] = await windows(again)
  assert.equal((await raised()).at(-1), `moveTop ${used!.id}`)
})

test('the first window closed: the place kept is that of the one left', async (t) => {
  const { app, run } = await start(t)
  await added(run, () => newWindow(run))
  const [first, second] = await windows(run)
  await close(run, first!.id)
  await count(run, 1)
  const bounds = fitting({ x: 60, y: 70, width: 820, height: 620 })
  await run.electron.evaluate(({ BrowserWindow }, [id, to]) => BrowserWindow.fromId(id)!.setBounds(to), [second!.id, bounds] as const)
  await new Promise((resolve) => setTimeout(resolve, 800))
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited

  const again = await app.launch()
  assert.deepEqual((await windows(again)).map((w) => w.bounds), [bounds])
})

test('quitting asks about a second window that holds, after the first has closed', async (t) => {
  const { run } = await start(t)
  const second = await added(run, () => run.page.evaluate(() => void window.open(`${location.origin}/`, '_blank', 'noopener')))
  await second.evaluate(() => window.addEventListener('beforeunload', (event) => event.preventDefault()))
  await second.mouse.click(5, 5)
  await run.electron.evaluate(({ app, dialog }) => {
    const asked: string[] = []
    ;(globalThis as { asked?: string[] }).asked = asked
    dialog.showMessageBox = (async (_window: unknown, options: Electron.MessageBoxOptions) => {
      asked.push(options.message)
      return { response: 0, checkboxChecked: false }
    }) as typeof dialog.showMessageBox
    app.quit()
  })
  await until(() => run.electron.evaluate(() => (globalThis as { asked?: string[] }).asked!.length === 1), 'the question')
  await count(run, 1)
  assert.equal(second.isClosed(), false)
})

test('the menu of a link of the app offers a new window; one of another site does not', async (t) => {
  const { run } = await start(t)
  await run.electron.evaluate(({ Menu }) => {
    Menu.prototype.popup = function (this: Electron.Menu) {
      ;(globalThis as { popped?: Electron.Menu }).popped = this
    }
  })
  await run.page.evaluate(() => {
    const links = document.createElement('div')
    links.style.cssText = 'position:fixed;left:0;bottom:0;z-index:99999;background:#fff;display:flex;gap:20px;padding:10px'
    links.innerHTML = `<a id="in" href="${location.pathname}">here</a><a id="out" href="https://example.org/x">there</a>`
    document.body.append(links)
  })
  const labels = () =>
    run.electron.evaluate(() => {
      const menu = (globalThis as { popped?: Electron.Menu }).popped
      ;(globalThis as { popped?: Electron.Menu | undefined }).popped = undefined
      return menu?.items.filter((i) => i.visible).map((i) => i.label) ?? null
    })
  await run.page.click('#out', { button: 'right' })
  await run.page.waitForTimeout(500)
  assert.equal((await labels())?.includes('Open in New Window') ?? false, false)
  await run.page.click('#in', { button: 'right' })
  await until(() => run.electron.evaluate(() => (globalThis as { popped?: unknown }).popped !== undefined), 'the menu')
  const second = await added(run, () =>
    run.electron.evaluate(() => (globalThis as { popped?: Electron.Menu }).popped!.items.find((i) => i.label === 'Open in New Window')!.click()),
  )
  await count(run, 2)
  assert.equal(second.url(), run.page.url())
})

test('started once more with --new-window, as the jump list and the launcher do: a new window', async (t) => {
  const { app, run } = await start(t)
  const second = await added(run, async () => {
    const child = spawn(electronPath, ['.', ...args(app.data), '--new-window'], { cwd: appRoot, stdio: 'ignore' })
    await new Promise((resolve) => child.once('exit', resolve))
  })
  await count(run, 2)
  assert.equal(second.isClosed(), false)
})

test('a download goes on while the window that began it closes', async (t) => {
  const { app, run } = await start(t)
  const body = Buffer.alloc(200_000, 'a')
  let held: ServerResponse | undefined
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length, 'content-disposition': 'attachment; filename="big.bin"' })
    res.write(body.subarray(0, 100_000))
    held = res
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => (server.closeAllConnections(), server.close()))
  const target = join(app.dir, 'big.bin')
  await run.electron.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = (async () => {
      ;(globalThis as { chosen?: boolean }).chosen = true
      return { canceled: false, filePath }
    }) as unknown as typeof dialog.showSaveDialog
  }, target)
  await added(run, () => newWindow(run))
  const [, second] = await windows(run)
  await run.electron.evaluate(({ BrowserWindow }, [id, url]) => BrowserWindow.fromId(id)!.webContents.downloadURL(url), [second!.id, `http://127.0.0.1:${(server.address() as AddressInfo).port}/big.bin`] as const)
  await until(() => run.electron.evaluate(() => (globalThis as { chosen?: boolean }).chosen === true), 'the place chosen')
  await close(run, second!.id)
  await count(run, 1)
  held!.end(body.subarray(100_000))
  await until(() => existsSync(target) && readFileSync(target).equals(body), 'the whole file')
  assert.equal((await placePage(run.electron)).isClosed(), false)
})

// As "Close all windows" of a taskbar or a dock does.
test('all windows closed at once: the app quits, and both come back', async (t) => {
  const { app, run } = await start(t)
  await added(run, () => newWindow(run))
  // Long enough for both to be saved.
  await run.page.waitForTimeout(800)
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.close())).catch(() => {})
  await run.exited

  const again = await app.launch()
  await count(again, 2)
})
