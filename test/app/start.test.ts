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
import { appRoot, args, editorText, enginePids, fitting, listening, newPage, placePage, port, quit, type Run, skipWelcome, startPage, startScreen, trial, type, until } from './helpers.ts'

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
    // It fails after a moment, as a connection does. At once, the start screen is loaded
    // again while Playwright still attaches to it, which then now and then never ends.
    `const http = require('node:http')
     const { EventEmitter } = require('node:events')
     const { request } = http
     let left = 1
     http.request = (url, ...rest) => {
       if (left === 0 || !String(url).endsWith('/app/ticket')) return request(url, ...rest)
       left--
       const asked = new EventEmitter()
       asked.end = () => setTimeout(() => asked.emit('error', new Error('no ticket')), 1_000)
       return asked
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
  const place = fitting({ x: 120, y: 80, width: 900, height: 640 })
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, 'utf8')), windows: [{ ...place, maximized: false }], theme: 'dark' }))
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

// Once in a page, whoever comes first.
const hearing = `if (!window.hears) {
  window.hears = true
  addEventListener('animationstart', (e) => e.animationName === 'arrive' && console.log('arrived ' + e.target.id + ' ' + getComputedStyle(e.target).animationDuration), true)
}`
// Writes down each part of the start screen that fades in, from its first load on.
const arrivals = `
const { app } = require('electron')
globalThis.arrived = []
app.on('web-contents-created', (_event, contents) => {
  contents.on('console-message', ({ message }) => message.startsWith('arrived ') && globalThis.arrived.push(message.slice(8)))
  contents.on('dom-ready', () => {
    if (!contents.getURL().endsWith('start.html')) return
    void contents.executeJavaScript(${JSON.stringify(hearing)})
  })
})
`

test('the failure and the mark after Restart fade in; the first mark does not', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  await quit(await app.launch())
  const release = await held(t, app.data)
  const electron = await startWaiting(t, app.data, first(app.dir, arrivals))
  const view = await startPage(electron)
  // From the next load on, before the page's own code: what fades in does so in its
  // first frames, which on a slow computer are over before 'dom-ready' is heard of.
  await view.addInitScript(hearing)
  // Of the first load it is seen by what makes it fade.
  assert.equal(await view.locator('#mark').evaluate((mark) => mark.classList.contains('arrive')), false)
  await until(async () => (await view.locator('#title').innerText()) === 'PetalBook cannot start', 'the failure', 60_000)
  const arrived = () => electron.evaluate(() => (globalThis as unknown as { arrived: string[] }).arrived)
  await until(async () => (await arrived()).includes('failed 0.2s'), 'the fade of the failure', 5_000)
  // The line of a slow start may have come before it.
  const before = await arrived()
  assert.deepEqual(before.filter((a) => a !== 'slow 0.2s'), ['failed 0.2s'])
  // With less motion, nothing.
  await view.emulateMedia({ reducedMotion: 'reduce' })
  assert.deepEqual(
    await view.evaluate(() => ['failed', 'slow', 'mark'].map((id) => {
      const e = document.getElementById(id)!
      e.classList.add('arrive')
      return getComputedStyle(e).animationName
    })),
    ['none', 'none', 'none'],
  )
  await view.emulateMedia({ reducedMotion: 'no-preference' })
  assert.equal((await arrived()).some((a) => a.startsWith('mark')), false)
  await release()
  await view.locator('#restart').click().catch(() => {})
  await placePage(electron)
  assert.deepEqual((await arrived()).filter((a) => a.startsWith('mark')), ['mark 0.2s'])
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

test('the start screen’s own process dies while it says that it cannot start: it says so again, each time', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  await quit(await app.launch())
  await held(t, app.data)
  const electron = await startWaiting(t, app.data)
  await startPage(electron)
  // Asked in the app, by the number of its contents: Playwright takes a page
  // that once crashed to be lost.
  const words = (not: number[]) =>
    electron.evaluate(async ({ webContents }, not) => {
      const found = webContents.getAllWebContents().find((c) => c.getURL().endsWith('start.html') && !not.includes(c.id) && !c.isCrashed())
      const title = await found?.executeJavaScript(`document.querySelector('#failed:not([hidden]) h1')?.textContent`)
      return title === 'PetalBook cannot start' ? found!.id : 0
    }, not)
  const dead: number[] = []
  for (let i = 0; i < 3; i++) {
    let id = 0
    await until(async () => (id = await words(dead)) > 0, `the words, time ${i + 1}`, i === 0 ? 60_000 : 10_000)
    if (i === 2) break
    dead.push(id)
    await electron.evaluate(
      ({ webContents }, id) =>
        new Promise<void>((resolve) => {
          const contents = webContents.fromId(id)!
          contents.once('render-process-gone', () => resolve())
          contents.forcefullyCrashRenderer()
        }),
      id,
    )
  }
  await electron.close()
})

test('an engine that stops while the start screen fades: after Restart, a page that dies is still waited for', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  // The page has no heading for a while, and the engine stops as the fade begins.
  const code = first(
    app.dir,
    `require('electron').app.on('web-contents-created', (_e, contents) => {
       const send = contents.send.bind(contents)
       contents.send = (channel, ...given) => {
         if (channel === 'petalbook:start-leave' && globalThis.victim) {
           process.kill(globalThis.victim, 'SIGKILL')
           globalThis.victim = 0
           // Not told to fade, it is waited for as long as a fade may take.
           return
         }
         return send(channel, ...given)
       }
       contents.on('dom-ready', () => {
         if (!contents.getURL().startsWith('http:')) return
         void contents.executeJavaScript(\`{
           const real = document.querySelector.bind(document), from = Date.now()
           document.querySelector = (s) => (s === 'h1' && Date.now() - from < 4000 ? null : real(s))
         }\`)
       })
     })`,
  )
  const electron = await startWaiting(t, app.data, code)
  const loaded = () =>
    electron.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0]?.webContents
      return contents !== undefined && contents.getURL().startsWith('http:') && !contents.isLoading()
    })
  await until(loaded, 'the page loaded', 60_000)
  const [pid] = await enginePids(electron)
  await electron.evaluate(({ dialog }, pid) => {
    const counted = globalThis as { victim?: number; asked?: number }
    counted.victim = pid
    dialog.showMessageBox = (async () => {
      counted.asked = (counted.asked ?? 0) + 1
      return { response: 0, checkboxChecked: false }
    }) as typeof dialog.showMessageBox
  }, pid!)
  const view = await startPage(electron)
  await until(async () => (await view.locator('#title').innerText().catch(() => '')) === 'PetalBook cannot start', 'the failure told')
  // At once, while the fade is still waited for.
  await view.locator('#restart').click()
  await until(async () => (await enginePids(electron)).some((now) => now !== pid), 'another engine')
  await until(loaded, 'the page loaded again', 60_000)
  await electron.evaluate(
    ({ BrowserWindow }) =>
      new Promise<void>((resolve) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents
        contents.once('render-process-gone', () => resolve())
        contents.forcefullyCrashRenderer()
      }),
  )
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(await electron.evaluate(() => (globalThis as { asked?: number }).asked ?? 0), 0, 'the page was taken to have drawn')
  assert.ok(startScreen(electron), 'the start screen is gone')
  await until(() => startScreen(electron) === undefined, 'the start screen gone', 60_000)
  await electron.close()
})

test('the process of a page dies while it still loads: it is loaded once more', async (t) => {
  const app = trial()
  t.after(app.clean)
  // The first time only, once its address is there and the rest is on its way. The load
  // fails before the death is told.
  const code = first(
    app.dir,
    `let died = false
     require('electron').app.on('web-contents-created', (_e, contents) => {
       contents.on('did-navigate', (_event, url) => {
         if (died || !url.startsWith('http:')) return
         died = true
         process.kill(contents.getOSProcessId(), 'SIGKILL')
       })
     })`,
  )
  const electron = await startWaiting(t, app.data, code)
  // Asked in the main process: Playwright's page does not outlive its first process.
  await until(
    () =>
      electron.evaluate(async ({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0]?.webContents
        if (!contents || contents.isCrashed() || contents.isLoading() || !contents.getURL().includes('/s/')) return false
        return (await contents.executeJavaScript("document.querySelector('h1') !== null")) as boolean
      }),
    'the page, loaded once more',
    60_000,
  )
  await until(() => startScreen(electron) === undefined, 'the start screen gone')
  await electron.close()
})

// As when the process of a page is killed just as the load begins: now and then nobody
// is told, and the load has no end.
const silent = (times: number) => `let left = ${times}
  require('electron').app.on('web-contents-created', (_e, contents) => {
    const load = contents.loadURL.bind(contents)
    const own = (url, ...given) => (url.startsWith('http:') && left-- > 0 ? new Promise(() => {}) : load(url, ...given))
    contents.loadURL = own
  })
  require('electron').app.on('browser-window-created', (_e, window) => {
    window.loadURL = (...given) => window.webContents.loadURL(...given)
  })
  // The limits are a tenth.
  const real = setTimeout
  globalThis.setTimeout = (run, ms, ...given) => real(run, ms === 10_000 || ms === 30_000 ? ms / 10 : ms, ...given)`

test('a load that never begins, and of which nothing is told: the page is loaded once more', async (t) => {
  const app = trial()
  t.after(app.clean)
  const electron = await startWaiting(t, app.data, first(app.dir, silent(1)))
  await placePage(electron)
  await electron.close()
})

test('a second load that never begins: the start screen says that it cannot start, and Restart helps', async (t) => {
  const app = trial()
  t.after(app.clean)
  const electron = await startWaiting(t, app.data, first(app.dir, silent(2)))
  // The second try has a window of its own.
  const title = () => startScreen(electron)?.locator('#title').innerText({ timeout: 1_000 }).catch(() => '')
  await until(async () => (await title()) === 'PetalBook cannot start', 'the failure told', 60_000)
  assert.equal((await allWindows(electron)).length, 1)
  await startScreen(electron)!.locator('#restart').click()
  await placePage(electron)
  await electron.close()
})

test('the line of a slow start fits a low window, and higher ones are as they were', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  await quit(await app.launch())
  await held(t, app.data)
  const electron = await startWaiting(t, app.data)
  const view = await startPage(electron)
  await until(async () => (await view.locator('#line').innerText().catch(() => '')) === 'Opening your notes', 'the line')
  // The view is given the height, whatever the smallest window allows.
  const at = async (height: number) => {
    await electron.evaluate(({ BrowserWindow }, height) => {
      const window = BrowserWindow.getAllWindows()[0]!
      window.contentView.children.at(-1)!.setBounds({ x: 0, y: 0, width: window.getContentSize()[0]!, height })
    }, height)
    await until(async () => (await view.evaluate(() => innerHeight)) === height, `${height} high`)
    return view.evaluate(() => ['#mark img', '.bar', '#line'].map((s) => document.querySelector(s)!.getBoundingClientRect()).map(({ top, bottom }) => ({ top, bottom })))
  }
  const [mark, bar, line] = await at(768)
  t.diagnostic(JSON.stringify([mark, bar, line]))
  // 32 px below the mark, which is in the middle.
  assert.equal(bar!.top, 768 - mark!.top + 32)
  for (const height of [304, 280]) {
    const [, , line] = await at(height)
    assert.ok(line!.bottom <= height, `the line ends at ${line!.bottom} of ${height}`)
  }
  await electron.close()
})

// The cards of a stop, one for each window that has one.
const cards = (electron: ElectronApplication) => electron.windows().filter((w) => w.url().endsWith('crash.html') && !w.isClosed())

async function stopEngine(run: Pick<Run, 'electron'>): Promise<void> {
  const [pid] = await enginePids(run.electron)
  process.kill(pid!, 'SIGKILL')
}

const stoppedTitle = 'PetalBook stopped unexpectedly'

const titles = (electron: ElectronApplication) => Promise.all(cards(electron).map((view) => view.locator('#title').innerText().catch(() => '')))

async function stopped(run: Pick<Run, 'electron'>, windows = 1): Promise<void> {
  await stopEngine(run)
  await until(async () => (await titles(run.electron)).filter((title) => title === stoppedTitle).length === windows, `the card in ${windows}`)
}

// The way in after a start waits until letIn is called. answered: then it says
// yes without asking, as to an engine that is still there.
const holdTheWayIn = (electron: ElectronApplication, answered = false) =>
  electron.evaluate(({ session }, answered) => {
    const pages = session.fromPartition('persist:local')
    const fetch = pages.fetch.bind(pages)
    const held = globalThis as { asked?: boolean; letIn?: () => void }
    const wait = new Promise<void>((resolve) => (held.letIn = resolve))
    pages.fetch = async (...given) => {
      held.asked = true
      await wait
      return answered ? new Response('') : fetch(...given)
    }
  }, answered)
const askedIn = (electron: ElectronApplication) => electron.evaluate(() => (globalThis as { asked?: boolean }).asked === true)
const letIn = (electron: ElectronApplication) => electron.evaluate(() => (globalThis as { letIn?: () => void }).letIn!())

test('an engine that stops: a card in the middle of the window, not a window of its own', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  const windows = await allWindows(run.electron)
  await stopped(run)
  assert.equal((await allWindows(run.electron)).length, windows.length)
  const [view] = cards(run.electron)
  // Over all of the window, with the card in its middle.
  const centred = async () => {
    const { content, over } = await run.electron.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!
      const [width = 0, height = 0] = window.getContentSize()
      return { content: { x: 0, y: 0, width, height }, over: window.contentView.children.at(-1)!.getBounds() }
    })
    const card = await view!.evaluate(() => {
      const { x, y, width, height } = document.querySelector('main')!.getBoundingClientRect()
      return { x: x + width / 2, y: y + height / 2 }
    })
    return JSON.stringify(over) === JSON.stringify(content) && Math.abs(card.x - content.width / 2) <= 1 && Math.abs(card.y - content.height / 2) <= 1
  }
  await until(centred, 'the card in the middle')
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(720, 560))
  await until(() => run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getSize()[0] === 720), 'resized')
  await until(centred, 'the card in the middle after a resize')
  assert.deepEqual(
    await view!.evaluate(() => {
      const card = document.querySelector('main')!
      return [card.getAttribute('role'), card.getAttribute('aria-modal'), getComputedStyle(card).borderTopLeftRadius]
    }),
    ['alertdialog', 'true', '14px'],
  )
  await quit(run)
})

test('the dim fades with the card, and the page beneath is blurred only meanwhile', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  // A page that will not be loaded again keeps its document.
  await run.page.evaluate(() => {
    ;(window as unknown as { marker?: number }).marker = 1
    window.addEventListener('beforeunload', (e) => e.preventDefault())
  })
  await run.page.locator('h1').first().click({ force: true })
  const blur = () => run.page.evaluate(() => getComputedStyle(document.documentElement, '::after').backdropFilter)
  await stopped(run)
  await until(async () => (await blur()) === 'blur(4px)', 'the page blurred')
  const [view] = cards(run.electron)
  await view!.emulateMedia({ reducedMotion: 'no-preference' })
  await view!.waitForTimeout(500)
  const fading = await view!.evaluate(() => {
    document.body.classList.add('leave')
    const [dim] = document.body.getAnimations()
    const running = dim?.playState === 'running'
    dim?.pause()
    if (dim) dim.currentTime = 50
    const ground = getComputedStyle(document.body).backgroundColor
    document.body.classList.remove('leave')
    return { running, ground }
  })
  assert.ok(fading.running, 'the dim vanished at once')
  assert.notEqual(fading.ground, 'rgba(0, 0, 0, 0)')
  // The blur on its way out, held half way and read there. No frames are drawn
  // for sure here, so it is the animation that is asked.
  await run.page.evaluate(() => {
    const look = setInterval(() => {
      const away = document.getAnimations().find((a) => (a as CSSAnimation).animationName === 'petalbook-unblur')
      if (!away) return
      clearInterval(look)
      away.pause()
      away.currentTime = 75
      const half = getComputedStyle(document.documentElement, '::after').backdropFilter
      Object.assign(window, { unblur: [away.effect!.getTiming().duration, half] })
    }, 5)
  })
  await cards(run.electron)[0]!.locator('#restart').click()
  await until(() => cards(run.electron).length === 0, 'the card gone')
  await until(async () => (await blur()) === 'none', 'the blur gone')
  const [duration, half] = await run.page.evaluate(() => (window as unknown as { unblur?: [number, string] }).unblur ?? [0, 'none'])
  assert.equal(duration, 150)
  assert.match(half, /^blur\((?!0px|4px)/)
  assert.equal(await run.page.evaluate(() => (window as unknown as { marker?: number }).marker), 1)
  // Also asked to quit, it keeps the page: answered so that the run ends.
  await run.electron.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as never
  })
  await quit(run)
})

test('the card’s own process dies again and again: the card comes back, and Reload leaves the page', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  const address = run.page.url()
  await stopped(run)
  // Asked in the app, by the number of its contents: Playwright takes a page
  // that once crashed to be lost.
  const card = (not: number[]) =>
    run.electron.evaluate(async ({ webContents }, not) => {
      const found = webContents.getAllWebContents().find((c) => c.getURL().endsWith('crash.html') && !not.includes(c.id) && !c.isCrashed())
      const title = await found?.executeJavaScript(`document.querySelector('main:not([hidden]) h1')?.textContent`)
      return title ? found!.id : 0
    }, not)
  const dead: number[] = []
  for (let i = 0; i < 3; i++) {
    let id = 0
    await until(async () => (id = await card(dead)) > 0, `card ${i + 1}`)
    if (i === 2) break
    dead.push(id)
    await run.electron.evaluate(({ webContents, Menu, BrowserWindow }, { id, reload }) => {
      const contents = webContents.fromId(id)!
      return new Promise<void>((resolve) => {
        contents.once('render-process-gone', () => {
          // At once, before the card is back.
          setImmediate(() => {
            if (reload) {
              const item = Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []).find((i) => i.label === 'Reload')!
              const window = BrowserWindow.getAllWindows()[0]!
              item.click(undefined, window, window.webContents)
            }
            resolve()
          })
        })
        contents.forcefullyCrashRenderer()
      })
    }, { id, reload: i === 1 })
  }
  await run.page.waitForTimeout(1_000)
  assert.equal(run.page.url(), address)
  await run.electron.evaluate(({ webContents }, id) => webContents.fromId(id)!.executeJavaScript(`document.getElementById('restart').click()`), await card(dead))
  await until(async () => (await run.page.evaluate(async () => (await fetch('/api/spaces')).status).catch(() => 0)) === 200, 'the page answers')
  await quit(run)
})

test('two windows: a card in each, and Restart in one serves both', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  const opened = run.electron.waitForEvent('window')
  await run.page.evaluate(() => void window.open('/', '_blank', 'noopener'))
  const other = await opened
  await other.waitForSelector('h1')
  await stopped(run, 2)
  await holdTheWayIn(run.electron)
  await cards(run.electron)[0]!.locator('#restart').click()
  await until(async () => {
    const labels = await Promise.all(cards(run.electron).map((view) => view.locator('#restart').innerText()))
    return labels.join() === 'Restarting,Restarting'
  }, 'both say that it restarts')
  await until(() => askedIn(run.electron), 'the way in asked for')
  await letIn(run.electron)
  await until(() => cards(run.electron).length === 0, 'both cards gone')
  for (const page of [run.page, other]) await until(async () => (await page.evaluate(async () => (await fetch('/api/spaces')).status).catch(() => 0)) === 200, 'the page answers')
  await quit(run)
})

test('with the card shown, the menu does nothing to the page beneath', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  const address = await newPage(run.page, 'Beneath')
  await run.page.evaluate(() => ((window as unknown as { marker?: number }).marker = 1))
  await stopped(run)
  const before = run.electron.windows().length
  for (const label of ['Reload', 'Find in Page…', 'Downloads', 'Zoom In', 'Home', 'Back']) {
    await run.electron.evaluate(({ Menu, BrowserWindow }, label) => {
      const item = Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []).find((i) => i.label === label)!
      const window = BrowserWindow.getAllWindows()[0]!
      item.click(undefined, window, window.webContents)
    }, label)
  }
  await run.page.waitForTimeout(1_000)
  assert.equal(run.page.url(), address)
  assert.equal(await run.page.evaluate(() => (window as unknown as { marker?: number }).marker), 1)
  assert.equal(await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getZoomFactor()), 1)
  assert.equal(run.electron.windows().length, before)
  await quit(run)
})

test('the card has the keyboard only with its window; Tab stays in it and Escape does nothing', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await run.electron.evaluate(({ app, BrowserWindow }) => {
    const seen = globalThis as { focused?: number }
    seen.focused = 0
    BrowserWindow.getAllWindows()[0]!.isFocused = () => false
    app.on('web-contents-created', (_event, contents) => {
      const focus = contents.focus.bind(contents)
      contents.focus = () => {
        seen.focused!++
        focus()
      }
    })
  })
  const focused = () => run.electron.evaluate(() => (globalThis as { focused?: number }).focused!)
  await stopped(run)
  await run.page.waitForTimeout(500)
  assert.equal(await focused(), 0, 'it took the keyboard from another program')
  await run.electron.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!
    window.isFocused = () => true
    window.emit('focus')
  })
  await until(async () => (await focused()) > 0, 'the keyboard with the window', 2_000)

  const [view] = cards(run.electron)
  const active = () => view!.evaluate(() => document.activeElement?.id)
  assert.equal(await active(), 'title')
  // As a keyboard's keys come.
  const press = (keyCode: string) =>
    run.electron.evaluate(({ webContents }, keyCode) => {
      const card = webContents.getAllWebContents().find((c) => c.getURL().endsWith('crash.html'))!
      card.sendInputEvent({ type: 'keyDown', keyCode })
      card.sendInputEvent({ type: 'keyUp', keyCode })
    }, keyCode)
  for (const id of ['quit', 'copy', 'restart', 'quit']) {
    await press('Tab')
    await until(async () => (await active()) === id, `Tab to ${id}`, 2_000)
  }
  await press('Escape')
  await view!.waitForTimeout(500)
  assert.deepEqual(await titles(run.electron), [stoppedTitle])
  assert.equal((await enginePids(run.electron)).length, 0)
  await quit(run)
})

test('the engine stops again while Restart is under way: the card stays, and Restart works', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await stopped(run)
  await holdTheWayIn(run.electron, true)
  await cards(run.electron)[0]!.locator('#restart').click()
  await until(() => askedIn(run.electron), 'the way in asked for')
  await stopEngine(run)
  const label = () => cards(run.electron)[0]!.locator('#restart').innerText()
  await until(async () => (await label()) === 'Restart', 'told of the second stop')
  await letIn(run.electron)
  await run.page.waitForTimeout(1_500)
  assert.deepEqual(await titles(run.electron), [stoppedTitle])
  assert.equal(await label(), 'Restart')
  await cards(run.electron)[0]!.locator('#restart').click()
  await until(() => cards(run.electron).length === 0, 'the card gone')
  await quit(run)
})

test('the process of the page beneath the card dies: no question, and Restart brings the page', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await run.electron.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async () => {
      ;(globalThis as { boxes?: number }).boxes = 1
      return { response: 0, checkboxChecked: false }
    }) as typeof dialog.showMessageBox
  })
  await stopped(run)
  await run.electron.evaluate(
    ({ BrowserWindow }) =>
      new Promise<void>((resolve) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents
        contents.once('render-process-gone', () => resolve())
        contents.forcefullyCrashRenderer()
      }),
  )
  await cards(run.electron)[0]!.locator('#restart').click()
  await until(() => cards(run.electron).length === 0, 'the card gone')
  await until(
    () =>
      run.electron.evaluate(async ({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents
        return !contents.isCrashed() && !contents.isLoading() && contents.executeJavaScript(`document.querySelector('h1') !== null`)
      }),
    'the page back',
  )
  assert.equal(await run.electron.evaluate(() => (globalThis as { boxes?: number }).boxes ?? 0), 0)
  await quit(run)
})

test('with reduced motion the card comes and goes without a fade', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await stopped(run)
  const [view] = cards(run.electron)
  const animation = () => view!.evaluate(() => getComputedStyle(document.querySelector('main')!).animationName)
  await view!.emulateMedia({ reducedMotion: 'no-preference' })
  assert.notEqual(await animation(), 'none')
  await view!.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await animation(), 'none')
  await view!.locator('#restart').click()
  await until(() => cards(run.electron).length === 0, 'the card gone')
  await quit(run)
})
