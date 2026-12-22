// The running app: what the page can and cannot do.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { appRoot, args, enginePids, port, type Run, skipWelcome, standing, trial, until } from './helpers.ts'

const app = trial()
let run: Run
before(async () => {
  run = await app.launch()
  await skipWelcome(run.page)
})
after(app.clean)

const outside = () => run.electron.evaluate(() => (globalThis as { opened?: string[] }).opened ?? [])

test('first start: the home page, the bridge, and nothing of Node', async () => {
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
      refused,
      denied,
      cookie: document.cookie,
    }
  })
  assert.deepEqual(seen.node, ['undefined', 'undefined'])
  assert.deepEqual(seen.shell, { bridge: 1, place: 'local', platform: 'desktop', events: ['app.focus'] })
  assert.equal((seen.info as { bridge: number }).bridge, 1)
  assert.deepEqual((seen.places as { id: string }[]).map((p) => p.id), ['local'])
  assert.equal((seen.refused as { code: string }).code, 'unsupported')
  assert.equal((seen.denied as { code: string }).code, 'denied')
  assert.equal(seen.cookie.includes('pb_launch'), false)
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
  await run.page.evaluate(() => void window.open(`${location.pathname}/recent`.replace('//', '/'), '_blank', 'noopener'))
  const second = await opened
  await second.waitForSelector('h1')
  assert.equal(await second.evaluate(() => typeof (window as { petalbookShell?: unknown }).petalbookShell), 'object')
  await second.close()
  assert.equal(run.page.isClosed(), false)
})

test('a file download from the engine is saved where the dialog says', async () => {
  const target = join(app.dir, 'saved.bin')
  await run.electron.evaluate(({ session }, target) => {
    session.fromPartition('persist:local').once('will-download', (_event, item) => {
      ;(globalThis as { suggested?: string | undefined }).suggested = item.getSaveDialogOptions().defaultPath
      ;(globalThis as { dialogTitle?: string | undefined }).dialogTitle = item.getSaveDialogOptions().title
      item.setSavePath(target)
      const seen = ((globalThis as { downloads?: string[] }).downloads = [`started ${item.getURL().split('/').at(-1)}`])
      item.once('done', (_done, state) => seen.push(`${state} ${item.getReceivedBytes()}/${item.getTotalBytes()} ${item.getLastModifiedTime()}`))
    })
  }, target)
  const url = await run.page.evaluate(async () => {
    const space = location.pathname.split('/')[2]
    const made = await (await fetch(`/api/spaces/${space}/pages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"meta":{"title":"With a file"}}' })).json()
    const asset = await (
      await fetch(`/api/spaces/${space}/pages/${made.meta.id}/assets?name=data.bin`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'the bytes' })
    ).json()
    return `/api/spaces/${space}/files${asset.path}`
  })
  await run.page.evaluate((url) => {
    location.href = url
  }, url)
  await until(() => existsSync(target) && readFileSync(target, 'utf8') === 'the bytes', 'the saved file').catch(async (error: Error) => {
    const state = await standing(run)
    if (state !== 'the main process answers') {
      // Nothing after this can work, and nothing would end.
      process.kill(run.pid, 'SIGKILL')
      throw new Error(`${error.message}; ${state}`)
    }
    throw new Error(`${error.message}; ${JSON.stringify(await run.electron.evaluate(() => (globalThis as { downloads?: string[] }).downloads ?? 'no download'))}`)
  })
  assert.match((await run.electron.evaluate(() => (globalThis as { suggested?: string }).suggested)) ?? '', /data-[0-9a-f]{8}\.bin$/)
  // Without one, Windows shows the engine's address.
  assert.equal(await run.electron.evaluate(() => (globalThis as { dialogTitle?: string }).dialogTitle), 'Save As')
})

test('a text file opened in a window has its name as title, and Save File As saves it from both menus', async () => {
  const item = () => run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('saveFile')?.enabled)
  assert.equal(await item(), false)
  const opened = run.electron.waitForEvent('window')
  await run.page.evaluate(async () => {
    const space = location.pathname.split('/')[2]
    const made = await (await fetch(`/api/spaces/${space}/pages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"meta":{"title":"Text"}}' })).json()
    const asset = await (
      await fetch(`/api/spaces/${space}/pages/${made.meta.id}/assets?name=words.txt`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'some words' })
    ).json()
    window.open(`/api/spaces/${space}/files${asset.path}`, '_blank', 'noopener')
  })
  const second = await opened
  await until(async () => (await second.locator('body').innerText()) === 'some words', 'the text')
  const titles = () => run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()))
  await until(async () => (await titles()).some((t) => /^words-[0-9a-f]{8}\.txt$/.test(t)), 'the title')
  const target = join(app.dir, 'words.txt')
  await run.electron.evaluate(({ BrowserWindow, Menu, session }, target) => {
    session.fromPartition('persist:local').once('will-download', (_event, item) => item.setSavePath(target))
    // No window has the focus without a display.
    const window = BrowserWindow.getAllWindows().find((w) => w.getTitle().endsWith('.txt'))!
    BrowserWindow.getFocusedWindow = () => window
    window.emit('focus')
    Menu.getApplicationMenu()?.getMenuItemById('saveFile')?.click()
  }, target)
  assert.equal(await item(), true)
  await until(() => existsSync(target) && readFileSync(target, 'utf8') === 'some words', 'the saved file')
  // A right click on a window behind: macOS leaves the focus where it was.
  const clicked = join(app.dir, 'clicked.txt')
  const visible = await run.electron.evaluate(({ BrowserWindow, Menu, session }, clicked) => {
    session.fromPartition('persist:local').once('will-download', (_event, item) => item.setSavePath(clicked))
    const window = BrowserWindow.getAllWindows().find((w) => w.getTitle().endsWith('.txt'))!
    BrowserWindow.getFocusedWindow = () => BrowserWindow.getAllWindows().find((w) => w !== window)!
    const popup = Menu.prototype.popup
    let shown: Electron.Menu | undefined
    Menu.prototype.popup = function () {
      shown = this
    }
    window.webContents.emit('context-menu', {}, { isEditable: false, selectionText: '', dictionarySuggestions: [] })
    Menu.prototype.popup = popup
    const save = shown?.items[0]
    save?.click()
    return save?.visible
  }, clicked)
  assert.equal(visible, true)
  await until(() => existsSync(clicked) && readFileSync(clicked, 'utf8') === 'some words', 'the file of the clicked window saved', 5_000)
  await run.electron.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getFocusedWindow = () => null
  })
  await second.close()
  await until(async () => (await item()) === false, 'the item off again')
})

for (const [how, broken] of [
  ['the connection drops', true],
  ['the server refuses', false],
] as const) {
  test(`a download that fails is told once, without holding up the app: ${how}`, async (t) => {
    const server = createServer((_request, response) => {
      if (!broken) return void response.writeHead(403).end()
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="big.bin"', 'content-length': '1000000' })
      response.write('x'.repeat(1000), () => response.destroy())
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/big.bin`
    await run.electron.evaluate(({ BrowserWindow, dialog, session }, { url, target }) => {
      const seen = { told: [] as string[], progress: [] as number[], ended: 0 }
      Object.assign(globalThis, { seen, before: { box: dialog.showMessageBox, error: dialog.showErrorBox } })
      // The blocking box would stop the main process, and with it the page.
      dialog.showErrorBox = (title) => void seen.told.push(`blocking: ${title}`)
      dialog.showMessageBox = ((...given: unknown[]) => {
        const options = given.at(-1) as { message: string; detail?: string }
        seen.told.push(`${options.message}: ${options.detail}`)
        return Promise.resolve({ response: 0, checkboxChecked: false })
      }) as typeof dialog.showMessageBox
      BrowserWindow.getAllWindows()[0]!.setProgressBar = (value) => void seen.progress.push(value)
      const places = session.fromPartition('persist:local')
      places.once('will-download', (_event, item) => {
        item.setSavePath(target)
        item.once('done', () => seen.ended++)
      })
      BrowserWindow.getAllWindows()[0]!.webContents.downloadURL(url)
    }, { url, target: join(app.dir, `failed-${broken}.bin`) })
    const seen = () => run.electron.evaluate(() => (globalThis as unknown as { seen: { told: string[]; progress: number[]; ended: number } }).seen)
    await until(async () => (await seen()).told.length > 0, 'the message')
    await until(async () => (await seen()).ended === 1, 'the end of the download')
    const { told, progress } = await seen()
    await run.electron.evaluate(({ dialog }) => {
      const { box, error } = (globalThis as unknown as { before: { box: typeof dialog.showMessageBox; error: typeof dialog.showErrorBox } }).before
      Object.assign(dialog, { showMessageBox: box, showErrorBox: error })
    })
    assert.deepEqual(told, ['The download did not finish: big.bin'])
    // Whatever was drawn on the icon is taken away again.
    if (progress.length > 0) assert.equal(progress.at(-1), -1)
  })
}

test('a download that drops once and goes on is not given up', async (t) => {
  const whole = 'x'.repeat(200_000)
  let requests = 0
  const server = createServer((request, response) => {
    const from = Number(/bytes=(\d+)-/.exec(request.headers.range ?? '')?.[1] ?? 0)
    const headers = { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes', etag: '"1"', 'content-length': String(whole.length - from) }
    response.writeHead(from ? 206 : 200, from ? { ...headers, 'content-range': `bytes ${from}-${whole.length - 1}/${whole.length}` } : headers)
    if (requests++ > 0) return void response.end(whole.slice(from))
    response.write(whole.slice(0, 100_000), () => setTimeout(() => response.destroy(), 200))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const target = join(app.dir, 'resumed.bin')
  await run.electron.evaluate(({ BrowserWindow, session }, { url, target }) => {
    session.fromPartition('persist:local').once('will-download', (_event, item) => {
      item.setSavePath(target)
      item.once('done', (_done, state) => ((globalThis as { resumed?: string }).resumed = state))
    })
    BrowserWindow.getAllWindows()[0]!.webContents.downloadURL(url)
  }, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/resumed.bin`, target })
  const state = () => run.electron.evaluate(() => (globalThis as { resumed?: string }).resumed)
  await until(async () => (await state()) !== undefined, 'the end of the download')
  assert.equal(await state(), 'completed')
  assert.equal(readFileSync(target, 'utf8') === whole, true)
  assert.ok(requests > 1)
})

test('only a download that takes a while shows its progress on the icon', async () => {
  // On macOS drawing on the Dock icon waits for a service of the system, and the
  // whole app with it; a small file must not depend on that.
  const calls = await run.electron.evaluate(async ({ BrowserWindow, session }) => {
    const window = BrowserWindow.getAllWindows()[0]!
    const calls: string[] = []
    const before = window.setProgressBar
    let now = 'short'
    window.setProgressBar = (value: number) => void calls.push(`${now} ${value}`)
    const start = () => {
      const handlers: Record<string, (event: unknown, state: string) => void> = {}
      const item = {
        getFilename: () => 'a.bin',
        getTotalBytes: () => 100,
        getReceivedBytes: () => 50,
        setSaveDialogOptions: () => {},
        on: (name: string, handler: (event: unknown, state: string) => void) => (handlers[name] = handler),
        once: (name: string, handler: (event: unknown, state: string) => void) => (handlers[name] = handler),
      }
      session.fromPartition('persist:local').emit('will-download', {}, item, window.webContents)
      return handlers
    }
    const short = start()
    short['updated']!({}, 'progressing')
    short['done']!({}, 'completed')
    now = 'long'
    const long = start()
    long['updated']!({}, 'progressing')
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    long['updated']!({}, 'progressing')
    long['done']!({}, 'completed')
    window.setProgressBar = before
    return calls
  })
  assert.deepEqual(calls, ['long 0.5', 'long -1'])
})

test('a download opened in a new window leaves no empty window behind', async () => {
  const target = join(app.dir, 'again.bin')
  await run.electron.evaluate(({ session }, target) => {
    session.fromPartition('persist:local').once('will-download', (_event, item) => item.setSavePath(target))
  }, target)
  await run.page.evaluate(async () => {
    const space = location.pathname.split('/')[2]
    const made = await (await fetch(`/api/spaces/${space}/pages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"meta":{"title":"Another"}}' })).json()
    const asset = await (
      await fetch(`/api/spaces/${space}/pages/${made.meta.id}/assets?name=more.bin`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'more bytes' })
    ).json()
    window.open(`/api/spaces/${space}/files${asset.path}`, '_blank', 'noopener')
  })
  await until(() => existsSync(target) && readFileSync(target, 'utf8') === 'more bytes', 'the saved file')
  await until(async () => (await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 1, 'the empty window gone')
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
