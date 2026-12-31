// The running app: what the page can and cannot do.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { appRoot, args, enginePids, newPage, port, type Run, skipWelcome, trial, until } from './helpers.ts'

const app = trial()
let run: Run
before(async () => {
  run = await app.launch()
  await skipWelcome(run.page)
})
after(app.clean)

const outside = () => run.electron.evaluate(() => (globalThis as { opened?: string[] }).opened ?? [])

let home = ''

test('first start: the home page, the bridge, and nothing of Node', async () => {
  home = new URL(run.page.url()).pathname
  assert.match(run.page.url(), new RegExp(`^http://127\\.0\\.0\\.1:${port(app.data)}/s/`))
  const seen = await run.page.evaluate(async () => {
    const shell = (window as unknown as { petalbookShell: Record<string, unknown> & { call(n: string, p?: unknown): Promise<unknown> } }).petalbookShell
    const refused = await shell.call('account.signIn').catch((e: unknown) => e)
    const denied = await shell.call('link.openExternal', { url: 'file:///etc/passwd' }).catch((e: unknown) => e)
    return {
      node: [typeof (globalThis as { require?: unknown }).require, typeof (globalThis as { process?: unknown }).process],
      shell: { bridge: shell['bridge'], place: shell['place'], platform: shell['platform'], events: shell['events'] },
      info: await shell.call('shell.info'),
      places: await shell.call('places.list'),
      notices: await shell.call('notices.state'),
      refused,
      denied,
      cookie: document.cookie,
    }
  })
  assert.deepEqual(seen.node, ['undefined', 'undefined'])
  assert.deepEqual(seen.shell, { bridge: 1, place: 'local', platform: 'desktop', events: ['app.focus', 'downloads.changed', 'menu.command', 'nav.open', 'notices.stateChanged', 'update.changed'] })
  assert.equal((seen.info as { bridge: number }).bridge, 1)
  assert.deepEqual((seen.places as { id: string }[]).map((p) => p.id), ['local'])
  assert.equal((seen.refused as { code: string }).code, 'unsupported')
  assert.equal((seen.denied as { code: string }).code, 'denied')
  // Nothing was sent to the system yet.
  assert.deepEqual(seen.notices, { state: 'unknown' })
  assert.equal(seen.cookie.includes('pb_launch'), false)
})

// The web opens its settings on this (apps.md §7.2).
test('the menu’s Settings tells the page to open them', async () => {
  await run.page.evaluate(() => {
    const got: unknown[] = []
    Object.assign(window, { got })
    ;(window as unknown as { petalbookShell: { on(n: string, h: (p: unknown) => void): void } }).petalbookShell.on('menu.command', (p) => got.push(p))
  })
  await until(() => run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('settings')!.enabled), 'the item on')
  // By its id: on macOS it is in the app's own menu, elsewhere under File.
  await run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('settings')!.click())
  const got = () => run.page.evaluate(() => (window as unknown as { got: unknown[] }).got)
  await until(async () => (await got()).length > 0, 'the command')
  assert.deepEqual(await got(), [{ id: 'preferences' }])
})

// The system's dialog and the message box are replaced: none is opened.
test('the menu’s Print… prints a document page, and nothing else', async () => {
  const item = () => run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('print')!.enabled)
  const click = () => run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('print')!.click())
  const printed = () => run.electron.evaluate(() => (globalThis as { printed?: string[] }).printed ?? [])
  await run.electron.evaluate(({ BrowserWindow, dialog }) => {
    const window = BrowserWindow.getAllWindows()[0]!
    const printed: string[] = []
    const told: string[] = []
    Object.assign(globalThis, { printed, told })
    window.webContents.print = (_options, done) => {
      printed.push(window.webContents.getURL())
      Object.assign(globalThis, { printDone: done })
    }
    dialog.showMessageBox = (async (_window: unknown, box: { message: string }) => {
      told.push(box.message)
      return { response: 0, checkboxChecked: false }
    }) as unknown as typeof dialog.showMessageBox
    // No window has the focus without a display.
    BrowserWindow.getFocusedWindow = () => window
    window.emit('focus')
  })
  assert.equal(await item(), false)
  await click()
  await newPage(run.page, 'On paper')
  await until(item, 'the item on')
  await click()
  assert.deepEqual(await printed(), [run.page.url()])
  // It could not start.
  await run.electron.evaluate(() => (globalThis as unknown as { printDone(success: boolean, reason: string): void }).printDone(false, 'Invalid printer settings'))
  await until(async () => (await run.electron.evaluate(() => (globalThis as { told?: string[] }).told ?? [])).length > 0, 'the message')
  assert.deepEqual(await run.electron.evaluate(() => (globalThis as { told?: string[] }).told), ['PetalBook could not print this page. Check that a printer is set up on this computer.'])
  // Without a load, as the page goes about: home has nothing to print.
  await run.page.evaluate((path) => {
    history.pushState({}, '', path)
    dispatchEvent(new PopStateEvent('popstate'))
  }, home)
  await until(async () => !(await item()), 'the item off')
  await click()
  assert.equal((await printed()).length, 1)
})

test('the window is sandboxed, with context isolation and no Node', async () => {
  const prefs = await run.electron.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0]?.webContents as unknown as { getLastWebPreferences(): Electron.WebPreferences }
    const p = contents.getLastWebPreferences()
    return { sandbox: p?.sandbox, contextIsolation: p?.contextIsolation, nodeIntegration: p?.nodeIntegration }
  })
  assert.deepEqual(prefs, { sandbox: true, contextIsolation: true, nodeIntegration: false })
  if (process.platform === 'linux') {
    const pid = await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.getOSProcessId())
    assert.equal(readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--no-sandbox'), false)
    assert.match(readFileSync(`/proc/${pid}/status`, 'utf8'), /Seccomp:\s+2/)
  }
})

test('copying works; notifications, camera and location are denied', async () => {
  // A gesture, without which the page may not copy.
  await run.page.mouse.click(700, 120)
  const seen = await run.page.evaluate(async () => {
    await navigator.clipboard.writeText('copied from the page')
    const camera = await navigator.mediaDevices.getUserMedia({ video: true }).then(() => 'granted', (e: Error) => e.name)
    return { notifications: await Notification.requestPermission(), camera }
  })
  assert.equal(await run.electron.evaluate(({ clipboard }) => clipboard.readText()), 'copied from the page')
  assert.equal(seen.notifications, 'denied')
  assert.notEqual(seen.camera, 'granted')
})

test('links to other sites go to the system; the window stays', async () => {
  await run.electron.evaluate(({ shell }) => {
    const opened: string[] = []
    ;(globalThis as { opened?: string[] }).opened = opened
    shell.openExternal = async (url: string) => void opened.push(url)
  })
  const here = run.page.url()
  await run.page.evaluate(() => {
    window.open('https://example.org/popup', '_blank', 'noopener')
    location.href = 'https://example.org/navigate'
  })
  await run.page.waitForTimeout(500)
  await run.page.evaluate(() => {
    location.href = 'file:///etc/passwd'
  }).catch(() => {})
  await run.page.waitForTimeout(500)
  assert.deepEqual((await outside()).sort(), ['https://example.org/navigate', 'https://example.org/popup'])
  assert.equal(run.page.url(), here)
  assert.equal(run.electron.windows().length, 1)
})

test('a page of the app opened in a new window is a second window, with the same rules', async () => {
  const opened = run.electron.waitForEvent('window')
  // The settings, which are open since the test of their menu item, may have an address of their own.
  await run.page.evaluate((home) => void window.open(`${home}/recent`, '_blank', 'noopener'), home)
  const second = await opened
  await second.waitForSelector('h1')
  assert.equal(await second.evaluate(() => typeof (window as { petalbookShell?: unknown }).petalbookShell), 'object')
  await second.close()
  assert.equal(run.page.isClosed(), false)
})

test('find in page counts the matches', async () => {
  // Named, as the report of an earlier window may still be on its way.
  const opened = run.electron.waitForEvent('window', (w) => w.url().endsWith('find.html'))
  await run.electron.evaluate(({ Menu }) => {
    const edit = Menu.getApplicationMenu()?.items.find((i) => i.label === 'Edit')
    edit?.submenu?.items.find((i) => i.label.startsWith('Find'))?.click()
  })
  const bar = await opened
  await bar.locator('#text').fill('note')
  await until(async () => /^\d+\/[1-9]\d*$/.test(await bar.locator('#count').innerText()), 'a count')
  await bar.locator('#text').press('Escape').catch(() => {})
})

test('the find bar fades out after the page has the keyboard back, and opening it then leaves one', async () => {
  const find = () =>
    run.electron.evaluate(({ Menu }) => {
      const edit = Menu.getApplicationMenu()?.items.find((i) => i.label === 'Edit')
      edit?.submenu?.items.find((i) => i.label.startsWith('Find'))?.click()
    })
  // The shell's views of the bar, and whether the page has the keyboard.
  const state = () =>
    run.electron.evaluate(({ BrowserWindow, webContents }) => ({
      bars: webContents.getAllWebContents().filter((c) => c.getURL().endsWith('find.html')).length,
      shown: BrowserWindow.getAllWindows()[0]!.contentView.children.length,
      page: BrowserWindow.getAllWindows()[0]!.webContents.isFocused(),
    }))
  await until(async () => (await state()).bars === 0, 'no bar')
  const before = (await state()).shown
  const opened = run.electron.waitForEvent('window', (w) => w.url().endsWith('find.html'))
  await find()
  const bar = await opened
  await bar.locator('#text').fill('note')
  // Held half way out, so that what happens meanwhile can be asked about. The
  // answer of its page is taken from it, and the shell is left to its limit.
  await bar.evaluate(() => {
    const animate = Element.prototype.animate
    Element.prototype.animate = function (frames, options) {
      const made = animate.call(this, frames, options)
      made.pause()
      Object.assign(window, { duration: (options as KeyframeAnimationOptions).duration })
      return made
    }
  })
  const fading = await run.electron.evaluate(async ({ BrowserWindow, webContents }) => {
    const bar = webContents.getAllWebContents().find((c) => c.getURL().endsWith('find.html'))!
    await bar.executeJavaScript(`document.getElementById('close').click()`)
    await new Promise((resolve) => setTimeout(resolve, 60))
    return {
      duration: await bar.executeJavaScript('window.duration'),
      shown: BrowserWindow.getAllWindows()[0]!.contentView.children.length,
      page: BrowserWindow.getAllWindows()[0]!.webContents.isFocused(),
    }
  })
  assert.deepEqual(fading, { duration: 150, shown: before + 1, page: true })
  await find()
  await until(async () => JSON.stringify(await state()) === JSON.stringify({ bars: 1, shown: before + 1, page: false }), 'one bar')
  await run.electron.evaluate(({ webContents }) => webContents.getAllWebContents().find((c) => c.getURL().endsWith('find.html'))!.executeJavaScript(`document.getElementById('close').click()`))
  await until(async () => JSON.stringify(await state()) === JSON.stringify({ bars: 0, shown: before, page: true }), 'no bar, and the keyboard on the page')
})

test('a second start focuses the first and starts no engine', async () => {
  const electron = createRequire(import.meta.url)('electron') as string
  const before = await enginePids(run.electron)
  await run.electron.evaluate(({ app }) => {
    app.once('second-instance', () => ((globalThis as { second?: boolean }).second = true))
  })
  const second = spawn(electron, ['.', ...args(app.data)], { cwd: appRoot, stdio: 'ignore' })
  const code = await new Promise<number | null>((resolve) => second.once('exit', resolve))
  assert.equal(code, 0)
  await until(() => run.electron.evaluate(() => (globalThis as { second?: boolean }).second === true), 'the first hearing of it')
  assert.deepEqual(await enginePids(run.electron), before)
  assert.equal(before.length, 1)
})

test('what the page stores survives a restart of the app', async () => {
  await run.page.evaluate(() => localStorage.setItem('pb.trial', 'kept'))
  const child = run.electron.process()
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  // A crash on the way out would lose what was not yet on disk.
  assert.deepEqual([child.exitCode, child.signalCode], [0, null])
  run = await app.launch()
  assert.equal(await run.page.evaluate(() => localStorage.getItem('pb.trial')), 'kept')
})
