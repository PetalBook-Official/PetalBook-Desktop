// Starts that do not go straight through.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { _electron, type ElectronApplication } from 'playwright-core'
import { appRoot, args, editorText, enginePids, listening, newPage, placePage, port, quit, type Run, skipWelcome, startPage, startScreen, trial, type, until } from './helpers.ts'

const engine = join(
  appRoot,
  'vendor-bin',
  `${process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'}-${process.arch}`,
  'engine',
  process.platform === 'win32' ? 'petalbook-engine.exe' : 'petalbook-engine',
)

test('a port that another program took is given up for a new one, which is kept', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  const first = port(app.data)
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  const other = createServer()
  await new Promise<void>((resolve) => other.listen(first, '127.0.0.1', resolve))
  t.after(() => other.close())
  run = await app.launch()
  const saved = JSON.parse(readFileSync(join(app.data, 'app.json'), 'utf8'))
  assert.notEqual(saved.port, first)
  assert.equal(saved.previousPorts, undefined)
  assert.match(run.page.url(), new RegExp(`:${saved.port}/`))
})

// Every window: its number, its place, and whether it is seen.
const allWindows = (electron: ElectronApplication) =>
  electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ id: w.id, bounds: w.getBounds(), visible: w.isVisible() })))

// Another engine holds the data directory until the returned function is called.
async function held(t: TestContext, data: string): Promise<() => Promise<unknown>> {
  const holder = spawn(engine, ['serve', '--data', data, '--listen', '127.0.0.1:0', '--app-launch'], { stdio: 'pipe' })
  t.after(() => holder.kill('SIGKILL'))
  holder.stdin.write(`${randomBytes(32).toString('base64url')}\n`)
  await new Promise((resolve) => holder.stdout.once('data', resolve))
  return () => {
    holder.stdin.end()
    return new Promise((resolve) => holder.once('exit', resolve))
  }
}

// Started while the app cannot get to its page yet, which launch() waits for.
async function startWaiting(t: TestContext, data: string, first?: string): Promise<ElectronApplication> {
  const electron = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron') as string,
    cwd: appRoot,
    chromiumSandbox: true,
    colorScheme: null,
    args: [...(first ? ['-r', first] : []), '.', ...args(data)],
  })
  const child = electron.process()
  t.after(() => child.kill('SIGKILL'))
  return electron
}

test('an engine that cannot start: told in the same window, a report without data paths, then Restart', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  const release = await held(t, app.data)
  const electron = await startWaiting(t, app.data)
  const view = await startPage(electron)
  await until(async () => (await view.locator('#title').innerText()) === 'PetalBook cannot start', 'the failure', 60_000)
  const [window, ...more] = await allWindows(electron)
  assert.deepEqual(more, [])
  assert.deepEqual(await view.locator('button').allInnerTexts(), ['Quit', 'Copy Report', 'Restart'])
  // Neither space nor Enter presses a button.
  assert.equal(await view.evaluate(() => document.activeElement?.id), 'title')
  await view.locator('#copy').click()
  await until(async () => (await view.locator('#copy').innerText()) === 'Copied', 'copied')
  const report = await electron.evaluate(({ clipboard }) => clipboard.readText())
  t.diagnostic(report)
  assert.match(report, /^PetalBook /)
  assert.match(report, /State: crashed/)
  assert.equal(report.includes(app.dir), false, 'a data path in the report')

  // Windows and Linux give the page beneath the keyboard when the window gets
  // it: it is handed back.
  await electron.evaluate(({ BrowserWindow, webContents }) => {
    const view = webContents.getAllWebContents().find((c) => c.getURL().endsWith('start.html'))!
    const focus = view.focus.bind(view)
    view.focus = () => {
      ;(globalThis as { handedBack?: boolean }).handedBack = true
      focus()
    }
    BrowserWindow.getAllWindows()[0]!.emit('focus')
  })
  await until(() => electron.evaluate(() => (globalThis as { handedBack?: boolean }).handedBack === true), 'the keyboard handed back', 2_000)

  await release()
  await view.locator('#restart').click().catch(() => {})
  await placePage(electron)
  assert.deepEqual(await allWindows(electron), [window])
  await electron.close()
})

// The stopped view as it stands, or null when there is none.
const stoppedView = async (run: Pick<Run, 'electron'>) => {
  const view = run.electron.windows().find((w) => w.url().endsWith('crash.html'))
  if (!view) return null
  const [title, button] = await Promise.all([view.locator('#title').innerText(), view.locator('#restart').innerText()]).catch(() => ['', ''])
  return { view, title, button }
}

// A file that runs before the app's own code, in its main process.
function first(dir: string, code: string): string {
  const file = join(dir, 'first.cjs')
  writeFileSync(file, code)
  return file
}

test('Restart with the engine running: a step after it that failed is tried again, each time', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  // The way in fails twice.
  await run.electron.evaluate(({ session }) => {
    const pages = session.fromPartition('persist:local')
    const fetch = pages.fetch.bind(pages)
    let left = 2
    pages.fetch = (...given) => (left-- > 0 ? Promise.reject(new Error('no way in')) : fetch(...given))
  })
  const [pid] = await enginePids(run.electron)
  process.kill(pid!, 'SIGKILL')
  await until(async () => (await stoppedView(run))?.title === 'PetalBook stopped unexpectedly', 'the stopped view')
  for (const time of ['first', 'second']) {
    await (await stoppedView(run))!.view.locator('#restart').click().catch(() => {})
    await until(async () => {
      const now = await stoppedView(run)
      return now?.title === 'PetalBook cannot start' && now.button === 'Restart'
    }, `the ${time} failure told`)
    assert.equal((await enginePids(run.electron)).length, 1)
  }
  await (await stoppedView(run))!.view.locator('#restart').click().catch(() => {})
  await until(async () => (await stoppedView(run)) === null, 'the view gone')
  assert.deepEqual(await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isEnabled())), [true])
  await until(async () => (await run.page.evaluate(async () => (await fetch('/api/spaces')).status).catch(() => 0)) === 200, 'the page let in again')
  await quit(run)
})

test('a first start that fails after the engine is ready: Restart opens the page and the view goes', async (t) => {
  const app = trial()
  t.after(app.clean)
  const code = first(
    app.dir,
    `const http = require('node:http')
     const { request } = http
     let left = 1
     http.request = (url, ...rest) => {
       if (left > 0 && String(url).endsWith('/app/ticket')) { left--; throw new Error('no ticket') }
       return request(url, ...rest)
     }`,
  )
  const electron = await startWaiting(t, app.data, code)
  const view = await startPage(electron)
  await until(async () => (await view.locator('#title').innerText()) === 'PetalBook cannot start', 'the failure told', 60_000)
  const [window] = await allWindows(electron)
  await view.locator('#restart').click().catch(() => {})
  await placePage(electron)
  assert.deepEqual(await allWindows(electron), [window])
  await electron.close()
})

// Reading `performance` while Node loads it, which a debugger's client can do at
// any moment, leaves it undefined for good; then nothing of fetch loads.
test('the app starts, restarts and moves its storage with no `performance` in the main process', async (t) => {
  const app = trial()
  t.after(app.clean)
  const code = first(app.dir, `Object.defineProperty(globalThis, 'performance', { configurable: true, enumerable: true, writable: true, value: undefined })`)
  const run = await app.launch({}, [], code)
  await skipWelcome(run.page)
  await run.page.evaluate(() => localStorage.setItem('pb.trial', 'kept'))
  const [pid] = await enginePids(run.electron)
  process.kill(pid!, 'SIGKILL')
  await until(async () => (await stoppedView(run))?.title === 'PetalBook stopped unexpectedly', 'the stopped view')
  // Another program takes the port, so the page moves to a new one.
  const old = port(app.data)
  const other = createHttpServer((_req, res) => res.end())
  await new Promise<void>((resolve) => other.listen(old, '127.0.0.1', resolve))
  t.after(() => (other.closeAllConnections(), other.close()))
  await (await stoppedView(run))!.view.locator('#restart').click().catch(() => {})
  await until(async () => (await stoppedView(run))?.button !== 'Restarting', 'an answer to Restart', 30_000)
  await until(() => port(app.data) !== old && run.page.url().includes(`:${port(app.data)}/`), 'the page at the new port', 30_000)
  await until(async () => (await stoppedView(run)) === null, 'the view gone')
  assert.equal(await run.page.evaluate(() => localStorage.getItem('pb.trial')), 'kept')
  assert.equal(JSON.parse(readFileSync(join(app.data, 'app.json'), 'utf8')).previousPorts, undefined)
  await quit(run)
})

test('what the page kept under the old port is there under the new one', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  const path = new URL(await newPage(run.page, 'Moving')).pathname
  const [pid] = await enginePids(run.electron)
  assert.ok(pid)
  const crash = run.electron.waitForEvent('window')
  process.kill(pid, 'SIGKILL')
  await type(run.page, ' Kept in the page only.')
  await crash
  await run.page.waitForTimeout(2_000)
  const first = port(app.data)
  // The port goes to another program before the restart: the open page moves.
  const seen: string[] = []
  const other = createHttpServer((req, res) => (seen.push(`${req.method} ${req.url}`), res.end()))
  await new Promise<void>((resolve) => other.listen(first, '127.0.0.1', resolve))
  t.after(() => (other.closeAllConnections(), other.close()))
  const view = run.electron.windows().find((w) => w.url().endsWith('crash.html'))!
  await view.locator('#restart').click().catch(() => {})
  await until(() => port(app.data) !== first && run.page.url().includes(`:${port(app.data)}/`), 'the page at the new port', 30_000)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Kept in the page only.'), 'the text at the new port')
  await run.page.evaluate(() => localStorage.setItem('pb.trial', 'kept'))
  await quit(run)

  // And at a fresh start.
  const second = port(app.data)
  const third = createHttpServer((req, res) => (seen.push(`${req.method} ${req.url}`), res.end()))
  await new Promise<void>((resolve) => third.listen(second, '127.0.0.1', resolve))
  t.after(() => (third.closeAllConnections(), third.close()))
  run = await app.launch()
  assert.notEqual(port(app.data), second)
  assert.equal(await run.page.evaluate(() => localStorage.getItem('pb.trial')), 'kept')
  await run.page.goto(new URL(path, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Kept in the page only.'), 'the text after the second move')
  assert.deepEqual(seen, [], 'nothing was sent to the program on the old port')
  await quit(run)
})

test('a data folder that cannot be made: the message, and no process left (Linux)', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  // A file where the folder should be.
  writeFileSync(app.data, '')
  const child = spawn(createRequire(import.meta.url)('electron') as string, ['.', ...args(join(app.data, 'inside'))], {
    cwd: appRoot,
    env: { ...process.env, TMPDIR: app.dir, ELECTRON_ENABLE_LOGGING: '1' },
  })
  t.after(() => child.kill('SIGKILL'))
  let said = ''
  child.stderr.on('data', (chunk) => (said += chunk))
  if (process.platform === 'linux') {
    const code = await new Promise((resolve, reject) => {
      child.once('exit', (code, signal) => resolve(code ?? signal))
      setTimeout(() => reject(new Error(`still running after 15 s: ${said}`)), 15_000).unref()
    })
    t.diagnostic(`ended with ${code}`)
  } else {
    // The box waits for a person, whom there is none of here: that the app ends
    // after it is in docs/checklist.md.
    await until(() => said.includes('cannot use its data folder'), 'the message')
  }
  assert.match(said, /cannot use its data folder/)
  assert.equal(said.includes('JavaScript error'), false)
})

test('a slow start: one window where it was, in the theme it had, and a line that does not move the mark', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  await quit(await app.launch())
  const settings = join(app.data, 'app.json')
  const place = { x: 120, y: 80, width: 900, height: 640 }
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, 'utf8')), window: { ...place, maximized: false }, theme: 'dark' }))
  const release = await held(t, app.data)
  const electron = await startWaiting(t, app.data)
  const view = await startPage(electron)
  await until(async () => (await allWindows(electron))[0]?.visible === true, 'the window')
  const [window, ...more] = await allWindows(electron)
  assert.deepEqual(more, [])
  assert.deepEqual(window!.bounds, place)
  assert.equal(await view.evaluate(() => getComputedStyle(document.querySelector('main')!).backgroundColor), 'rgb(10, 10, 10)')
  assert.equal(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getBackgroundColor().toLowerCase()), '#0a0a0a')
  await until(async () => (await view.locator('#line').innerText().catch(() => '')) === 'Opening your notes', 'the line')
  const marks = await view.evaluate(() => {
    const where = () => JSON.stringify([...document.querySelectorAll('#mark img')].map((e) => e.getBoundingClientRect()))
    const slow = document.getElementById('slow')!
    const shown = where()
    slow.hidden = true
    const hidden = where()
    slow.hidden = false
    return [shown, hidden]
  })
  assert.equal(marks[0], marks[1])
  await release()
  await placePage(electron)
  assert.deepEqual(await allWindows(electron), [window])
  await electron.close()
})

test('the start screen stays until the page has drawn', async (t) => {
  const app = trial()
  t.after(app.clean)
  // The page loads, and for a while has no heading.
  const code = first(
    app.dir,
    `require('electron').app.on('web-contents-created', (_e, contents) => contents.on('dom-ready', () => {
       if (!contents.getURL().startsWith('http:')) return
       void contents.executeJavaScript(\`{
         const real = document.querySelector.bind(document), from = Date.now()
         document.querySelector = (s) => (s === 'h1' && Date.now() - from < 2500 ? null : real(s))
       }\`)
     }))`,
  )
  const electron = await startWaiting(t, app.data, code)
  const loaded = () => electron.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0]?.webContents
    return contents !== undefined && contents.getURL().startsWith('http:') && !contents.isLoading()
  })
  await until(loaded, 'the page loaded', 60_000)
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.ok(startScreen(electron), 'lifted before the page had drawn')
  await placePage(electron)
  await electron.close()
})

test('a second start while waiting makes no second window; closed, the app ends and leaves no engine', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  await quit(await app.launch())
  const release = await held(t, app.data)
  const electron = await startWaiting(t, app.data)
  const exited = new Promise((resolve) => electron.process().once('exit', resolve))
  await startPage(electron)
  const second = spawn(createRequire(import.meta.url)('electron') as string, ['.', ...args(app.data)], { cwd: appRoot, stdio: 'ignore' })
  assert.equal(await new Promise((resolve) => second.once('exit', resolve)), 0)
  assert.equal((await allWindows(electron)).length, 1)
  await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close()).catch(() => {})
  await exited
  await release()
  await until(async () => !(await listening(port(app.data))), 'no engine left')
})

test('a page whose own process dies while still waited for: no question, and the start goes on', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  await quit(await app.launch())
  const release = await held(t, app.data)
  const electron = await startWaiting(t, app.data)
  await startPage(electron)
  const asked = () => electron.evaluate(() => (globalThis as { asked?: number }).asked ?? 0)
  await electron.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async () => {
      const counted = globalThis as { asked?: number }
      counted.asked = (counted.asked ?? 0) + 1
      return { response: 0, checkboxChecked: false }
    }) as typeof dialog.showMessageBox
  })
  await until(() => electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getURL() === 'about:blank'), 'the empty page')
  await electron.evaluate(
    ({ BrowserWindow }) =>
      new Promise<void>((resolve) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents
        contents.once('render-process-gone', () => resolve())
        contents.forcefullyCrashRenderer()
      }),
  )
  assert.ok(startScreen(electron), 'the start screen is gone')
  await release()
  // Asked in the app: Playwright takes a page that once crashed to be lost.
  await until(
    () =>
      electron.evaluate(async ({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents
        if (!/^http:.*\/s\//.test(contents.getURL()) || contents.isLoading()) return false
        return contents.executeJavaScript(`document.querySelector('h1') !== null`)
      }),
    'the page of the place',
    60_000,
  )
  await until(() => startScreen(electron) === undefined, 'the start screen gone')
  assert.equal(await asked(), 0)
  await electron.close()
})

test('a start screen that begins to leave shows no line after that', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  await quit(await app.launch())
  const release = await held(t, app.data)
  const electron = await startWaiting(t, app.data)
  const view = await startPage(electron)
  // Its script has asked what to say, and waits to say it.
  await view.waitForTimeout(300)
  assert.equal(await view.locator('#slow').isHidden(), true)
  await electron.evaluate(({ webContents }) => webContents.getAllWebContents().find((c) => c.getURL().endsWith('start.html'))!.send('petalbook:start-leave'))
  await view.waitForTimeout(1_500)
  assert.equal(await view.locator('#slow').isHidden(), true)
  await release()
  await electron.close()
})

test('the start screen stays until a slow computer has painted the page', async (t) => {
  const app = trial()
  t.after(app.clean)
  // Each frame of the page takes long.
  const code = first(
    app.dir,
    `require('electron').app.on('web-contents-created', (_e, contents) => contents.on('dom-ready', () => {
       if (!contents.getURL().startsWith('http:')) return
       void contents.executeJavaScript(\`window.requestAnimationFrame = (frame) => setTimeout(() => frame(performance.now()), 1200)\`)
     }))`,
  )
  const electron = await startWaiting(t, app.data, code)
  const heading = () => electron.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0]?.webContents
    if (!contents?.getURL().startsWith('http:') || contents.isLoading()) return false
    return contents.executeJavaScript(`document.querySelector('h1') !== null`)
  })
  await until(heading, 'the heading', 60_000)
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  assert.ok(startScreen(electron), 'lifted before the page was painted')
  await placePage(electron)
  await electron.close()
})
