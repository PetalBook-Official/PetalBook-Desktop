// Closing, quitting and shutting down while a page is too busy to answer. Chromium waits
// about a second for a page it asks whether it may close, and then closes it unheard.
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Page } from 'playwright-core'
import { bundle } from '../../scripts/bundle.ts'
import { publicHalf } from '../../scripts/updateList.ts'
import { unsentChannel } from '../../src/shared/bridge.ts'
import { appRoot, editorText, enginePids, isStored, listening, newPage, port, quit, type Run, skipWelcome, trial, type, uncaught, until } from './helpers.ts'

const times = [0, 400, 1_500, 4_000]

// Answers every question of the app's with one button, and counts them.
async function answer(run: Run, response: 0 | 1): Promise<void> {
  await run.electron.evaluate(({ dialog }, response) => {
    const seen = globalThis as { asked?: string[]; message?: string }
    seen.asked ??= []
    dialog.showMessageBox = (async (_window: unknown, options: { buttons: string[]; message: string; detail: string }) => {
      seen.asked!.push(options.buttons.join('/'))
      seen.message = `${options.message} ${options.detail}`
      return { response, checkboxChecked: false }
    }) as never
  }, response)
}
const lastMessage = (run: Run) => run.electron.evaluate(() => (globalThis as { message?: string }).message)
const asked = (run: Run) => run.electron.evaluate(() => (globalThis as { asked?: string[] }).asked ?? [])

async function another(run: Run, address: string): Promise<Page> {
  const opened = run.electron.waitForEvent('window')
  await run.page.evaluate((address) => void window.open(address, '_blank', 'noopener'), address)
  const page = await opened
  await page.locator('.ProseMirror').waitFor()
  await until(() => run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => w.isVisible())), 'the window in sight')
  return page
}

// The page does nothing else for so long, from now or from the next key on: that key has
// come to the page, but the page has kept it nowhere yet. Resolves once it has begun.
async function busy(page: Page, ms: number, key?: string): Promise<number> {
  if (ms === 0) {
    if (key) await page.keyboard.press(key)
    return Date.now()
  }
  const began = page.waitForEvent('console', { predicate: (m) => m.text() === 'busy', timeout: 20_000 })
  await page.evaluate(
    ({ ms, key }) => {
      const block = () => {
        console.log('busy')
        for (const end = Date.now() + ms; Date.now() < end; );
      }
      if (key) addEventListener('input', () => queueMicrotask(block), { once: true })
      else setTimeout(block, 20)
    },
    { ms, key },
  )
  if (key) void page.keyboard.press(key).catch(() => {})
  await began
  return Date.now()
}

// From now on: waits until this page last said that it holds text the engine does not have,
// or that all is saved, which it says only after the other.
async function hearing(run: Run, page: Page): Promise<(unsent: boolean) => Promise<number>> {
  await run.electron.evaluate(({ ipcMain }, [channel, url]) => {
    ipcMain.on(channel!, (event, unsent: boolean) => {
      if (event.sender.getURL() === url) Object.assign(globalThis, { said: unsent })
    })
  }, [unsentChannel, page.url()])
  return (unsent) =>
    until(() => run.electron.evaluate((_electron, unsent) => (globalThis as { said?: boolean }).said === unsent, unsent), `the page says ${unsent ? 'that it holds text' : 'that all is saved'}`)
}

const ways = {
  'its button': (run: Run) =>
    run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().toSorted((a, b) => b.id - a.id)[0]!.close()),
  'the menu': (run: Run) =>
    run.electron.evaluate(({ BrowserWindow, Menu }) => {
      const window = BrowserWindow.getAllWindows().toSorted((a, b) => b.id - a.id)[0]!
      const file = Menu.getApplicationMenu()!.items.flatMap((i) => i.submenu?.items ?? [])
      const item = file.find((i) => i.role?.toLowerCase() === 'close')!
      ;(item.click as (...of: unknown[]) => void)({}, window, window.webContents)
    }),
}

for (const [name, close] of Object.entries(ways)) {
  // macOS carries out the item itself, for the window with the keyboard. A run nobody sees
  // has none, and the item's click does nothing: docs/checklist.md has it.
  const skip = name === 'the menu' && process.platform === 'darwin'
  test(`a window closed by ${name} while its page is busy: the text is not lost`, { skip }, async (t) => {
    const app = trial()
    t.after(app.clean)
    const run = await app.launch()
    await skipWelcome(run.page)
    await answer(run, 0)
    const wrong: string[] = []
    for (const ms of times) {
      const address = await newPage(run.page, `Busy ${ms}`)
      await run.page.goto(new URL('/', address).href)
      const page = await another(run, address)
      await type(page, ' Typed just before clos')
      const since = await busy(page, ms, 'E')
      const gone = page.waitForEvent('close', { timeout: 30_000 }).then(() => Date.now() - since)
      await close(run)
      const after = await gone
      await run.page.goto(address)
      await run.page.locator('.ProseMirror').waitFor()
      await run.page.waitForTimeout(1_000)
      const text = await editorText(run.page)
      t.diagnostic(`busy for ${ms} ms: closed after ${after} ms, with ${JSON.stringify(text)}`)
      if (after < ms) wrong.push(`busy for ${ms} ms, closed after ${after} ms`)
      if (!text.includes('Typed just before closE')) wrong.push(`busy for ${ms} ms: ${JSON.stringify(text)}`)
    }
    assert.deepEqual(wrong, [])
    assert.deepEqual(await asked(run), [])
    await quit(run)
  })
}

test('a window with nothing unsent closes at once, and one with a busy page when that answers', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await answer(run, 0)
  const address = await newPage(run.page, 'Nothing unsent')
  for (const ms of [0, 0, 0, ...times]) {
    const page = await another(run, address)
    await busy(page, ms)
    const took = await run.electron.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().toSorted((a, b) => b.id - a.id)[0]!
      const start = performance.now()
      return new Promise<number>((resolve) => {
        window.once('closed', () => resolve(Math.round(performance.now() - start)))
        window.close()
      })
    })
    t.diagnostic(`busy for ${ms} ms: closed in ${took} ms`)
    assert.ok(took < ms + 1_000, `busy for ${ms} ms, closed in ${took} ms`)
  }
  assert.deepEqual(await asked(run), [])
  await quit(run)
})

async function ended(t: TestContext, ms: number, how: (run: Run) => Promise<unknown>): Promise<{ took: number; text: string; asked: string[] }> {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  await answer(run, 0)
  const address = await newPage(run.page, 'Ending')
  await type(run.page, ' Typed just before the en')
  const since = await busy(run.page, ms, 'D')
  const questions = new Promise<string[]>((resolve) => {
    let last: string[] = []
    const look = () => asked(run).then((all) => ((last = all), setTimeout(look, 100)), () => resolve(last))
    void look()
  })
  await how(run).catch(() => {})
  await run.exited
  const took = Date.now() - since
  run = await app.launch()
  await run.page.goto(new URL(new URL(address).pathname, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await run.page.waitForTimeout(1_000)
  const text = await editorText(run.page)
  await quit(run)
  t.diagnostic(`busy for ${ms} ms: ended after ${took} ms, with ${JSON.stringify(text)}`)
  return { took, text, asked: await questions }
}

for (const ms of [1_500, 4_000])
  test(`quitting while a page is busy for ${ms} ms: the text is not lost, and nobody is asked`, async (t) => {
    const end = await ended(t, ms, (run) => run.electron.evaluate(({ app }) => app.quit()))
    assert.ok(end.text.includes('Typed just before the enD'), end.text)
    assert.ok(end.took >= ms, `${end.took} ms`)
    assert.deepEqual(end.asked, [])
  })

test('the system shuts down while a page is busy: the text is not lost, and nobody is asked', async (t) => {
  const end = await ended(t, 1_500, (run) => run.electron.evaluate(({ powerMonitor }) => void powerMonitor.emit('shutdown', { preventDefault: () => {} })))
  assert.ok(end.text.includes('Typed just before the enD'), end.text)
  assert.deepEqual(end.asked, [])
})

test('a page that never answers: asked about once, however often it is closed, and it can go', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await answer(run, 0)
  const address = await newPage(run.page, 'Never')
  const page = await another(run, address)
  // No draft gets through, or the page may have none left to tell of.
  await page.route('**/draft', () => {})
  const says = await hearing(run, page)
  await type(page, ' Unsen')
  await says(true)
  await busy(page, 120_000, 'T')
  const close = () => ways['its button'](run)
  const start = Date.now()
  await close()
  await page.waitForTimeout(500).catch(() => {})
  // Pressed again meanwhile: it does not go by that either.
  await close()
  await until(async () => (await asked(run)).length > 0 || page.isClosed(), 'the question')
  t.diagnostic(`asked after ${Date.now() - start} ms`)
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  assert.equal(page.isClosed(), false)
  assert.deepEqual(await asked(run), ['Keep Open/Close Anyway'])
  // It had told of its text.
  assert.equal(await lastMessage(run), 'This page has changes that are not saved yet. Text being typed is kept on this computer and offered when the page is opened again.')
  // Quitting asks for all, and once.
  await answer(run, 1)
  const thrown = await uncaught(run)
  const again = Date.now()
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  t.diagnostic(`quit after ${Date.now() - again} ms`)
  assert.deepEqual(thrown, [])
})

test('windows whose page cannot be asked close at once: still awaited, failed, or dead', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await answer(run, 0)
  const server = createServer(() => {}).listen(0, '127.0.0.1')
  t.after(() => (server.closeAllConnections(), server.close()))
  await new Promise((resolve) => server.once('listening', resolve))
  const silent = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  // Each in the place of a further window's page, whose window is the app's own.
  const kinds: Record<string, (id: number) => Promise<unknown>> = {
    'still awaited': (id) => run.electron.evaluate(({ BrowserWindow }, { id, silent }) => void BrowserWindow.fromId(id)!.loadURL(silent).catch(() => {}), { id, silent }),
    'failed': (id) => run.electron.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.loadURL('http://127.0.0.1:1/').catch(() => {}), id),
    'died': (id) => run.electron.evaluate(({ BrowserWindow }, id) => {
      const contents = BrowserWindow.fromId(id)!.webContents
      return new Promise<void>((resolve) => (contents.once('render-process-gone', () => resolve()), contents.forcefullyCrashRenderer()))
    }, id),
    'died while asked': (id) => run.electron.evaluate(({ BrowserWindow }, id) => {
      const window = BrowserWindow.fromId(id)!
      void window.webContents.executeJavaScript('for (;;);').catch(() => {})
      setTimeout(() => window.webContents.forcefullyCrashRenderer(), 700)
    }, id),
  }
  const address = await newPage(run.page, 'Others')
  for (const [name, become] of Object.entries(kinds)) {
    await another(run, address)
    const id = await run.electron.evaluate(({ BrowserWindow }) => Math.max(...BrowserWindow.getAllWindows().map((w) => w.id)))
    await become(id)
    const took = await run.electron.evaluate(({ BrowserWindow }, id) => {
      const window = BrowserWindow.fromId(id)!
      const start = Date.now()
      return new Promise<number>((resolve) => (window.once('closed', () => resolve(Date.now() - start)), window.close()))
    }, id)
    t.diagnostic(`${name}: closed in ${took} ms`)
    assert.ok(took < 2_500, `${name}: ${took} ms`)
  }
  // The box about the one that died is another matter.
  assert.equal((await asked(run)).filter((buttons) => buttons.startsWith('Keep Open')).length, 0)
  await quit(run)
})

test('quitting with a dead page, a busy one and an idle one: all go, and nobody is asked', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  // The box of the dead page stays open.
  await run.electron.evaluate(({ dialog }) => {
    dialog.showMessageBox = ((_window: unknown, options: { buttons: string[] }) => (process.stderr.write(`asked: ${options.buttons.join('/')}\n`), new Promise(() => {}))) as never
  })
  let said = ''
  run.electron.process().stderr?.on('data', (chunk) => (said += String(chunk)))
  const address = await newPage(run.page, 'Several')
  const page = await another(run, address)
  await another(run, address)
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().toSorted((a, b) => b.id - a.id)[0]!.webContents.forcefullyCrashRenderer())
  await busy(page, 1_500)
  const start = Date.now()
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  t.diagnostic(`quit after ${Date.now() - start} ms`)
  assert.ok(!said.includes('Keep Open'), said)
})

test('quitting while a window that was closed is asked about: one question, not two', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await run.electron.evaluate(({ dialog }) => {
    const seen = globalThis as { asked?: string[]; answer?: (response: number) => void }
    seen.asked = []
    dialog.showMessageBox = ((_window: unknown, options: { buttons: string[] }) => {
      seen.asked!.push(options.buttons.join('/'))
      return new Promise((resolve) => (seen.answer = (response) => resolve({ response, checkboxChecked: false })))
    }) as never
  })
  const page = await another(run, await newPage(run.page, 'Both'))
  await page.evaluate(() => addEventListener('beforeunload', (e) => e.preventDefault()))
  await ways['its button'](run)
  await until(async () => (await asked(run)).length === 1, 'the question')
  await run.electron.evaluate(({ app }) => app.quit())
  // The other window goes; this one's question holds for the app as well.
  await new Promise((resolve) => setTimeout(resolve, 7_000))
  assert.deepEqual(await asked(run), ['Keep Open/Close Anyway'])
  await run.electron.evaluate(() => (globalThis as { answer?: (response: number) => void }).answer!(0))
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  assert.equal(page.isClosed(), false)
  // The other way round.
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
  await until(async () => (await asked(run)).length === 2, 'the next question')
  await run.electron.evaluate(({ app }) => app.quit())
  await run.electron.evaluate(() => (globalThis as { answer?: (response: number) => void }).answer!(1)).catch(() => {})
  await run.exited
})

test('a page that never answers and told of no text, though a letter was typed: the question says only that, and what may be lost', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await answer(run, 0)
  const page = await another(run, await newPage(run.page, 'Silent'))
  const says = await hearing(run, page)
  await type(page, ' Save')
  await says(false)
  // The page is busy before it can tell of this one.
  await busy(page, 120_000, 'D')
  await ways['its button'](run)
  await until(async () => (await asked(run)).length > 0, 'the question')
  assert.equal(await lastMessage(run), 'This window is not responding. What was typed last may not be saved yet.')
  // Kept open, and only then let go.
  assert.equal(page.isClosed(), false)
  await answer(run, 1)
  await ways['its button'](run)
  await until(() => page.isClosed(), 'the window gone')
  assert.deepEqual(await asked(run), ['Keep Open/Close Anyway', 'Keep Open/Close Anyway'])
  await quit(run)
})

const press = (run: Run, label: string) =>
  run.electron.evaluate(({ Menu }, label) => {
    const item = Menu.getApplicationMenu()!.items.flatMap((i) => i.submenu?.items ?? []).find((i) => i.label === label)!
    ;(item.click as () => void)()
  }, label)

// Asked in the main process: Playwright's page does not outlive the process of its own.
const inPage = (run: Run, expression: string) =>
  run.electron.evaluate(async ({ BrowserWindow }, expression) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents
    if (contents.isCrashed() || contents.isLoading()) return null
    return Promise.race([contents.executeJavaScript(expression), new Promise((resolve) => setTimeout(() => resolve(null), 1_000))])
  }, expression)

// Chromium waits without a limit for a page that is to make way for another, unlike one
// whose window closes. That it does is all that keeps the text here.
for (const label of ['Reload', 'Home'])
  test(`${label} in the menu while the page is busy: the page stays, with the text`, async (t) => {
    const app = trial()
    t.after(app.clean)
    const run = await app.launch()
    await skipWelcome(run.page)
    await answer(run, 0)
    const address = await newPage(run.page, label)
    await type(run.page, ' Typed just before leavin')
    await busy(run.page, 4_000, 'G')
    await press(run, label)
    await until(async () => (await editorText(run.page)).includes('Typed just before leavinG'), 'the text on the page')
    await until(() => isStored(run.page, 'Typed just before leavinG'), 'the draft saved')
    assert.equal(run.page.url(), address)
    assert.deepEqual(await asked(run), [])
    await quit(run)
  })

// Ends the engine; Restart is there.
async function stopped(run: Run): Promise<{ pid: number; view: Page }> {
  const [pid] = await enginePids(run.electron)
  const crash = run.electron.waitForEvent('window')
  process.kill(pid!, 'SIGKILL')
  const view = await crash
  await view.locator('#restart').waitFor()
  return { pid: pid!, view }
}

test('the engine is started again while the page is busy: the text is not lost', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await answer(run, 0)
  const address = await newPage(run.page, 'Engine')
  await type(run.page, ' Typed just before the restar')
  const { view } = await stopped(run)
  await busy(run.page, 6_000, 'T')
  await view.locator('#restart').click().catch(() => {})
  await until(() => isStored(run.page, 'Typed just before the restarT'), 'the draft saved', 30_000)
  assert.ok((await editorText(run.page)).includes('Typed just before the restarT'), await editorText(run.page))
  assert.equal(run.page.url(), address)
  assert.deepEqual(await asked(run), [])
  await quit(run)
})

test('the engine comes back at another port while the page is busy: the text goes along', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await answer(run, 0)
  await newPage(run.page, 'Moved')
  const old = port(app.data)
  await type(run.page, ' Typed just before the por')
  const { view } = await stopped(run)
  await until(async () => !(await listening(old)), 'the port free')
  const other = createServer((_request, response) => response.end()).listen(old, '127.0.0.1')
  t.after(() => (other.closeAllConnections(), other.close()))
  await busy(run.page, 7_000, 'T')
  await view.locator('#restart').click().catch(() => {})
  await until(() => port(app.data) !== old && run.page.url().includes(`:${port(app.data)}/`), 'the page at the new port', 40_000)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Typed just before the porT'), 'the text at the new port')
  assert.deepEqual(await asked(run), [])
  await quit(run)
})

test('the process of a page dies: the copy the page had kept is there after Reload', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await answer(run, 0)
  await newPage(run.page, 'Died')
  // No engine takes it, so the page's own copy is the only one.
  await run.page.evaluate(() => {
    const real = window.fetch
    window.fetch = (what, how) => ((how?.method ?? 'GET') === 'GET' ? real(what, how) : Promise.reject(new TypeError('Failed to fetch')))
  })
  await type(run.page, ' Kept by the page alone.')
  await run.page.waitForTimeout(1_000)
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer())
  await until(async () => (await asked(run)).length === 1, 'the question')
  assert.deepEqual(await asked(run), ['Reload/Close Window'])
  await until(async () => String(await inPage(run, "document.querySelector('.ProseMirror')?.innerText")).includes('Kept by the page alone.'), 'the text')
  await quit(run)
})

test('a new version whose engine stops for the second time, and a window that is kept open: the app goes on, and quits', { skip: process.platform === 'win32' }, async (t) => {
  // The app with an updater, which only the build decides.
  const at = mkdtempSync(join(tmpdir(), 'pb-updating-'))
  t.after(() => rmSync(at, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  const { version } = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8')) as { version: string }
  cpSync(join(appRoot, 'package.json'), join(at, 'package.json'))
  symlinkSync(join(appRoot, 'vendor-bin'), join(at, 'vendor-bin'), 'junction')
  const keys = [publicHalf(generateKeyPairSync('ed25519').privateKey)]
  await bundle({ server: null, updates: { address: 'http://127.0.0.1:9', keys, trial: true }, out: join(at, 'dist') })
  const app = trial(at)
  t.after(app.clean)
  mkdirSync(join(app.data, 'updates'), { recursive: true })
  const previous = { file: join(app.dir, 'before'), sha512: 'a'.repeat(128) }
  writeFileSync(join(app.data, 'updates', 'state.json'), JSON.stringify({ v: 1, serials: {}, left: [], failures: {}, trial: { version, from: '0.0.1', starts: 2, backs: 0, previous } }))
  // This start is not taken for a good one after ten seconds.
  const first = join(app.dir, 'first.cjs')
  writeFileSync(first, 'const real = setTimeout; globalThis.setTimeout = (run, ms, ...given) => real(run, ms === 10_000 ? 3_600_000 : ms, ...given)')
  const run = await app.launch({}, [], first)
  await skipWelcome(run.page)
  await answer(run, 0)
  await newPage(run.page, 'Kept open')
  const [pid] = await enginePids(run.electron)
  process.kill(pid!, 'SIGSTOP')
  await type(run.page, ' Not sent yet.')
  process.kill(pid!, 'SIGKILL')
  await until(async () => (await asked(run)).length > 0, 'the question')
  assert.deepEqual(await asked(run), ['Keep Open/Quit Anyway'])
  const card = () => run.electron.windows().find((w) => w.url().endsWith('crash.html') && !w.isClosed())
  await until(() => card() !== undefined, 'the engine said to have stopped')
  await card()!.locator('#restart').click()
  await until(async () => (await enginePids(run.electron)).some((now) => now !== pid), 'another engine')
  await until(() => isStored(run.page, 'Not sent yet.'), 'the text sent')
  await quit(run)
})

test('the session ends while the engine cannot be stopped: the app is gone all the same', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  // Its process neither goes by itself nor when it is killed, as one that waits for a
  // disk that is gone.
  const first = join(app.dir, 'first.cjs')
  writeFileSync(first, "require('node:child_process').ChildProcess.prototype.kill = () => true")
  const run = await app.launch({}, [], first)
  const [pid] = await enginePids(run.electron)
  process.kill(pid!, 'SIGSTOP')
  t.after(() => process.kill(pid!, 'SIGKILL'))
  await run.electron.evaluate(({ powerMonitor }) => void powerMonitor.emit('shutdown', { preventDefault: () => {} })).catch(() => {})
  let isGone = false
  void run.exited.then(() => (isGone = true))
  await until(() => isGone, 'the app gone')
})
