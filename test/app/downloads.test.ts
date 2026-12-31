// Downloads in the running app, from a server of this test's own that drops,
// stalls, refuses and changes its files. The dialogs, and what opens a file, are
// replaced in the main process.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type TestContext, test } from 'node:test'
import type { Page } from 'playwright-core'
import { enginePids, type Run, skipWelcome, standing, type Trial, trial, until } from './helpers.ts'

// ---- the server ----

interface Served {
  body: Buffer
  etag?: string
  modified?: string
  // Ranges are answered.
  ranges?: boolean
  // false: sent without saying how long it is.
  length?: boolean
  // Cuts the first answer after so many bytes, and is away from then on.
  dropAt?: number
  away?: boolean
  // Sends so many bytes and waits for release().
  holdAt?: number
  // Answers a resume with this.
  refuse?: number
  // A range is answered whatever If-Range says.
  deaf?: boolean
  asked: (string | undefined)[]
  held: { response: ServerResponse; rest: Buffer }[]
  closed: number
}

async function files(t: TestContext) {
  const served = new Map<string, Served>()
  const server = createServer((request, response) => {
    const name = request.url!.slice(1)
    const file = served.get(name)
    if (!file) return void response.writeHead(404).end()
    const { range } = request.headers
    file.asked.push(range)
    response.on('close', () => file.closed++)
    if (file.away) return void request.socket.destroy()
    if (range && file.refuse) return void response.writeHead(file.refuse).end()
    const known = request.headers['if-range']
    const same = file.deaf || !known || known === file.etag || known === file.modified
    const from = file.ranges && same ? Number(/bytes=(\d+)-/.exec(range ?? '')?.[1] ?? 0) : 0
    response.writeHead(from ? 206 : 200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${name}"`,
      ...(file.etag ? { etag: file.etag } : {}),
      ...(file.modified ? { 'last-modified': file.modified } : {}),
      ...(file.ranges ? { 'accept-ranges': 'bytes' } : {}),
      ...(file.length === false ? {} : { 'content-length': String(file.body.length - from) }),
      ...(from ? { 'content-range': `bytes ${from}-${file.body.length - 1}/${file.body.length}` } : {}),
    })
    const rest = file.body.subarray(from)
    if (file.dropAt !== undefined) {
      const part = rest.subarray(0, file.dropAt - from)
      delete file.dropAt
      const drop = () => ((file.away = true), response.destroy())
      // With nothing to send: right after the head of the answer.
      if (part.length === 0) return void (response.flushHeaders(), setImmediate(drop))
      return void response.write(part, () => setTimeout(drop, 200))
    }
    if (file.holdAt !== undefined && from < file.holdAt) {
      response.write(rest.subarray(0, file.holdAt - from))
      return void file.held.push({ response, rest: rest.subarray(file.holdAt - from) })
    }
    response.end(rest)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => (server.closeAllConnections(), server.close()))
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return (name: string, how: Partial<Served> = {}) => {
    const file: Served = { body: Buffer.from('x'.repeat(200_000)), asked: [], held: [], closed: 0, ...how }
    served.set(name, file)
    return {
      file,
      url: `${at}/${name}`,
      release: () => {
        delete file.holdAt
        for (const { response, rest } of file.held.splice(0)) response.end(rest)
      },
    }
  }
}

// ---- the app ----

interface Fakes {
  asked: { parent: number | null; title: string; path: string; properties: string[]; answer(value: object): void }[]
  boxes: { parent: number | null; message: string; detail: string; buttons: string[]; answer(value: object): void }[]
  opened: string[]
  shown: string[]
  focused: Electron.WebContents[]
  progress: [number, number][]
  begun: number
}

async function fake(run: Run): Promise<void> {
  await run.electron.evaluate(({ app, BrowserWindow, dialog, session, shell }) => {
    const f: Fakes = { asked: [], boxes: [], opened: [], shown: [], focused: [], progress: [], begun: 0 }
    Object.assign(globalThis, { f })
    type Options = Electron.SaveDialogOptions & Electron.MessageBoxOptions
    const read = (given: unknown[]) => ({ parent: given.length > 1 ? (given[0] as Electron.BrowserWindow).id : null, options: given.at(-1) as Options })
    dialog.showSaveDialog = ((...given: unknown[]) =>
      new Promise((answer) => {
        const { parent, options } = read(given)
        f.asked.push({ parent, title: options.title!, path: options.defaultPath!, properties: options.properties ?? [], answer })
      })) as never
    dialog.showMessageBox = ((...given: unknown[]) =>
      new Promise((answer) => {
        const { parent, options } = read(given)
        f.boxes.push({ parent, message: options.message, detail: options.detail ?? '', buttons: options.buttons ?? [], answer })
      })) as never
    // The blocking box would stop the main process, and with it the page.
    dialog.showErrorBox = (message) => void f.boxes.push({ parent: null, message: `blocking: ${message}`, detail: '', buttons: [], answer: () => {} })
    shell.openPath = async (path) => (f.opened.push(path), '')
    session.fromPartition('persist:local').on('will-download', () => f.begun++)
    // Nothing of a test may reach the system's browser.
    shell.openExternal = async () => {}
    shell.showItemInFolder = (path) => void f.shown.push(path)
    const watch = (window: Electron.BrowserWindow) => (window.setProgressBar = (value) => void f.progress.push([window.id, value]))
    BrowserWindow.getAllWindows().forEach(watch)
    app.on('browser-window-created', (_event, window) => watch(window))
    app.on('web-contents-created', (_event, contents) => contents.on('focus', () => f.focused.push(contents)))
  })
}

const inMain = <T>(run: Run, what: (f: Fakes) => T) => run.electron.evaluate((_electron, source) => (0, eval)(`(${source})`)((globalThis as unknown as { f: Fakes }).f), what.toString()) as Promise<T>

// Runs before the app. While a page draws the icon the list does not open by itself. The
// interface draws one when it draws the title row; here it is not told of downloads, so
// that a page draws one only where a test asks for its state, which it does without a payload.
const noIcon = `const { ipcMain } = require('electron')
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, answer) =>
  handle(channel, (event, name, payload) => (name === 'downloads.state' && payload ? { ok: false, code: 'unsupported', message: 'not in this test' } : answer(event, name, payload)))`

async function start(t: TestContext, app: Trial = trial(), switches: string[] = []) {
  t.after(app.clean)
  const first = join(app.dir, 'first.cjs')
  writeFileSync(first, noIcon)
  const run = await app.launch({}, switches, first)
  await fake(run)
  // Never the account's own folder, which is where the dialog starts.
  const theirs = join(app.dir, 'Downloads')
  mkdirSync(theirs, { recursive: true })
  await run.electron.evaluate(({ app }, theirs) => app.setPath('downloads', theirs), theirs)
  const main = await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.id)
  const parts = () => (existsSync(join(app.data, 'downloads')) ? readdirSync(join(app.data, 'downloads')) : [])
  const download = (url: string, window = main) =>
    run.electron.evaluate(({ BrowserWindow }, [url, window]) => BrowserWindow.fromId(window as number)!.webContents.downloadURL(url as string), [url, window])
  const asked = () => until(async () => (await inMain(run, (f) => f.asked.length)) > 0, 'the save dialog')
  // null: the dialog is cancelled.
  const choose = async (path: string | null) => {
    await asked()
    await run.electron.evaluate((_electron, path) => {
      const { f } = globalThis as unknown as { f: Fakes }
      f.asked.shift()!.answer(path === null ? { canceled: true, filePath: '' } : { canceled: false, filePath: path })
    }, path)
  }
  const list = async (): Promise<Page> => {
    // A list that has closed is off its window at once, and its page may still be
    // there for seconds: the page is that of the view on a window.
    let page: Page | undefined
    await until(async () => {
      const id = await run.electron.evaluate(async ({ BrowserWindow }) => {
        const views = BrowserWindow.getAllWindows().flatMap((w) => w.contentView.children as Electron.WebContentsView[])
        const contents = views.find((v) => v.webContents?.getURL().endsWith('downloads.html'))?.webContents
        if (!contents) return null
        return contents.executeJavaScript(`globalThis.listId = ${contents.id}`).catch(() => null) as Promise<number | null>
      })
      if (id === null) return false
      for (const one of run.electron.windows().filter((w) => w.url().endsWith('downloads.html') && !w.isClosed()).reverse()) {
        if ((await one.evaluate(() => (globalThis as { listId?: number }).listId).catch(() => null)) !== id) continue
        page = one
        return true
      }
      return false
    }, 'the list')
    if (!page) assert.fail('no list')
    await page.locator('#card.ready').waitFor()
    return page
  }
  const menu = () =>
    run.electron.evaluate(({ Menu }) => {
      const items = Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? [])
      items.find((i) => i.label === 'Downloads')!.click()
    })
  // The view of the list: where it is, and in which window.
  const views = () =>
    run.electron.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().flatMap((w) =>
        (w.contentView.children as Electron.WebContentsView[])
          .filter((v) => v.webContents?.getURL().endsWith('downloads.html'))
          .map((v) => ({ window: w.id, bounds: v.getBounds() })),
      ),
    )
  return { app, run, main, theirs, parts, download, asked, choose, list, menu, views }
}

const row = (list: Page, name: string) => list.locator('li:not([inert])').filter({ has: list.locator(`.name[title="${name}"]`) })
const says = (list: Page, name: string, line: RegExp) =>
  until(async () => line.test(await row(list, name).locator('.line').innerText({ timeout: 100 }).catch(() => '')), `${name}: ${line}`)
const press = (list: Page, name: string, action: string) => row(list, name).getByRole('button', { name: `${action}: ${name}` }).click()
const holds = (path: string, body: Buffer | string) => existsSync(path) && readFileSync(path).equals(Buffer.from(body))

// What is put into the live region from now on.
const listen = (page: Page) =>
  page.evaluate(() => {
    const said: string[] = []
    Object.assign(window, { said })
    new MutationObserver((changes) => said.push(...changes.flatMap((c) => [...c.addedNodes].map((n) => n.textContent!)))).observe(document.getElementById('news')!, { childList: true })
  })
async function hears(page: Page, expected: string[]) {
  const said = () => page.evaluate(() => (window as unknown as { said: string[] }).said)
  await until(async () => (await said()).length >= expected.length, `heard: ${expected}`, 5_000).catch(() => {})
  assert.deepEqual(await said(), expected)
}

// ---- the tests ----

test('a file from the engine is saved where the dialog says', async (t) => {
  const { app, run, asked, choose, parts, views } = await start(t)
  await skipWelcome(run.page)
  const url = await run.page.evaluate(async () => {
    const space = location.pathname.split('/')[2]
    const made = await (await fetch(`/api/spaces/${space}/pages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"meta":{"title":"With a file"}}' })).json()
    const asset = await (
      await fetch(`/api/spaces/${space}/pages/${made.meta.id}/assets?name=data.bin`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'the bytes' })
    ).json()
    return `/api/spaces/${space}/files${asset.path}`
  })
  await run.page.evaluate((url) => void (location.href = url), url)
  await asked()
  const [dialog] = await inMain(run, (f) => f.asked.map((a) => ({ title: a.title, path: a.path, properties: a.properties })))
  assert.equal(dialog!.title, 'Save As')
  // Linux asks about replacing a file only when told to.
  assert.deepEqual(dialog!.properties, ['showOverwriteConfirmation'])
  // Core up to v0.3.0 puts part of the file's hash into the name.
  assert.match(dialog!.path, /data(-[0-9a-f]{8})?\.bin$/)
  const target = join(app.dir, 'saved.bin')
  await choose(target)
  await until(() => holds(target, 'the bytes'), 'the saved file').catch(async (error: Error) => {
    const state = await standing(run)
    // Nothing after this can work, and nothing would end.
    if (state !== 'the main process answers') process.kill(run.pid, 'SIGKILL')
    throw new Error(`${error.message}; ${state}`)
  })
  await until(() => parts().length === 0, 'the part gone')
  // Nothing went wrong, so nothing opened.
  assert.deepEqual(await views(), [])
})

test('a text file in a window: Save File As saves it from both menus', async (t) => {
  const { app, run, choose } = await start(t)
  await skipWelcome(run.page)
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
  await run.electron.evaluate(({ BrowserWindow, Menu }) => {
    // No window has the focus without a display.
    const window = BrowserWindow.getAllWindows().find((w) => w.getTitle().endsWith('.txt'))!
    BrowserWindow.getFocusedWindow = () => window
    window.emit('focus')
    Menu.getApplicationMenu()?.getMenuItemById('saveFile')?.click()
  })
  assert.equal(await item(), true)
  const target = join(app.dir, 'words.txt')
  await choose(target)
  await until(() => holds(target, 'some words'), 'the saved file')
  // A right click on a window behind: macOS leaves the focus where it was.
  const visible = await run.electron.evaluate(({ BrowserWindow, Menu }) => {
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
  })
  assert.equal(visible, true)
  const clicked = join(app.dir, 'clicked.txt')
  await choose(clicked)
  await until(() => holds(clicked, 'some words'), 'the file of the clicked window saved')
  await run.electron.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getFocusedWindow = () => null
  })
  await second.close()
  await until(async () => (await item()) === false, 'the item off again')
})

// macOS never shows a save dialog begun while its window has another one.
test('two downloads at once in a window: one dialog after the other', async (t) => {
  const { app, run, download, asked, choose } = await start(t)
  const serve = await files(t)
  const names = ['one.bin', 'two.bin', 'three.bin']
  // Each after the one before is known to the app: the dialogs come in that order.
  for (const [i, name] of names.entries()) {
    await download(serve(name).url)
    await until(async () => (await inMain(run, (f) => f.begun)) === i + 1, `${name} in the app`)
  }
  await asked()
  await new Promise((resolve) => setTimeout(resolve, 500))
  const open = () => inMain(run, (f) => f.asked.map((a) => a.path.split(/[\\/]/).at(-1)))
  assert.deepEqual(await open(), ['one.bin'])
  await choose(null)
  await until(async () => (await open()).length === 1, 'the second')
  assert.deepEqual(await open(), ['two.bin'])
  await choose(join(app.dir, 'two.bin'))
  await until(() => existsSync(join(app.dir, 'two.bin')), 'the second saved')
  await until(async () => (await open()).length === 1, 'the third')
  assert.deepEqual(await open(), ['three.bin'])
})

test('a download begun while the window has a box: its dialog waits for the box to go', { skip: process.platform !== 'darwin' }, async (t) => {
  const { run, main, download, asked, choose, list } = await start(t)
  const serve = await files(t)
  const box = (on: boolean) =>
    run.electron.evaluate(({ BrowserWindow }, [main, on]) => void (BrowserWindow.fromId(main as number)!.isEnabled = () => !on), [main, on] as const)
  const none = async () => {
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(await inMain(run, (f) => f.asked.length), 0)
  }
  await box(true)
  await download(serve('one.bin').url)
  await none()
  // Another box follows at once: it still waits.
  await box(false)
  await box(true)
  await none()
  await box(false)
  await asked()
  await choose(null)
  // One that fails while it waits is told of, and nothing is asked.
  await box(true)
  await download(serve('two.bin').url.replace('two.bin', 'nothing-there'))
  await none()
  await box(false)
  await says(await list(), 'nothing-there.txt', /Cannot continue/)
  await none()
})

test('a connection that drops: the list opens without taking the keyboard, and Resume gets the rest', async (t) => {
  const { app, run, download, choose, list, menu, views } = await start(t)
  const serve = await files(t)
  const body = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251))
  const big = serve('big.bin', { body, etag: '"1"', ranges: true, dropAt: 100_000 })
  await download(big.url)
  const target = join(app.dir, 'big.bin')
  await choose(target)
  const page = await list()
  await says(page, 'big.bin', /^Connection lost$/)
  const listFocused = () => inMain(run, (f) => f.focused.some((c) => !c.isDestroyed() && c.getURL().endsWith('downloads.html')))
  assert.equal(await listFocused(), false, 'the list took the keyboard')
  assert.equal((await views()).length, 1)
  assert.equal(existsSync(target), false)
  assert.deepEqual(await inMain(run, (f) => f.boxes), [])
  // While the server is away it stays as it is, and keeps what it has.
  await press(page, 'big.bin', 'Resume')
  await says(page, 'big.bin', /^Connection lost$/)
  big.file.away = false
  await press(page, 'big.bin', 'Resume')
  await says(page, 'big.bin', /^Done · 200 KB$/)
  assert.equal(holds(target, body), true)
  assert.ok(big.file.asked.at(-1)?.startsWith('bytes='), `asked: ${big.file.asked}`)
  assert.equal(await row(page, 'big.bin').locator('.note').innerText(), '')
  // The menu gives the list the keyboard, which shows that the look above could tell.
  await menu()
  await until(listFocused, 'the list with the keyboard')
})

test('no ranges, and a file that changed: it starts again, and says so until it is done', async (t) => {
  const { app, download, choose, list } = await start(t)
  const serve = await files(t)
  const plain = serve('plain.bin', { dropAt: 100_000 })
  await download(plain.url)
  await choose(join(app.dir, 'plain.bin'))
  const page = await list()
  await says(page, 'plain.bin', /^Connection lost\. Continuing starts from the beginning$/)
  const note = (name: string) => row(page, name).locator('.note').innerText()
  Object.assign(plain.file, { away: false, holdAt: 50_000 })
  await press(page, 'plain.bin', 'Resume')
  await until(async () => (await note('plain.bin')) === 'This file cannot be continued, so it started again', 'the note')
  plain.release()
  await says(page, 'plain.bin', /^Done · 200 KB$/)
  assert.equal(await note('plain.bin'), '')
  assert.equal(holds(join(app.dir, 'plain.bin'), plain.file.body), true)

  const changed = serve('changed.bin', { etag: '"1"', ranges: true, dropAt: 100_000 })
  await download(changed.url)
  await choose(join(app.dir, 'changed.bin'))
  await says(page, 'changed.bin', /^Connection lost$/)
  const body = Buffer.from('y'.repeat(200_000))
  Object.assign(changed.file, { away: false, etag: '"2"', body, holdAt: 50_000 })
  await press(page, 'changed.bin', 'Resume')
  await until(async () => (await note('changed.bin')) === 'This file cannot be continued, so it started again', 'the note')
  // Cut once more, short of where it was the first time, and this time continued.
  changed.file.away = true
  changed.file.held.splice(0)[0]!.response.destroy()
  await says(page, 'changed.bin', /^Connection lost$/)
  Object.assign(changed.file, { away: false, holdAt: 150_000 })
  await press(page, 'changed.bin', 'Resume')
  await until(() => changed.file.held.length === 1, 'the rest asked for')
  assert.equal(changed.file.asked.at(-1), 'bytes=50000-')
  await until(async () => (await note('changed.bin')) === '', 'the note gone', 5_000)
  await page.waitForTimeout(1_500)
  assert.equal(await note('changed.bin'), '', 'the note came back')
  changed.release()
  await says(page, 'changed.bin', /^Done/)
  assert.equal(holds(join(app.dir, 'changed.bin'), body), true)
})

for (const status of [403, 404]) {
  test(`a resume answered ${status}: it cannot continue, and nothing stays`, async (t) => {
    const { app, run, download, choose, list, parts } = await start(t)
    const serve = await files(t)
    const gone = serve('gone.bin', { etag: '"1"', ranges: true, dropAt: 100_000 })
    await download(gone.url)
    await choose(join(app.dir, 'gone.bin'))
    const page = await list()
    await says(page, 'gone.bin', /^Connection lost$/)
    Object.assign(gone.file, { away: false, refuse: status })
    await press(page, 'gone.bin', 'Resume')
    await says(page, 'gone.bin', /^Cannot continue\. Download it again$/)
    await until(() => parts().length === 0, 'the part deleted')
    assert.equal(existsSync(join(app.dir, 'gone.bin')), false)
    assert.deepEqual(await inMain(run, (f) => f.boxes), [])
    await press(page, 'gone.bin', 'Remove')
    await until(async () => (await page.locator('li:not([inert])').count()) === 0, 'the row gone')
  })
}

test('a connection that drops: told in the list, never by a box', async (t) => {
  const { app, run, download, choose, list, parts } = await start(t)
  const serve = await files(t)
  const short = serve('short.bin', { length: true, dropAt: 1_000 })
  short.file.body = Buffer.alloc(1_000_000)
  await download(short.url)
  await choose(join(app.dir, 'short.bin'))
  const page = await list()
  await says(page, 'short.bin', /Connection lost/)
  assert.deepEqual(await inMain(run, (f) => f.boxes), [])
  assert.equal(await standing(run), 'the main process answers')
  await press(page, 'short.bin', 'Cancel')
  await until(() => parts().length === 0, 'the part deleted')
})

test('a server that refuses: told in the list, never by a box', async (t) => {
  const { app, run, download, choose, list, parts } = await start(t)
  const serve = await files(t)
  const refused = serve('refused.bin', { etag: '"1"' })
  await download(refused.url.replace('refused.bin', 'nothing-there'))
  await choose(join(app.dir, 'refused.bin'))
  const page = await list()
  await says(page, 'refused.bin', /^Cannot continue\. Download it again$/)
  assert.deepEqual(await inMain(run, (f) => f.boxes), [])
  assert.equal(await standing(run), 'the main process answers')
  assert.equal(existsSync(join(app.dir, 'refused.bin')), false)
  await until(() => parts().length === 0, 'no part')
})

test('a connection that drops once and comes back at once is not given up', async (t) => {
  const { app, download, choose, menu, list } = await start(t)
  const serve = await files(t)
  const once = serve('once.bin', { etag: '"1"', ranges: true, dropAt: 100_000 })
  await download(once.url)
  // Chromium asks again by itself.
  await until(() => once.file.asked.length > 0, 'asked')
  await new Promise((resolve) => setTimeout(resolve, 100))
  delete once.file.dropAt
  setTimeout(() => (once.file.away = false), 300)
  const target = join(app.dir, 'once.bin')
  await choose(target)
  await menu()
  const page = await list()
  await until(async () => (await row(page, 'once.bin').locator('.line').innerText()).startsWith('Done') || (await row(page, 'once.bin').getByRole('button', { name: 'Resume: once.bin' }).count()) === 1, 'done, or waiting to be resumed')
  if (await row(page, 'once.bin').getByRole('button', { name: 'Resume: once.bin' }).count()) {
    once.file.away = false
    await press(page, 'once.bin', 'Resume')
  }
  await until(() => holds(target, once.file.body), 'the whole file')
})

test('cancel leaves nothing anywhere, and a file to be replaced stays', async (t) => {
  const { app, download, choose, list, menu, parts } = await start(t)
  const serve = await files(t)
  await menu()
  const page = await list()
  const slow = serve('slow.bin', { holdAt: 100_000 })
  await download(slow.url)
  await choose(join(app.dir, 'slow.bin'))
  await says(page, 'slow.bin', /100 KB of 200 KB/)
  assert.equal(parts().length, 1)
  await press(page, 'slow.bin', 'Cancel')
  await until(async () => (await page.locator('li:not([inert])').count()) === 0, 'the row gone')
  // Chromium deletes it, a moment after the row.
  await until(() => parts().length === 0, 'the unfinished file gone')
  await until(() => slow.file.closed === 1, 'the request ended')
  assert.equal(existsSync(join(app.dir, 'slow.bin')), false)

  const old = join(app.dir, 'old.bin')
  writeFileSync(old, 'old')
  const again = serve('old.bin', { holdAt: 100_000 })
  await download(again.url)
  await choose(old)
  await says(page, 'old.bin', /of 200 KB/)
  await press(page, 'old.bin', 'Cancel')
  await until(() => parts().length === 0, 'the part deleted')
  assert.equal(holds(old, 'old'), true)
  // And is replaced when it goes through.
  const replaced = serve('old.bin')
  await download(replaced.url)
  await choose(old)
  await until(() => holds(old, replaced.file.body), 'the file replaced')
})

test('a file that appeared meanwhile is not overwritten', async (t) => {
  const { app, download, choose, menu, list, parts } = await start(t)
  const serve = await files(t)
  const slow = serve('late.bin', { holdAt: 100_000 })
  await download(slow.url)
  const target = join(app.dir, 'late.bin')
  await choose(target)
  await menu()
  const page = await list()
  await says(page, 'late.bin', /of 200 KB/)
  writeFileSync(target, 'somebody else’s')
  slow.release()
  await says(page, 'late (2).bin', /^Done/)
  assert.equal(holds(target, 'somebody else’s'), true)
  assert.equal(holds(join(app.dir, 'late (2).bin'), slow.file.body), true)
  assert.deepEqual(parts(), [])
})

test('a place that takes nothing: told in the row', async (t) => {
  const { app, download, choose, list, parts } = await start(t)
  const serve = await files(t)
  await download(serve('a.bin').url)
  await choose(join(app.dir, 'no such folder', 'a.bin'))
  const page = await list()
  await says(page, 'a.bin', /^Could not save to the chosen place$/)
  assert.deepEqual(parts(), [])
})

test('a cancelled dialog: no row, no file, the download ended', async (t) => {
  const { download, choose, menu, list, parts, views } = await start(t)
  const serve = await files(t)
  const slow = serve('no.bin', { holdAt: 100_000 })
  await download(slow.url)
  await choose(null)
  await until(() => slow.file.closed === 1 && parts().length === 0, 'ended and deleted')
  assert.deepEqual(await views(), [])
  await menu()
  const page = await list()
  assert.equal(await page.locator('li').count(), 0)
  assert.equal(await page.locator('#empty').innerText(), 'No downloads')
})

test('finished before the place is chosen: moved after it', async (t) => {
  const { app, download, asked, choose, parts } = await start(t)
  const serve = await files(t)
  await download(serve('quick.bin').url)
  await asked()
  await until(() => parts().length === 1 && statSync(join(app.data, 'downloads', parts()[0]!)).size === 200_000, 'the whole part')
  const target = join(app.dir, 'quick.bin')
  assert.equal(existsSync(target), false)
  await choose(target)
  await until(() => existsSync(target) && statSync(target).size === 200_000, 'the file moved')
  await until(() => parts().length === 0, 'the part gone')
})

test('a download opened in a new window leaves no empty window, also while it goes on', async (t) => {
  const { app, run, main, choose, asked } = await start(t)
  await skipWelcome(run.page)
  await run.page.evaluate(async () => {
    const space = location.pathname.split('/')[2]
    const made = await (await fetch(`/api/spaces/${space}/pages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"meta":{"title":"Another"}}' })).json()
    const asset = await (
      await fetch(`/api/spaces/${space}/pages/${made.meta.id}/assets?name=more.bin`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'more bytes' })
    ).json()
    window.open(`/api/spaces/${space}/files${asset.path}`, '_blank', 'noopener')
  })
  await asked()
  const windows = () => run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.id))
  // Gone while the place is still being chosen.
  await until(async () => (await windows()).length === 1, 'the empty window gone')
  assert.deepEqual(await windows(), [main])
  // The dialog is not of the window that goes.
  assert.deepEqual(await inMain(run, (f) => f.asked.map((a) => a.parent)), [main])
  const target = join(app.dir, 'more.bin')
  await choose(target)
  await until(() => holds(target, 'more bytes'), 'the saved file')
})

test('a download opened from a second window has its dialog on that window', async (t) => {
  const { run, asked, choose } = await start(t)
  await skipWelcome(run.page)
  const opened = run.electron.waitForEvent('window')
  await run.page.evaluate(() => void window.open(`${location.origin}/`, '_blank', 'noopener'))
  const second = await opened
  await second.waitForSelector('h1')
  const ids = await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.id).sort((a, b) => a - b))
  await openBlank({ ...run, page: second }, 'mine.bin')
  await asked()
  assert.deepEqual(await inMain(run, (f) => f.asked.map((a) => a.parent)), [ids[1]])
  await choose(null)
})

test('two downloads and two windows: one list, one bar, which moves when its window closes', async (t) => {
  const { app, run, main, download, choose, menu, list, views } = await start(t)
  await skipWelcome(run.page)
  const serve = await files(t)
  const opened = run.electron.waitForEvent('window')
  await run.page.evaluate(() => void window.open(location.pathname, '_blank', 'noopener'))
  await (await opened).waitForSelector('h1')
  const second = await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.getAllWindows().find((w) => w.id !== main)!.id, main)
  const one = serve('one.bin', { holdAt: 100_000 })
  const two = serve('two.bin', { holdAt: 50_000 })
  await download(one.url)
  await choose(join(app.dir, 'one.bin'))
  await download(two.url, second)
  await until(async () => (await inMain(run, (f) => f.asked.map((a) => a.parent))).length === 1, 'the second dialog')
  assert.deepEqual(await inMain(run, (f) => f.asked.map((a) => a.parent)), [second])
  await choose(join(app.dir, 'two.bin'))
  await menu()
  const page = await list()
  await says(page, 'two.bin', /50 KB of 200 KB/)
  assert.deepEqual(await page.locator('.name').evaluateAll((all) => all.map((n) => n.getAttribute('title'))), ['two.bin', 'one.bin'])
  assert.equal((await views()).length, 1)
  const last = () => inMain(run, (f) => f.progress.at(-1))
  await until(async () => String(await last()) === `${second},0.375`, 'the bar on the second window')
  await run.electron.evaluate(({ BrowserWindow }, second) => BrowserWindow.fromId(second)!.close(), second)
  await until(async () => String(await last()) === `${main},0.375`, 'the bar moved')
  one.release()
  two.release()
  await until(() => holds(join(app.dir, 'one.bin'), one.file.body) && holds(join(app.dir, 'two.bin'), two.file.body), 'both saved')
  await until(async () => String(await last()) === `${main},-1`, 'the bar cleared')
})

test('the bar of the app’s icon: only for a download that takes a while, and without a length', async (t) => {
  const { app, run, download, choose } = await start(t)
  const serve = await files(t)
  const bar = () => inMain(run, (f) => f.progress.map(([, value]) => value))
  await download(serve('short.bin').url)
  await choose(join(app.dir, 'short.bin'))
  await until(() => existsSync(join(app.dir, 'short.bin')), 'saved')
  await new Promise((resolve) => setTimeout(resolve, 1_200))
  assert.deepEqual(await bar(), [])
  const slow = serve('slow.bin', { holdAt: 100_000 })
  await download(slow.url)
  await choose(join(app.dir, 'slow.bin'))
  await until(async () => (await bar()).includes(0.5), 'half')
  slow.release()
  await until(async () => (await bar()).at(-1) === -1, 'cleared')
  const unknown = serve('unknown.bin', { holdAt: 100_000, length: false })
  await download(unknown.url)
  await choose(join(app.dir, 'unknown.bin'))
  await until(async () => (await bar()).at(-1) === 2, 'indeterminate')
  unknown.release()
  await until(async () => (await bar()).at(-1) === -1, 'cleared')
})

test('nothing comes for a while: waiting for the network; paused and resumed', async (t) => {
  const { app, run, download, choose, menu, list } = await start(t)
  const serve = await files(t)
  const slow = serve('wait.bin', { holdAt: 100_000 })
  await download(slow.url)
  await choose(join(app.dir, 'wait.bin'))
  await menu()
  const page = await list()
  await says(page, 'wait.bin', /100 KB of 200 KB/)
  // Half a minute later.
  await run.electron.evaluate(() => {
    const now = Date.now
    Date.now = () => now() + 31_000
  })
  await says(page, 'wait.bin', /^Waiting for the network · 100 KB of 200 KB$/)
  await press(page, 'wait.bin', 'Pause')
  await says(page, 'wait.bin', /^Paused · 100 KB of 200 KB$/)
  await press(page, 'wait.bin', 'Resume')
  await says(page, 'wait.bin', /^100 KB of 200 KB/)
  slow.release()
  await says(page, 'wait.bin', /^Done/)
})

type Shell = { petalbookShell: { call(name: string, payload?: unknown): Promise<unknown>; on(name: string, handler: (payload: unknown) => void): void } }
const call = (page: Page, name: string, payload?: unknown) =>
  page.evaluate(
    ([name, payload]) =>
      (window as unknown as Shell).petalbookShell.call(name as string, payload).then(
        (value) => value ?? 'ok',
        (error: { code: string }) => error.code,
      ),
    [name, payload] as const,
  )

test('the icon’s state through the bridge, and seen; the page gets no names', async (t) => {
  const { app, run, download, choose, menu, list, views } = await start(t)
  await skipWelcome(run.page)
  const serve = await files(t)
  const state = () => call(run.page, 'downloads.state') as Promise<{ state: string; progress: number | null }>
  assert.deepEqual(await state(), { state: 'none', progress: null })
  await run.page.evaluate(() => {
    const got: unknown[] = []
    Object.assign(window, { got })
    ;(window as unknown as Shell).petalbookShell.on('downloads.changed', (payload) => got.push(payload))
  })
  const got = () => run.page.evaluate(() => (window as unknown as { got: { state: string; progress: number | null }[] }).got)
  const last = async (what: string) => (await got()).at(-1)?.state === what
  const slow = serve('secret.bin', { holdAt: 100_000 })
  await download(slow.url)
  await choose(join(app.dir, 'secret.bin'))
  await until(async () => (await got()).at(-1)?.progress === 0.5, 'half')
  assert.deepEqual(await state(), { state: 'active', progress: 0.5 })
  await menu()
  const page = await list()
  await press(page, 'secret.bin', 'Pause')
  await until(() => last('paused'), 'paused')
  await press(page, 'secret.bin', 'Resume')
  await until(() => last('active'), 'active')
  slow.release()
  await until(() => last('done'), 'done')
  await page.keyboard.press('Escape').catch(() => {})
  await until(async () => (await views()).length === 0, 'closed')
  await until(() => last('idle'), 'seen')
  assert.deepEqual(await state(), { state: 'idle', progress: null })
  await menu()
  await (await list()).getByRole('button', { name: 'Clear Finished' }).click()
  await until(() => last('none'), 'cleared')
  await (await list()).keyboard.press('Escape').catch(() => {})
  await until(async () => (await views()).length === 0, 'closed again')
  // A new one shows the icon again, and trouble keeps it, with the list shut.
  const broken = serve('broken.bin', { etag: '"1"', ranges: true, dropAt: 100_000 })
  await download(broken.url)
  await choose(join(app.dir, 'broken.bin'))
  await until(() => last('attention'), 'attention')
  assert.deepEqual(await views(), [], 'the icon tells, the list does not open')
  for (const payload of await got()) assert.deepEqual(Object.keys(payload).sort(), ['progress', 'state'])
  // A new document draws no icon until it asks: then trouble opens the list.
  await run.page.reload()
  await run.page.waitForSelector('h1')
  await download(serve('again.bin', { etag: '"1"', ranges: true, dropAt: 100_000 }).url)
  await choose(join(app.dir, 'again.bin'))
  await until(async () => (await views()).length === 1, 'the list by itself')
})

test('a list that opens by itself while the card of a stop is shown lies beneath it', async (t) => {
  const { app, run, main, download, choose } = await start(t)
  await skipWelcome(run.page)
  const serve = await files(t)
  process.kill((await enginePids(run.electron))[0]!, 'SIGKILL')
  await until(() => run.electron.windows().some((w) => w.url().endsWith('crash.html')), 'the card')
  // From another server, which still answers, and breaks off.
  await download(serve('broken.bin', { etag: '"1"', ranges: true, dropAt: 100_000 }).url)
  await choose(join(app.dir, 'broken.bin'))
  const over = () =>
    run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.contentView.children.map((v) => (v as Electron.WebContentsView).webContents.getURL().split('/').at(-1)), main)
  await until(async () => (await over()).includes('downloads.html'), 'the list by itself')
  assert.equal((await over()).at(-1), 'crash.html')
})

test('the list from the icon: its place, the second press, and places that are none', async (t) => {
  const { run, main, list, views } = await start(t, trial(), ['--system-title-bar'])
  await skipWelcome(run.page)
  const front = (focused: boolean) => run.electron.evaluate(({ BrowserWindow }, [main, focused]) => (BrowserWindow.fromId(main as number)!.isFocused = () => focused as boolean), [main, focused])
  const size = () => run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.getContentSize() as [number, number], main)
  const icon = { x: 600, y: 8, width: 28, height: 28 }
  await front(false)
  assert.equal(await call(run.page, 'downloads.show', icon), 'denied')
  await front(true)
  assert.equal(await call(run.page, 'downloads.show', { ...icon, extra: 1 }), 'denied')
  const [width] = await size()
  const bounds = async () => (await views())[0]!.bounds
  assert.equal(await call(run.page, 'downloads.show', icon), 'ok')
  const page = await list()
  let at = await bounds()
  assert.deepEqual([at.x, at.y, at.width], [628 - 372, 36, 384])
  // As high as the page says, at most.
  await until(async () => (await bounds()).height === (await page.evaluate(() => document.getElementById('card')!.offsetHeight + 18)), 'its height')
  // The same press again closes it.
  assert.equal(await call(run.page, 'downloads.show', icon), 'ok')
  await until(async () => (await views()).length === 0, 'closed')
  // Zoomed, the page's px are larger.
  const zoom = (factor: number) => run.electron.evaluate(({ BrowserWindow }, [main, factor]) => BrowserWindow.fromId(main!)!.webContents.setZoomFactor(factor!), [main, factor])
  await zoom(1.25)
  assert.equal(await call(run.page, 'downloads.show', icon), 'ok')
  await list()
  at = await bounds()
  assert.deepEqual([at.x, at.y], [Math.round(628 * 1.25) - 372, Math.round(36 * 1.25)])
  await zoom(1)
  assert.equal(await call(run.page, 'downloads.show', icon), 'ok')
  await until(async () => (await views()).length === 0, 'closed')
  // No place of the page: the usual one, at the right.
  for (const wrong of [{ ...icon, x: -5 }, { ...icon, y: Number.NaN }, { ...icon, x: 1e6 }]) {
    assert.equal(await call(run.page, 'downloads.show', wrong), 'ok')
    await list()
    assert.deepEqual([(await bounds()).x, (await bounds()).y], [width - 16 - 360 - 12, 2], JSON.stringify(wrong))
    assert.equal(await call(run.page, 'downloads.show', wrong), 'ok')
    await until(async () => (await views()).length === 0, 'closed')
  }
  // The room around the card is no part of it: a press there closes the list.
  assert.equal(await call(run.page, 'downloads.show', icon), 'ok')
  await (await list()).mouse.click(3, 40)
  await until(async () => (await views()).length === 0, 'closed by a press beside the card')
  // It keeps to the right when the window changes, and fits a narrow one.
  assert.equal(await call(run.page, 'downloads.show', { ...icon, x: -5 }), 'ok')
  await list()
  await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.setContentSize(360, 600), main)
  await until(async () => (await bounds()).width === 368, 'narrow')
  assert.equal((await bounds()).x, -4)
  // Losing the keyboard closes it.
  const focused = () => inMain(run, (f) => f.focused.some((c) => !c.isDestroyed() && c.getURL().endsWith('downloads.html')))
  const toList = () =>
    run.electron.evaluate(({ BrowserWindow }, main) => {
      const views = BrowserWindow.fromId(main)!.contentView.children as Electron.WebContentsView[]
      views.find((v) => v.webContents?.getURL().endsWith('downloads.html'))!.webContents.focus()
    }, main)
  const toPage = () => run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.webContents.focus(), main)
  await until(focused, 'the list with the keyboard')
  await mouse(run, main, 'mouseDown')
  await toPage()
  await mouse(run, main, 'mouseUp')
  await until(async () => (await views()).length === 0, 'closed by losing the keyboard')
  // A later press on the icon opens it.
  await mouse(run, main, 'mouseDown')
  await mouse(run, main, 'mouseUp')
  await inMain(run, (f) => void (f.focused.length = 0))
  assert.equal(await call(run.page, 'downloads.show', icon), 'ok')
  await list()
  await toList()
  await until(focused, 'the list with the keyboard again')
  // And the press that closed it does not open it again.
  await mouse(run, main, 'mouseDown')
  await toPage()
  await mouse(run, main, 'mouseUp')
  assert.equal(await call(run.page, 'downloads.show', icon), 'ok')
  await run.page.waitForTimeout(700)
  assert.deepEqual(await views(), [])
  assert.equal(await call(run.page, 'downloads.show', icon), 'ok')
  await list()
})

// A press of the mouse in a window's page.
const mouse = (run: Run, window: number, type: 'mouseDown' | 'mouseUp', at = { x: 610, y: 20 }) =>
  run.electron.evaluate(({ BrowserWindow }, [window, type, at]) => BrowserWindow.fromId(window)!.webContents.sendInputEvent({ type, ...at, button: 'left', clickCount: 1 }), [window, type, at] as const)
// A finger, as the system would tell of it.
const touch = (run: Run, window: number, type: 'touchStart' | 'touchEnd') =>
  run.electron.evaluate(async ({ BrowserWindow }, [window, type]) => {
    const contents = BrowserWindow.fromId(window)!.webContents
    if (!contents.debugger.isAttached()) contents.debugger.attach()
    await contents.debugger.sendCommand('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchStart' ? [{ x: 610, y: 20 }] : [] })
  }, [window, type] as const)

test('a press held on the icon closes the list and does not open it again; the keyboard and a later press do', async (t) => {
  const { run, main, list, views } = await start(t)
  await skipWelcome(run.page)
  await run.electron.evaluate(({ BrowserWindow }, main) => void (BrowserWindow.fromId(main)!.isFocused = () => true), main)
  const icon = { x: 600, y: 8, width: 28, height: 28 }
  const click = () => call(run.page, 'downloads.show', icon)
  const gone = () => until(async () => (await views()).length === 0, 'closed')
  // Opens it from the icon and gives it the keyboard.
  const opened = async () => {
    await inMain(run, (f) => void (f.focused.length = 0))
    await click()
    await list()
    await run.electron.evaluate(({ BrowserWindow }, main) => {
      const views = BrowserWindow.fromId(main)!.contentView.children as Electron.WebContentsView[]
      views.find((v) => v.webContents?.getURL().endsWith('downloads.html'))!.webContents.focus()
    }, main)
    await until(() => inMain(run, (f) => f.focused.some((c) => !c.isDestroyed() && c.getURL().endsWith('downloads.html'))), 'the list with the keyboard')
  }
  const toPage = () => run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.webContents.focus(), main)
  // The press is told first, or the loss of the keyboard is.
  for (const order of ['press first', 'focus first'] as const) {
    await opened()
    if (order === 'press first') {
      await mouse(run, main, 'mouseDown')
      await toPage()
    } else
      await run.electron.evaluate(({ BrowserWindow }, main) => {
        const contents = BrowserWindow.fromId(main)!.webContents
        contents.focus()
        contents.sendInputEvent({ type: 'mouseDown', x: 610, y: 20, button: 'left', clickCount: 1 })
      }, main)
    // Held for longer than the list takes to close.
    await run.page.waitForTimeout(700)
    await mouse(run, main, 'mouseUp')
    await click()
    await run.page.waitForTimeout(400)
    assert.deepEqual(await views(), [], order)
  }
  const pressElsewhere = async () => {
    await opened()
    await mouse(run, main, 'mouseDown')
    await toPage()
    await mouse(run, main, 'mouseUp')
    await gone()
  }
  // Enter on the icon.
  await pressElsewhere()
  await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' }), main)
  await click()
  await list()
  await click()
  await gone()
  // Activated without the mouse or a key, as a screen reader does, after a
  // press beside the icon.
  await opened()
  await mouse(run, main, 'mouseDown', { x: 100, y: 300 })
  await toPage()
  await mouse(run, main, 'mouseUp', { x: 100, y: 300 })
  await gone()
  await click()
  await list()
  await click()
  await gone()
  // A finger on the icon.
  await opened()
  await touch(run, main, 'touchStart')
  await toPage()
  await run.page.waitForTimeout(700)
  await touch(run, main, 'touchEnd')
  await click()
  await run.page.waitForTimeout(400)
  assert.deepEqual(await views(), [], 'touch')
  // And a tap later opens it.
  await touch(run, main, 'touchStart')
  await touch(run, main, 'touchEnd')
  await click()
  await list()
  await click()
  await gone()
  // A tap as Windows tells of it: the finger is up before the page has the
  // keyboard, and the gesture comes last.
  const tap = () =>
    run.electron.evaluate(async ({ BrowserWindow }, main) => {
      const window = BrowserWindow.fromId(main)!
      const contents = window.webContents
      const views = window.contentView.children as Electron.WebContentsView[]
      const list = views.find((v) => v.webContents?.getURL().endsWith('downloads.html'))?.webContents
      const order: string[] = []
      list?.once('blur', () => order.push('blur of the list'))
      const tapped = new Promise<void>((resolve) => {
        const hear = (_event: unknown, { type }: { type: string }) => {
          if (type === 'gestureShowPress') return
          order.push(type)
          if (type === 'touchEnd') contents.focus()
          if (type !== 'gestureTap') return
          contents.off('input-event', hear)
          resolve()
        }
        contents.on('input-event', hear)
      })
      if (!contents.debugger.isAttached()) contents.debugger.attach()
      const send = (type: string, touchPoints: object[]) => contents.debugger.sendCommand('Input.dispatchTouchEvent', { type, touchPoints })
      await Promise.all([send('touchStart', [{ x: 610, y: 20 }]), send('touchEnd', []), tapped])
      return order
    }, main)
  await opened()
  assert.deepEqual(await tap(), ['touchStart', 'touchEnd', 'blur of the list', 'gestureTapDown', 'gestureTap'])
  await click()
  await run.page.waitForTimeout(700)
  assert.deepEqual(await views(), [], 'a tap in the order of Windows')
  // The tap is over: what takes the keyboard from the list later is not it.
  await tap()
  await opened()
  await toPage()
  await gone()
  await click()
  await list()
  await click()
  await gone()
  // Nor is a finger that no gesture followed, or whose end was never told.
  for (const types of [['touchStart', 'touchEnd'], ['touchStart']]) {
    await run.electron.evaluate(({ BrowserWindow }, [main, types]) => types.forEach((type) => BrowserWindow.fromId(main)!.webContents.emit('input-event', {}, { type })), [main, types] as const)
    await run.page.waitForTimeout(5_500)
    await opened()
    await toPage()
    await gone()
    await click()
    await list()
    await click()
    await gone()
  }
  // Another press, on the icon.
  await pressElsewhere()
  await mouse(run, main, 'mouseDown')
  await mouse(run, main, 'mouseUp')
  await click()
  await list()
})

test('quit with downloads unfinished: asked once; Keep Downloading, then Quit Anyway', async (t) => {
  const { app, run, main, download, choose, parts } = await start(t)
  const serve = await files(t)
  const kept = serve('kept.bin', { holdAt: 100_000 })
  await download(kept.url)
  await choose(join(app.dir, 'kept.bin'))
  await until(() => parts().length === 1, 'under way')
  const quit = () => run.electron.evaluate(({ app }) => app.quit())
  const boxes = () => inMain(run, (f) => f.boxes.map((b) => ({ parent: b.parent, message: b.message, detail: b.detail, buttons: b.buttons })))
  const answer = (response: number) =>
    run.electron.evaluate((_electron, response) => (globalThis as unknown as { f: Fakes }).f.boxes.shift()!.answer({ response, checkboxChecked: false }), response)
  await quit()
  await quit()
  await until(async () => (await boxes()).length > 0, 'the question')
  assert.deepEqual(await boxes(), [
    { parent: main, message: '1 download is not finished.', detail: 'Quitting cancels it and deletes what has been downloaded.', buttons: ['Keep Downloading', 'Quit Anyway'] },
  ])
  assert.equal(parts().length, 1, 'still there while asked')
  await answer(0)
  // Closing the last window asks too, and it stays.
  await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.close(), main)
  await until(async () => (await boxes()).length === 1, 'asked again')
  await answer(0)
  assert.equal(await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1)
  assert.equal(parts().length, 1)
  await quit()
  await until(async () => (await boxes()).length === 1, 'asked a third time')
  await answer(1).catch(() => {})
  await run.exited
  assert.deepEqual(parts(), [])
  assert.equal(existsSync(join(app.dir, 'kept.bin')), false)
})

for (const open of [false, true]) {
  test(`the system ends the session${open ? ' while the question is open' : ''}: nobody is asked, and the parts go`, async (t) => {
    const { app, run, download, choose, parts } = await start(t)
    const serve = await files(t)
    await download(serve('end.bin', { holdAt: 100_000 }).url)
    await choose(join(app.dir, 'end.bin'))
    await until(() => parts().length === 1, 'under way')
    if (open) {
      await run.electron.evaluate(({ app }) => app.quit())
      await until(async () => (await inMain(run, (f) => f.boxes.length)) === 1, 'the question')
    }
    const asked = await run.electron
      .evaluate(({ powerMonitor }) => {
        powerMonitor.emit('shutdown', { preventDefault: () => {} })
        return (globalThis as unknown as { f: Fakes }).f.boxes.length
      })
      .catch(() => 0)
    assert.equal(asked, open ? 1 : 0)
    await Promise.race([run.exited, new Promise((_, no) => setTimeout(() => no(new Error('still running after 12 s')), 12_000))])
    assert.deepEqual(parts(), [])
    assert.equal(existsSync(join(app.dir, 'end.bin')), false)
  })
}

test('at the start: what an earlier run left goes; links and other files stay', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  const folder = join(app.data, 'downloads')
  mkdirSync(folder, { recursive: true })
  const left = '11111111-2222-3333-4444-555555555555.part'
  const link = '66666666-7777-8888-9999-000000000000.part'
  writeFileSync(join(folder, left), 'half')
  writeFileSync(join(folder, 'mine.txt'), 'mine')
  writeFileSync(join(app.dir, 'outside'), 'outside')
  symlinkSync(join(app.dir, 'outside'), join(folder, link))
  const { parts } = await start(t, app)
  assert.deepEqual(parts().sort(), [link, 'mine.txt'])
  assert.equal(holds(join(app.dir, 'outside'), 'outside'), true)
  assert.equal(statSync(folder).mode & 0o777, 0o700)
})

test('Open is offered for what may be opened, and decides again at the click', async (t) => {
  const { app, run, download, choose, menu, list } = await start(t)
  const serve = await files(t)
  await menu()
  const page = await list()
  const open = (name: string) => row(page, name).getByRole('button', { name: `Open: ${name}` })
  await download(serve('program.pdf', { body: Buffer.from('MZ\u0090\u0000this is a program') }).url)
  await choose(join(app.dir, 'program.pdf'))
  await says(page, 'program.pdf', /^Done/)
  assert.equal(await open('program.pdf').count(), 0)
  await download(serve('paper.pdf', { body: Buffer.from('%PDF-1.7\n%%EOF\n') }).url)
  const paper = join(app.dir, 'paper.pdf')
  await choose(paper)
  await says(page, 'paper.pdf', /^Done/)
  await press(page, 'paper.pdf', 'Open')
  await until(async () => (await inMain(run, (f) => f.opened.length)) === 1, 'opened')
  await press(page, 'paper.pdf', 'Show in Finder').catch(() => press(page, 'paper.pdf', process.platform === 'win32' ? 'Show in Folder' : 'Show in File Manager'))
  await until(async () => (await inMain(run, (f) => f.shown)).includes(paper), 'shown')
  writeFileSync(paper, 'MZ another file under the name')
  await page.waitForTimeout(400)
  await listen(page)
  await press(page, 'paper.pdf', 'Open')
  await says(page, 'paper.pdf', /^The file has changed and cannot be opened here$/)
  // Once, and never as it was before the press; then again for the next press.
  await hears(page, ['paper.pdf, The file has changed and cannot be opened here'])
  await press(page, 'paper.pdf', 'Open')
  await hears(page, ['paper.pdf, The file has changed and cannot be opened here', 'paper.pdf, The file has changed and cannot be opened here'])
  assert.equal(await inMain(run, (f) => f.opened.length), 1)
  await page.getByRole('button', { name: 'Clear Finished' }).click()
  await until(async () => (await page.locator('li:not([inert])').count()) === 0, 'cleared')
  assert.equal(existsSync(paper), true)
})

// ---- the window goes while its dialog is open ----

// The system's dialog answers as if Save had been pressed when its window closes
// under it.
const savesWhenClosed = (run: Run) =>
  run.electron.evaluate(({ BrowserWindow, dialog }) => {
    const { f } = globalThis as unknown as { f: Fakes }
    dialog.showSaveDialog = ((window: Electron.BrowserWindow, options: Electron.SaveDialogOptions) =>
      new Promise((answer) => {
        f.asked.push({ parent: window.id, title: options.title!, path: options.defaultPath!, properties: [], answer })
        BrowserWindow.fromId(window.id)!.once('closed', () => answer({ canceled: false, filePath: options.defaultPath }))
      })) as never
  })

const whole = (app: Trial, parts: () => string[]) => until(() => parts().length === 1 && statSync(join(app.data, 'downloads', parts()[0]!)).size === 200_000, 'the whole part')

test('quitting while the save dialog is open saves nothing', async (t) => {
  const { app, run, theirs, download, asked, parts } = await start(t)
  const serve = await files(t)
  await savesWhenClosed(run)
  writeFileSync(join(theirs, 'mine.bin'), 'mine')
  await download(serve('mine.bin').url)
  await asked()
  await whole(app, parts)
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  assert.equal(readFileSync(join(theirs, 'mine.bin'), 'utf8'), 'mine')
  assert.deepEqual(parts(), [])
})

test('closing a second window while its save dialog is open saves nothing', async (t) => {
  const { app, run, main, theirs, download, asked, parts, menu, list } = await start(t)
  await skipWelcome(run.page)
  const serve = await files(t)
  await savesWhenClosed(run)
  writeFileSync(join(theirs, 'mine.bin'), 'mine')
  const opened = run.electron.waitForEvent('window')
  await run.page.evaluate(() => void window.open(location.pathname, '_blank', 'noopener'))
  await (await opened).waitForSelector('h1')
  const second = await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.getAllWindows().find((w) => w.id !== main)!.id, main)
  await download(serve('mine.bin').url, second)
  await asked()
  await whole(app, parts)
  await run.electron.evaluate(({ BrowserWindow }, second) => BrowserWindow.fromId(second)!.close(), second)
  await until(() => parts().length === 0, 'the part gone')
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(readFileSync(join(theirs, 'mine.bin'), 'utf8'), 'mine')
  await menu()
  assert.equal(await (await list()).locator('li').count(), 0)
})

// Opens files of the engine in windows of their own, as a link of the page does.
const openBlank = (run: Run, ...names: string[]) =>
  run.page.evaluate(async (names) => {
    const space = location.pathname.split('/')[2]
    const made = await (await fetch(`/api/spaces/${space}/pages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"meta":{"title":"Alone"}}' })).json()
    const paths: string[] = []
    for (const name of names) {
      const asset = await (
        await fetch(`/api/spaces/${space}/pages/${made.meta.id}/assets?name=${name}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: name })
      ).json()
      paths.push(`/api/spaces/${space}/files${asset.path}`)
    }
    setTimeout(() => paths.forEach((path) => window.open(path, '_blank', 'noopener')), 0)
  }, names)

// The other window goes, or starts to, just before the download is told.
const atDownload = (run: Run, main: number, how: 'destroy' | 'close') =>
  run.electron.evaluate(({ BrowserWindow, session }, [main, how]) => {
    session.fromPartition('persist:local').prependOnceListener('will-download', () => BrowserWindow.fromId(main as number)![how as 'destroy']())
  }, [main, how] as const)

// One on its way out may still be named, and can no longer be asked.
const windowsNow = (run: Run) => run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.webContents?.isDestroyed() === false).map((w) => ({ id: w.id, url: w.webContents.getURL(), visible: w.isVisible() })))
const atStart = (run: Run, id: (all: { id: number; url: string }[]) => boolean) => until(async () => id(await windowsNow(run)), 'a window at the start page')
const answerFor = (run: Run, name: RegExp, path: string) =>
  run.electron.evaluate((_electron, [name, path]) => {
    const { f } = globalThis as unknown as { f: Fakes }
    const at = f.asked.findIndex((a) => new RegExp(name!).test(a.path))
    f.asked.splice(at, 1)[0]!.answer({ canceled: false, filePath: path })
  }, [name.source, path] as const)

test('a blank window that is the only one stays, at the start page, and its download is saved', async (t) => {
  const { app, run, main, choose, asked, parts } = await start(t)
  await skipWelcome(run.page)
  await atDownload(run, main, 'destroy')
  await openBlank(run, 'alone.bin')
  await asked()
  await atStart(run, (all) => all.length === 1 && /\/s\//.test(all[0]!.url))
  const [kept] = await windowsNow(run)
  assert.equal(kept!.visible, true)
  assert.deepEqual(await inMain(run, (f) => f.asked.map((a) => a.parent)), [kept!.id])
  const target = join(app.dir, 'alone.bin')
  await choose(target)
  await until(() => holds(target, 'alone.bin') && parts().length === 0, 'saved')
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.deepEqual((await windowsNow(run)).map((w) => w.id), [kept!.id])
})

test('two blank windows and no other: both files are saved, and a window is left', async (t) => {
  const { app, run, main, parts } = await start(t)
  await skipWelcome(run.page)
  await atDownload(run, main, 'destroy')
  await openBlank(run, 'first.bin', 'second.bin')
  await until(async () => (await inMain(run, (f) => f.asked.length)) === 2, 'two dialogs')
  await atStart(run, (all) => all.length >= 1 && all.every((w) => /\/s\//.test(w.url)))
  await answerFor(run, /first/, join(app.dir, 'first.bin'))
  await answerFor(run, /second/, join(app.dir, 'second.bin'))
  await until(() => holds(join(app.dir, 'first.bin'), 'first.bin') && holds(join(app.dir, 'second.bin'), 'second.bin') && parts().length === 0, 'both saved')
  assert.ok((await windowsNow(run)).length >= 1)
})

test('the other window is still closing when the answer comes: the file is saved, and a window is left', async (t) => {
  const { app, run, main, choose, asked, parts } = await start(t)
  await skipWelcome(run.page)
  await run.page.evaluate(() => window.addEventListener('beforeunload', (e) => e.preventDefault()))
  // The page needs a gesture before its refusal counts.
  await run.page.locator('h1').first().click({ force: true })
  await atDownload(run, main, 'close')
  await openBlank(run, 'held.bin')
  await asked()
  const target = join(app.dir, 'held.bin')
  await choose(target)
  await until(() => holds(target, 'held.bin') && parts().length === 0, 'saved')
  await atStart(run, (all) => all.some((w) => w.id !== main && /\/s\//.test(w.url)))
})

test('the last window closed over a save dialog, then Keep Downloading: nothing is written', async (t) => {
  const { app, run, main, theirs, download, choose, asked, parts } = await start(t)
  const serve = await files(t)
  const running = serve('running.bin', { holdAt: 100_000 })
  await download(running.url)
  await choose(join(app.dir, 'running.bin'))
  writeFileSync(join(theirs, 'mine.bin'), 'mine')
  // The system's dialog answers as if Save had been pressed when its window is
  // asked to close.
  await run.electron.evaluate(({ BrowserWindow, dialog }) => {
    const real = dialog.showSaveDialog
    dialog.showSaveDialog = ((window: Electron.BrowserWindow, options: Electron.SaveDialogOptions) => {
      dialog.showSaveDialog = real
      return new Promise((answer) => {
        ;(globalThis as unknown as { f: Fakes }).f.asked.push({ parent: window.id, title: options.title!, path: options.defaultPath!, properties: [], answer })
        BrowserWindow.fromId(window.id)!.once('close', () => answer({ canceled: false, filePath: options.defaultPath }))
      })
    }) as never
  })
  await download(serve('mine.bin').url)
  await asked()
  await until(() => parts().length === 2, 'both under way')
  await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.close(), main)
  await until(async () => (await inMain(run, (f) => f.boxes.length)) === 1, 'the question')
  await answerBox(run, 0)
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(readFileSync(join(theirs, 'mine.bin'), 'utf8'), 'mine')
  await run.electron.evaluate(() => void ((globalThis as unknown as { f: Fakes }).f.asked.length = 0))
  await download(serve('later.bin').url)
  await choose(join(app.dir, 'later.bin'))
  await until(() => existsSync(join(app.dir, 'later.bin')), 'a later one saved')
})

// ---- the question before quitting ----

const answerBox = (run: Run, response: number) =>
  run.electron.evaluate((_electron, response) => (globalThis as unknown as { f: Fakes }).f.boxes.shift()!.answer({ response, checkboxChecked: false }), response)
const boxCount = (run: Run) => inMain(run, (f) => f.boxes.length)
const ends = (run: Run) => Promise.race([run.exited, new Promise((_, no) => setTimeout(() => no(new Error('still running after 12 s')), 12_000).unref())])

// A download under way, and the question over it.
async function asked1(t: TestContext) {
  const the = await start(t)
  const serve = await files(t)
  const slow = serve('slow.bin', { holdAt: 100_000 })
  await the.download(slow.url)
  await the.choose(join(the.app.dir, 'slow.bin'))
  await until(() => the.parts().length === 1, 'under way')
  return { ...the, serve, slow, quit: () => the.run.electron.evaluate(({ app }) => app.quit()) }
}

test('the question ends by itself when all it asks about is saved, and the app quits', async (t) => {
  const { app, run, slow, quit } = await asked1(t)
  const closed = join(app.dir, 'box-closed')
  await run.electron.evaluate(({ dialog }, closed) => {
    const fs = process.getBuiltinModule('node:fs')
    dialog.showMessageBox = ((_window: unknown, options: Electron.MessageBoxOptions) =>
      new Promise(() => {
        ;(globalThis as unknown as { f: Fakes }).f.boxes.push({ parent: 0, message: options.message, detail: '', buttons: [], answer: () => {} })
        options.signal?.addEventListener('abort', () => fs.writeFileSync(closed, ''))
      })) as never
  }, closed)
  await quit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  slow.release()
  await ends(run)
  assert.equal(existsSync(closed), true, 'the box was taken away')
  assert.equal(holds(join(app.dir, 'slow.bin'), slow.file.body), true)
})

test('one begun after the question keeps it open while its place is being chosen', async (t) => {
  const { app, run, serve, slow, download, asked, choose, quit } = await asked1(t)
  await quit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  await download(serve('new.bin').url)
  await asked()
  slow.release()
  await until(() => holds(join(app.dir, 'slow.bin'), slow.file.body), 'the first one saved')
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(await inMain(run, (f) => f.asked.length), 1, 'still being asked where')
  // Given up: nothing is left to wait for.
  await choose(null)
  await ends(run)
})

// The page of a window then refuses to close until window.hold is unset.
async function holdPage(run: Run): Promise<void> {
  await run.page.evaluate(() => {
    Object.assign(window, { hold: true })
    addEventListener('beforeunload', (event) => (window as unknown as { hold: boolean }).hold && event.preventDefault())
  })
  // The page needs a gesture before its refusal counts.
  await run.page.locator('h1').first().click({ force: true })
  // Chromium closes a page that does not refuse within about half a second, so one
  // that is still busy with its start would go unasked.
  await run.page.evaluate(async () => {
    for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => requestIdleCallback(() => setTimeout(resolve, 100), { timeout: 5_000 }))
  })
}

for (const end of ['kept', 'gone', 'the system ends the session']) {
  test(`A holds and is closing, B has closed, quit: no question on A while it closes (then ${end})`, async (t) => {
    const { run, main, quit } = await asked1(t)
    await skipWelcome(run.page)
    const opened = run.electron.waitForEvent('window')
    await run.page.evaluate(() => void window.open(location.pathname, '_blank', 'noopener'))
    await (await opened).waitForSelector('h1')
    await holdPage(run)
    await run.electron.evaluate(({ BrowserWindow }, main) => {
      const all = BrowserWindow.getAllWindows()
      all.find((w) => w.id === main)!.close()
      all.find((w) => w.id !== main)!.close()
    }, main)
    await until(async () => (await windowsNow(run)).length === 1, 'B gone')
    await quit()
    // Whether A is to stay is asked first; only then about the download.
    await until(async () => (await boxCount(run)) >= 1, 'a box')
    await new Promise((resolve) => setTimeout(resolve, 500))
    const boxes = () => inMain(run, (f) => f.boxes.map((b) => [/not finished/.test(b.message), b.parent] as const))
    assert.deepEqual(await boxes(), [[false, main]])
    if (end === 'the system ends the session') {
      await run.electron.evaluate(({ powerMonitor }) => void powerMonitor.emit('shutdown', { preventDefault: () => {} })).catch(() => {})
      return void (await ends(run))
    }
    await answerBox(run, end === 'kept' ? 0 : 1)
    await until(async () => (await boxes()).some(([download]) => download), 'the question')
    const [[, parent]] = (await boxes()) as [[boolean, number]]
    if (end === 'kept') assert.equal(parent, main)
    else await atStart(run, (all) => all.length === 1 && all[0]!.id === parent && all[0]!.id !== main)
  })
}

test('quit while a page holds, then a file link: no window for it; Keep Open, and closing the one left ends the app', async (t) => {
  const { run, main, parts } = await start(t)
  await skipWelcome(run.page)
  await holdPage(run)
  await run.electron.evaluate(({ app }) => app.quit())
  await until(async () => (await boxCount(run)) === 1, 'whether to keep it open')
  await run.electron.evaluate(({ session }) => void session.fromPartition('persist:local').once('will-download', () => Object.assign(globalThis, { began: true })))
  await openBlank(run, 'late.bin')
  await until(() => run.electron.evaluate(() => 'began' in globalThis), 'the download')
  await answerBox(run, 0)
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.deepEqual((await windowsNow(run)).map((w) => w.id), [main])
  assert.equal(await inMain(run, (f) => f.asked.length), 0)
  assert.deepEqual(parts(), [])
  await run.page.evaluate(() => void Object.assign(window, { hold: false }))
  await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.close(), main).catch(() => {})
  await ends(run)
})

test('one that failed meanwhile: the question stays; the window goes with it: quitting goes on', async (t) => {
  const { app, run, main, download, choose, serve, slow, quit, parts } = await asked1(t)
  const lost = serve('lost.bin', { holdAt: 100_000 })
  await download(lost.url)
  await choose(join(app.dir, 'no such folder', 'lost.bin'))
  await until(() => parts().length === 2, 'both under way')
  await quit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  lost.release()
  slow.release()
  await until(() => parts().length === 0, 'both ended')
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(await boxCount(run), 1)
  assert.equal((await windowsNow(run)).length, 1)
  await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.destroy(), main).catch(() => {})
  await ends(run)
})

test('the question’s window goes: asked again, on a window', async (t) => {
  const { run, main, quit } = await asked1(t)
  await quit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.destroy(), main)
  await until(async () => (await boxCount(run)) === 2, 'asked again')
  const parent = await inMain(run, (f) => f.boxes[1]!.parent)
  await atStart(run, (all) => all.length === 1 && all[0]!.id === parent && /\/s\//.test(all[0]!.url))
  await answerBox(run, 0)
  await answerBox(run, 0)
  // Kept: a later quit asks as before.
  await quit()
  await until(async () => (await boxCount(run)) === 1, 'asked at the next quit')
})

// On macOS a try to close its window takes the box away, which answers as if
// cancelled, also when the window stays.
test('a box taken away by a close of its window is not an answer', async (t) => {
  const { run, main, quit } = await asked1(t)
  await run.electron.evaluate(({ BrowserWindow, dialog }) => {
    const real = dialog.showMessageBox as unknown as (...given: unknown[]) => Promise<{ response: number }>
    dialog.showMessageBox = ((window: Electron.BrowserWindow, options: unknown) => {
      const answered = real(window, options)
      const box = (globalThis as unknown as { f: Fakes }).f.boxes.at(-1)!
      BrowserWindow.fromId(window.id)!.once('close', () => box.answer({ response: 0 }))
      return answered
    }) as never
  })
  await quit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.close(), main)
  await until(async () => (await boxCount(run)) === 2, 'asked again')
})

test('the last window destroyed: the question is on a new window, never on none', async (t) => {
  const { run, main, parts } = await asked1(t)
  await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.destroy(), main)
  await until(async () => (await boxCount(run)) === 1, 'the question')
  const parent = await inMain(run, (f) => f.boxes[0]!.parent)
  assert.notEqual(parent, null)
  await atStart(run, (all) => all.length === 1 && all[0]!.id === parent && /\/s\//.test(all[0]!.url))
  await answerBox(run, 0)
  assert.equal(parts().length, 1)
})

test('quit, a second start and SIGTERM with the question open: one question, which still answers', { skip: process.platform === 'win32' }, async (t) => {
  const { run, quit, parts } = await asked1(t)
  await quit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  await quit()
  await run.electron.evaluate(({ app }) => void app.emit('second-instance'))
  run.electron.process().kill('SIGTERM')
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(await boxCount(run), 1)
  await answerBox(run, 1).catch(() => {})
  await ends(run)
  assert.deepEqual(parts(), [])
})

// The engine killed and its view on the window, with a download paused.
async function stopped(t: TestContext) {
  const the = await asked1(t)
  await skipWelcome(the.run.page)
  await the.menu()
  await press(await the.list(), 'slow.bin', 'Pause')
  const view = () => the.run.electron.windows().find((w) => w.url().endsWith('crash.html') && !w.isClosed())
  process.kill((await enginePids(the.run.electron))[0]!, 'SIGKILL')
  await until(() => view() !== undefined, 'the view')
  await view()!.locator('#quit').waitFor()
  const pressQuit = () => view()!.locator('#quit').click().catch(() => {})
  return { ...the, view, pressQuit }
}

// The signals of the boxes, to see whether one was taken back.
const keepSignals = (run: Run) =>
  run.electron.evaluate(({ dialog }) => {
    const real = dialog.showMessageBox as unknown as (...given: unknown[]) => Promise<object>
    const signals: AbortSignal[] = []
    Object.assign(globalThis, { signals })
    dialog.showMessageBox = ((window: unknown, options: Electron.MessageBoxOptions) => (signals.push(options.signal!), real(window, options))) as never
  })
const takenBack = (run: Run) => run.electron.evaluate(() => (globalThis as unknown as { signals: AbortSignal[] }).signals[0]!.aborted)

test('quit from the card of a stopped engine: the question is on its window, above the card', async (t) => {
  const { run, main, view, pressQuit, parts } = await stopped(t)
  await pressQuit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  assert.equal(await inMain(run, (f) => f.boxes[0]!.parent), main)
  await answerBox(run, 0)
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.ok(view(), 'the card stays')
  assert.equal(parts().length, 1)
  await pressQuit()
  await until(async () => (await boxCount(run)) === 1, 'asked again')
  await answerBox(run, 1).catch(() => {})
  await ends(run)
  assert.deepEqual(parts(), [])
})

test('the card goes while the question is on its window: that box stays, and is answered as before', async (t) => {
  const { run, main, view, pressQuit, parts } = await stopped(t)
  await keepSignals(run)
  await pressQuit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  assert.equal(await inMain(run, (f) => f.boxes[0]!.parent), main)
  await view()!.locator('#restart').click().catch(() => {})
  await until(() => view() === undefined, 'the card gone', 60_000)
  assert.equal(await boxCount(run), 1)
  assert.equal(await takenBack(run), false)
  await answerBox(run, 0)
  assert.equal(parts().length, 1)
  // Quitting is not stuck: it asks as before.
  await run.electron.evaluate(({ app }) => app.quit())
  await until(async () => (await boxCount(run)) === 1, 'asked at the next quit')
})

test('the engine stops while the question is open: that box stays, above the card', async (t) => {
  const { run, main, quit, parts } = await asked1(t)
  await keepSignals(run)
  await quit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  assert.equal(await inMain(run, (f) => f.boxes[0]!.parent), main)
  process.kill((await enginePids(run.electron))[0]!, 'SIGKILL')
  await until(() => run.electron.windows().some((w) => w.url().endsWith('crash.html')), 'the card', 20_000)
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(await boxCount(run), 1)
  assert.equal(await takenBack(run), false)
  await answerBox(run, 0)
  assert.equal(parts().length, 1)
  await quit()
  await until(async () => (await boxCount(run)) === 1, 'asked at the next quit')
})

test('the window under the card is asked to close with the question on it: asked again', async (t) => {
  const { run, main, pressQuit } = await stopped(t)
  await pressQuit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  // It stays: only the asking takes a sheet away.
  await run.electron.evaluate(({ BrowserWindow }, main) => void BrowserWindow.fromId(main)!.emit('close', { preventDefault() {}, defaultPrevented: true }), main)
  await until(async () => (await boxCount(run)) === 2, 'asked again')
})

test('the session ends with the question open and its window hidden: nothing is shown', { skip: process.platform === 'win32' }, async (t) => {
  const { run, main, quit } = await asked1(t)
  await quit()
  await until(async () => (await boxCount(run)) === 1, 'the question')
  const mark = join(mkdtempSync(join(tmpdir(), 'pb-shown-')), 'shown')
  t.after(() => rmSync(dirname(mark), { recursive: true }))
  await run.electron.evaluate(({ BrowserWindow, powerMonitor }, [main, mark]) => {
    const window = BrowserWindow.fromId(main as number)!
    window.hide()
    const { writeFileSync } = process.getBuiltinModule('node:fs')
    for (const name of ['show', 'restore', 'showInactive', 'focus'] as const) window[name] = () => writeFileSync(mark as string, name)
    setImmediate(() => powerMonitor.emit('shutdown' as never, { preventDefault() {} }))
  }, [main, mark] as const)
  await ends(run)
  assert.equal(existsSync(mark), false)
})

for (const away of ['minimize', 'hide'] as const) {
  test(`quit with the window ${away === 'hide' ? 'hidden' : 'minimized'}: it is brought back with the question, also at a second quit`, async (t) => {
    const { run, main, quit } = await asked1(t)
    const back = () =>
      run.electron.evaluate(({ BrowserWindow }, main) => {
        const window = BrowserWindow.fromId(main)!
        return window.isVisible() && !window.isMinimized()
      }, main)
    const goAway = async () => {
      await run.electron.evaluate(({ BrowserWindow }, [main, away]) => BrowserWindow.fromId(main as number)![away as 'hide' | 'minimize'](), [main, away] as const)
      await until(async () => !(await back()), 'the window away')
    }
    await goAway()
    await quit()
    await until(async () => (await boxCount(run)) === 1, 'the question')
    await until(back, 'the window back', 5_000)
    await goAway()
    await quit()
    await until(back, 'the window back again', 5_000)
    assert.equal(await boxCount(run), 1)
  })
}

// ---- zoom ----

// What a view of the shell's own shows after its zoom was changed, was closed
// and came again.
const zoomOf = (run: Run, page: string, set?: number) =>
  run.electron.evaluate(({ webContents }, [page, set]) => {
    const contents = webContents.getAllWebContents().find((c) => c.getURL().endsWith(page as string) && !c.isDestroyed())
    if (set) contents?.setZoomFactor(set as number)
    return contents?.getZoomFactor() ?? 0
  }, [page, set] as const)

test('the find bar and the list are at 1 when they open again', async (t) => {
  const { run, menu, list, views } = await start(t)
  const item = (label: string) =>
    run.electron.evaluate(({ Menu }, label) => Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []).find((i) => i.label === label)!.click(), label)
  const bar = () => run.electron.windows().find((w) => w.url().endsWith('find.html') && !w.isClosed())
  const openBar = async () => {
    await item('Find in Page…')
    await until(() => bar() !== undefined, 'the bar')
    await bar()!.waitForFunction(() => (document.getElementById('text') as HTMLInputElement).placeholder !== '')
  }
  await openBar()
  assert.equal(await zoomOf(run, 'find.html', 1.5), 1.5)
  await bar()!.locator('#text').press('Escape').catch(() => {})
  await until(async () => (await zoomOf(run, 'find.html')) === 0, 'the bar gone')
  // Also from the windows Playwright knows, or the next one found is the old one.
  await until(() => bar() === undefined, 'the bar closed')
  await openBar()
  await until(async () => (await zoomOf(run, 'find.html')) === 1, 'the bar at 1')
  await bar()!.locator('#text').press('Escape').catch(() => {})
  await menu()
  await list()
  assert.equal(await zoomOf(run, 'downloads.html', 1.5), 1.5)
  await (await list()).locator('#close').click()
  await until(async () => (await views()).length === 0 && (await zoomOf(run, 'downloads.html')) === 0, 'the list gone')
  await menu()
  await list()
  await until(async () => (await zoomOf(run, 'downloads.html')) === 1, 'the list at 1')
})

test('the view of a stopped engine is at 1 when it comes again', async (t) => {
  const { run } = await start(t)
  await skipWelcome(run.page)
  const view = () => run.electron.windows().find((w) => w.url().endsWith('crash.html') && !w.isClosed())
  const stop = async () => {
    await until(async () => (await enginePids(run.electron)).length === 1, 'the engine')
    process.kill((await enginePids(run.electron))[0]!, 'SIGKILL')
    await until(() => view() !== undefined, 'the view')
    await view()!.locator('#restart').waitFor()
  }
  await stop()
  assert.equal(await zoomOf(run, 'crash.html', 1.5), 1.5)
  await view()!.locator('#restart').click().catch(() => {})
  await until(async () => (await zoomOf(run, 'crash.html')) === 0, 'the view gone')
  // Also from the windows Playwright knows, or the next stop finds the old one.
  await until(() => view() === undefined, 'the view closed')
  await stop()
  await until(async () => (await zoomOf(run, 'crash.html')) === 1, 'at 1')
})

test('a list from the icon stays under it after Zoom In', async (t) => {
  const { run, main, list, views } = await start(t)
  await skipWelcome(run.page)
  await run.electron.evaluate(({ BrowserWindow }, main) => {
    BrowserWindow.fromId(main)!.isFocused = () => true
  }, main)
  assert.equal(await call(run.page, 'downloads.show', { x: 600, y: 8, width: 28, height: 28 }), 'ok')
  await list()
  const [width, inner] = await Promise.all([run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.getContentSize()[0]!, main), run.page.evaluate(() => innerWidth)])
  assert.equal(width, inner)
  const factor = await run.electron.evaluate(({ BrowserWindow, Menu }, main) => {
    Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []).find((i) => i.label === 'Zoom In')!.click()
    return BrowserWindow.fromId(main)!.webContents.getZoomFactor()
  }, main)
  assert.ok(factor > 1)
  const at = (await views())[0]!.bounds
  assert.deepEqual([at.x, at.y], [Math.max(-4, Math.round(width! - (width! - 628) * factor) - 372), Math.round(36 * factor)])
})

// ---- the place ----

test('a file changed after the person agreed to replace it is kept', async (t) => {
  const { app, download, choose, menu, list } = await start(t)
  const serve = await files(t)
  const slow = serve('same.bin', { holdAt: 100_000 })
  const target = join(app.dir, 'same.bin')
  writeFileSync(target, 'old')
  await download(slow.url)
  await choose(target)
  await menu()
  const page = await list()
  await says(page, 'same.bin', /of 200 KB/)
  writeFileSync(target, 'newer work')
  slow.release()
  await says(page, 'same (2).bin', /^Done/)
  assert.equal(readFileSync(target, 'utf8'), 'newer work')
})

test('a place that cannot be looked at: told in the row, not lost', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const { app, download, choose, menu, list, parts } = await start(t)
  const serve = await files(t)
  const shut = join(app.dir, 'shut')
  mkdirSync(shut)
  chmodSync(shut, 0)
  try {
    await download(serve('a.bin').url)
    await choose(join(shut, 'a.bin'))
    await menu()
    await says(await list(), 'a.bin', /^Could not save to the chosen place$/)
    await until(() => parts().length === 0, 'the part deleted')
  } finally {
    chmodSync(shut, 0o700)
  }
})

const mark = (file: string) => execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', file], { encoding: 'utf8' })

test('macOS: a saved file is marked as downloaded; one that could not be is never opened', { skip: process.platform !== 'darwin' }, async (t) => {
  const { app, run, download, choose, menu, list } = await start(t)
  const serve = await files(t)
  const paper = { body: Buffer.from('%PDF-1.7\n%%EOF\n') }
  await menu()
  const page = await list()
  await download(serve('marked.pdf', paper).url)
  await choose(join(app.dir, 'marked.pdf'))
  await says(page, 'marked.pdf', /^Done/)
  assert.match(mark(join(app.dir, 'marked.pdf')), /;PetalBook;/)
  await run.electron.evaluate(() => {
    const programs = process.getBuiltinModule('node:child_process') as unknown as Record<string, (...given: unknown[]) => unknown>
    const real = programs['execFile']!
    programs['execFile'] = (...given) => (given[0] === '/usr/bin/xattr' ? (given.at(-1) as (error: Error) => void)(new Error('no')) : real(...given))
  })
  await download(serve('bare.pdf', paper).url)
  await choose(join(app.dir, 'bare.pdf'))
  await says(page, 'bare.pdf', /^Done/)
  assert.equal(await row(page, 'bare.pdf').getByRole('button', { name: 'Open: bare.pdf' }).count(), 0)
  assert.equal(await row(page, 'marked.pdf').getByRole('button', { name: 'Open: marked.pdf' }).count(), 1)
})

// Renames of the main process wait to be let go; after: the file is moved first.
const holdRenames = (run: Run, only: string, after: boolean) =>
  run.electron.evaluate((_electron, [only, after]) => {
    const fs = process.getBuiltinModule('node:fs/promises') as unknown as Record<string, (a: string, b: string) => Promise<void>>
    const real = fs['rename']!
    const gate = new Promise<void>((resolve) => Object.assign(globalThis, { letGo: resolve }))
    Object.assign(globalThis, { held: [] as string[] })
    fs['rename'] = async (a, b) => {
      if (!a.endsWith(only as string)) return real(a, b)
      const held = (globalThis as unknown as { held: string[] }).held
      if (after) await real(a, b)
      held.push(a)
      await gate
      if (!after) await real(a, b)
    }
  }, [only, after] as const)
const held = (run: Run) => run.electron.evaluate(() => (globalThis as unknown as { held: string[] }).held)
const letGo = (run: Run) => run.electron.evaluate(() => (globalThis as unknown as { letGo(): void }).letGo())

test('Cancel that comes when the file is in place already says that it is there', async (t) => {
  const { app, run, download, choose, menu, list } = await start(t)
  const serve = await files(t)
  const target = join(app.dir, 'late.bin')
  // Replacing is one rename.
  writeFileSync(target, 'old')
  await holdRenames(run, '.part', true)
  await menu()
  const page = await list()
  await download(serve('late.bin').url)
  await choose(target)
  await says(page, 'late.bin', /^Saving…$/)
  await press(page, 'late.bin', 'Cancel')
  await letGo(run)
  await says(page, 'late.bin', /^Done/)
  assert.equal(holds(target, 'x'.repeat(200_000)), true)
})

test('the system ends the session during a copy to another disk: the copy goes at once', async (t) => {
  const { app, run, download, choose, parts } = await start(t)
  const serve = await files(t)
  const target = join(app.dir, 'far.bin')
  writeFileSync(target, 'old')
  // The first rename says it is another disk; the one of the copy waits.
  await holdRenames(run, '.petalbook-part', false)
  await run.electron.evaluate(() => {
    const fs = process.getBuiltinModule('node:fs/promises') as unknown as Record<string, (a: string, b: string) => Promise<void>>
    const next = fs['rename']!
    fs['rename'] = async (a, b) => {
      if (a.endsWith('.part') && !a.endsWith('.petalbook-part')) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
      return next(a, b)
    }
  })
  await download(serve('far.bin').url)
  await choose(target)
  await until(async () => (await held(run)).length === 1, 'the copy beside the place')
  const left = await run.electron.evaluate(({ powerMonitor }) => {
    powerMonitor.emit('shutdown', { preventDefault: () => {} })
    const fs = process.getBuiltinModule('node:fs')
    return (globalThis as unknown as { held: string[] }).held.filter((path) => fs.existsSync(path))
  })
  assert.deepEqual(left, [])
  await letGo(run).catch(() => {})
  await run.exited
  assert.deepEqual(parts(), [])
  assert.equal(holds(target, 'old'), true)
})

// ---- the list's view ----

const listContents = (run: Run) =>
  run.electron.evaluate(({ webContents }) => {
    const all = webContents.getAllWebContents().filter((c) => c.getURL().endsWith('downloads.html'))
    return all.map((c) => ({ id: c.id, crashed: c.isCrashed(), zoom: c.isCrashed() ? 0 : c.getZoomFactor() }))
  })

test('a list whose process died is taken away, and opens again', async (t) => {
  const { run, menu, list, views } = await start(t)
  await menu()
  await list()
  await run.electron.evaluate(({ webContents }) => webContents.getAllWebContents().find((c) => c.getURL().endsWith('downloads.html'))!.forcefullyCrashRenderer())
  await until(async () => (await views()).length === 0, 'the dead view gone')
  await menu()
  await until(async () => (await listContents(run)).some((c) => !c.crashed), 'a new list')
  assert.equal((await views()).length, 1)
})

test('zoom with the keyboard in the list zooms the page, not the list', async (t) => {
  const { run, main, menu, list } = await start(t)
  await menu()
  await list()
  const zoom = (label: string) =>
    run.electron.evaluate(
      ({ BrowserWindow, Menu, webContents }, [main, label]) => {
        const item = Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []).find((i) => i.label === label)!
        const contents = webContents.getAllWebContents().find((c) => c.getURL().endsWith('downloads.html'))!
        ;(item.click as (...given: unknown[]) => void)({}, BrowserWindow.fromId(main as number), contents)
        const window = BrowserWindow.fromId(main as number)!
        return { page: window.webContents.getZoomLevel(), list: contents.getZoomFactor() }
      },
      [main, label] as const,
    )
  assert.deepEqual(await zoom('Zoom In'), { page: 0.5, list: 1 })
  assert.deepEqual(await zoom('Zoom In'), { page: 1, list: 1 })
  assert.deepEqual(await zoom('Zoom Out'), { page: 0.5, list: 1 })
  assert.deepEqual(await zoom('Actual Size'), { page: 0, list: 1 })
})

test('a full disk: the first thing told is that there is no room', async (t) => {
  const { app, run, download, choose, list } = await start(t)
  const serve = await files(t)
  const full = serve('full.bin', { etag: '"1"', ranges: true, dropAt: 100_000 })
  await download(full.url)
  await choose(join(app.dir, 'full.bin'))
  const page = await list()
  await says(page, 'full.bin', /^Connection lost$/)
  await page.evaluate(() => {
    const lines: string[] = []
    Object.assign(window, { lines })
    new MutationObserver(() => lines.push(...[...document.querySelectorAll('.line')].map((l) => l.textContent!))).observe(document.getElementById('rows')!, { subtree: true, childList: true, characterData: true })
  })
  await run.electron.evaluate(() => {
    const fs = process.getBuiltinModule('node:fs/promises') as unknown as Record<string, unknown>
    fs['statfs'] = () => new Promise((resolve) => setTimeout(() => resolve({ bavail: 0, bsize: 4096 }), 500))
  })
  Object.assign(full.file, { away: false, refuse: 404 })
  await press(page, 'full.bin', 'Resume')
  await says(page, 'full.bin', /^Not enough disk space$/)
  const lines = await page.evaluate(() => (window as unknown as { lines: string[] }).lines)
  assert.deepEqual(lines.filter((l) => l.startsWith('Cannot continue')), [])
})

test('the list that is not from the icon stays below the find bar', async (t) => {
  const { app, run, download, choose, menu, list, views } = await start(t)
  const serve = await files(t)
  const find = () =>
    run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []).find((i) => i.label === 'Find in Page…')!.click())
  const bar = () =>
    run.electron.evaluate(({ BrowserWindow }) => {
      const all = BrowserWindow.getAllWindows()[0]!.contentView.children as Electron.WebContentsView[]
      const view = all.find((v) => v.webContents?.getURL().endsWith('find.html'))?.getBounds()
      // Without the room for its shadow.
      return view && { y: view.y + 6, height: view.height - 18 }
    })
  // The list that opens by itself leaves the keyboard alone, so it stays open
  // while the bar is used.
  await download(serve('lost.bin', { etag: '"1"', ranges: true, dropAt: 100_000 }).url)
  await choose(join(app.dir, 'lost.bin'))
  await list()
  const top = (await views())[0]!.bounds.y
  await find()
  await until(async () => (await bar()) !== undefined && (await views())[0]!.bounds.y > top, 'moved down')
  const at = (await bar())!
  assert.equal((await views())[0]!.bounds.y, at.y + at.height + 8 - 6)
  // Opened with the bar there already.
  await run.electron.evaluate(({ webContents }) => webContents.getAllWebContents().find((c) => c.getURL().endsWith('downloads.html'))!.executeJavaScript('petalbookDownloads.close()'))
  await until(async () => (await views()).length === 0, 'closed')
  await menu()
  await list()
  assert.equal((await views())[0]!.bounds.y, at.y + at.height + 8 - 6)
  await until(() => run.electron.windows().some((w) => w.url().endsWith('find.html')), 'the bar’s page')
  await run.electron.windows().find((w) => w.url().endsWith('find.html'))!.locator('#text').press('Escape').catch(() => {})
  await until(async () => (await views())[0]!.bounds.y === top, 'back up')
})

test('a list from the icon keeps under it when the window changes', async (t) => {
  const { run, main, list, views } = await start(t)
  await skipWelcome(run.page)
  await run.electron.evaluate(({ BrowserWindow }, main) => {
    const window = BrowserWindow.fromId(main)!
    window.isFocused = () => true
    window.setContentSize(800, 600)
  }, main)
  await until(async () => (await run.page.evaluate(() => innerWidth)) === 800, '800 wide')
  assert.equal(await call(run.page, 'downloads.show', { x: 700, y: 8, width: 28, height: 28 }), 'ok')
  await list()
  assert.equal((await views())[0]!.bounds.x, 728 - 372)
  await run.electron.evaluate(({ BrowserWindow }, main) => BrowserWindow.fromId(main)!.setContentSize(1000, 600), main)
  await until(async () => (await views())[0]!.bounds.x === 928 - 372, 'moved with the right edge')
})

test('Resume with the local engine stopped says why nothing happens', async (t) => {
  const { app, run, main, choose, menu, list } = await start(t)
  await skipWelcome(run.page)
  // The list closes when it loses the keyboard, which the view of the stopped
  // engine, or another program on this computer, may take at any moment.
  await run.electron.evaluate(({ app }) => void app.on('web-contents-created', (_event, contents) => setImmediate(() => contents.removeAllListeners('blur'))))
  // At the engine's address, but sent from here and never to the end: it cannot
  // be finished before it is paused.
  await run.electron.evaluate(({ BrowserWindow, session }, main) => {
    const ses = session.fromPartition('persist:local')
    ses.protocol.handle('http', () => {
      const body = new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(100_000)) })
      return new Response(body, { headers: { 'content-type': 'application/octet-stream', 'content-length': '8000000' } })
    })
    ses.once('will-download', () => ses.protocol.unhandle('http'))
    const contents = BrowserWindow.fromId(main)!.webContents
    contents.downloadURL(new URL('/large.bin', contents.getURL()).href)
  }, main)
  await choose(join(app.dir, 'large.bin'))
  await menu()
  const page = await list()
  const line = page.locator('li:not([inert])')
  await line.getByRole('button', { name: /^Pause:/ }).click()
  await line.getByRole('button', { name: /^Resume:/ }).waitFor()
  const [pid] = await enginePids(run.electron)
  process.kill(pid!, 'SIGKILL')
  await until(async () => (await enginePids(run.electron)).length === 0, 'the engine gone')
  await new Promise((resolve) => setTimeout(resolve, 500))
  await page.waitForTimeout(400)
  await listen(page)
  const why = 'large.bin, PetalBook stopped on this device. Restart it to continue'
  await line.getByRole('button', { name: /^Resume:/ }).click()
  await until(async () => (await line.locator('.note').innerText()) === 'PetalBook stopped on this device. Restart it to continue', 'why')
  await hears(page, [why])
  await line.getByRole('button', { name: /^Resume:/ }).click()
  await hears(page, [why, why])
  // Gone once the engine runs again, and it does not come back with the next
  // loss of it.
  const view = () => run.electron.windows().find((w) => w.url().endsWith('crash.html') && !w.isClosed())
  await until(() => view() !== undefined, 'the view')
  await view()!.locator('#restart').click().catch(() => {})
  await until(async () => (await enginePids(run.electron)).length === 1, 'the engine back')
  await until(async () => (await line.locator('.note').innerText()) === '', 'the note gone')
  process.kill((await enginePids(run.electron))[0]!, 'SIGKILL')
  await until(async () => (await enginePids(run.electron)).length === 0, 'the engine gone again')
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  assert.equal(await line.locator('.note').innerText(), '')
})

test('a downloads folder of the app that cannot be used is said to be that', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  mkdirSync(app.data, { recursive: true })
  mkdirSync(join(app.dir, 'elsewhere'))
  symlinkSync(join(app.dir, 'elsewhere'), join(app.data, 'downloads'))
  const { download, list } = await start(t, app)
  const serve = await files(t)
  await download(serve('a.bin').url)
  await says(await list(), 'a.bin', /^PetalBook cannot use its downloads folder$/)
})

for (const [how, etag, ends] of [
  ['another ETag', '"2"', 'fails'],
  ['the same ETag', '"1"', 'done'],
  ['the same ETag, weak', 'W/"1"', 'done'],
  ['no ETag', undefined, 'done'],
] as const) {
  test(`a server that ignores If-Range and answers a resume with ${how}: ${ends}`, async (t) => {
    const { app, download, choose, list, parts } = await start(t)
    const serve = await files(t)
    const moved = serve('deaf.bin', { etag: '"1"', ranges: true, deaf: true, dropAt: 100_000 })
    await download(moved.url)
    const target = join(app.dir, 'deaf.bin')
    await choose(target)
    const page = await list()
    await says(page, 'deaf.bin', /^Connection lost$/)
    const body = ends === 'fails' ? Buffer.from('y'.repeat(200_000)) : moved.file.body
    Object.assign(moved.file, { away: false, etag, body })
    await press(page, 'deaf.bin', 'Resume')
    await says(page, 'deaf.bin', /^(Done|Cannot continue)/)
    assert.ok(moved.file.asked.at(-1)?.startsWith('bytes='), `asked: ${moved.file.asked}`)
    await until(() => parts().length === 0, 'no part')
    if (ends === 'done') return assert.equal(holds(target, body), true)
    assert.equal(await row(page, 'deaf.bin').locator('.line').innerText(), 'Cannot continue. Download it again')
    assert.equal(existsSync(target), false)
  })
}

test('Open tells apart a file that is gone, one that changed, and one the system cannot open', async (t) => {
  const { app, run, download, choose, menu, list } = await start(t)
  const serve = await files(t)
  await menu()
  const page = await list()
  await download(serve('notes.txt', { body: Buffer.from('as saved') }).url)
  const notes = join(app.dir, 'notes.txt')
  await choose(notes)
  await says(page, 'notes.txt', /^Done/)
  const opened = () => inMain(run, (f) => f.opened.length)
  const show = () => row(page, 'notes.txt').getByRole('button', { name: /^Show in / }).click()
  // Edited and saved: still a text, so it opens.
  writeFileSync(notes, 'edited and saved again')
  await press(page, 'notes.txt', 'Open')
  await until(async () => (await opened()) === 1, 'opened')
  await says(page, 'notes.txt', /^Done/)
  // Gone, and back.
  renameSync(notes, `${notes}.away`)
  await press(page, 'notes.txt', 'Open')
  await says(page, 'notes.txt', /^The file was moved or deleted$/)
  renameSync(`${notes}.away`, notes)
  await show()
  await says(page, 'notes.txt', /^Done/)
  // No longer a text.
  writeFileSync(notes, '#!/bin/sh\necho no\n')
  await press(page, 'notes.txt', 'Open')
  await says(page, 'notes.txt', /^The file has changed and cannot be opened here$/)
  assert.equal(await opened(), 1)
  // Nothing on the system opens it.
  writeFileSync(notes, 'a text again')
  await run.electron.evaluate(({ shell }) => void (shell.openPath = async () => 'No application knows how to open it'))
  await press(page, 'notes.txt', 'Open')
  await says(page, 'notes.txt', /^The system could not open this file$/)
})

// Runs on the app's own Downloads, found in the main process's memory: nothing
// of the app signs out yet, and it has no second place without a server.
const inDownloads = (run: Run, what: string, ...given: unknown[]) =>
  run.electron.evaluate(async (_electron, [what, given]) => {
    const { Session } = process.getBuiltinModule('node:inspector') as unknown as typeof import('node:inspector')
    const session = new Session()
    session.connect()
    const post = (method: string, params: object) =>
      new Promise<any>((resolve, reject) => session.post(method, params, (error: Error | null, result?: object) => (error ? reject(error) : resolve(result))))
    const { result } = await post('Runtime.evaluate', { expression: 'Object.prototype' })
    const { objects } = await post('Runtime.queryObjects', { prototypeObjectId: result.objectId })
    const done = await post('Runtime.callFunctionOn', {
      objectId: objects.objectId,
      functionDeclaration: `function (...given) { (${what as string})(this.find((o) => Object.hasOwn(o, 'turns') && Object.hasOwn(o, 'moves')), ...given) }`,
      arguments: (given as unknown[]).map((value) => ({ value })),
    })
    session.disconnect()
    if (done.exceptionDetails) throw new Error(done.exceptionDetails.exception.description)
  }, [what, given] as const)
const forget = (run: Run, place: 'local' | 'account') => inDownloads(run, '(downloads, place) => downloads.forget(place)', place)
// As if the download of this name were of the server's place.
const ofAccount = (run: Run, name: string) => inDownloads(run, "(downloads, name) => { for (const d of [...downloads.entries.values()]) if (d.name === name) d.place = 'account' }", name)

test('a place signed out of: its downloads are cancelled and gone from the list, and nothing of them is written', async (t) => {
  const { app, run, download, asked, choose, menu, list, parts } = await start(t)
  await skipWelcome(run.page)
  const serve = await files(t)
  const state = async () => ((await call(run.page, 'downloads.state')) as { state: string }).state
  await menu()
  const page = await list()
  const rows = () => page.locator('li:not([inert])').count()
  const saved = join(app.dir, 'saved.bin')
  await download(serve('saved.bin').url)
  await choose(saved)
  await says(page, 'saved.bin', /^Done/)
  await download(serve('lost.bin', { etag: '"1"', ranges: true, dropAt: 100_000 }).url)
  await choose(join(app.dir, 'lost.bin'))
  await says(page, 'lost.bin', /^Connection lost$/)
  const going = serve('going.bin', { holdAt: 100_000 })
  await download(going.url)
  await choose(join(app.dir, 'going.bin'))
  await says(page, 'going.bin', /100 KB of 200 KB/)
  // One whose move is held just before the file takes the place of another.
  const moving = join(app.dir, 'moving.bin')
  writeFileSync(moving, 'what was there')
  await run.electron.evaluate((_electron, only) => {
    const fs = process.getBuiltinModule('node:fs/promises') as unknown as Record<string, (path: string) => Promise<unknown>>
    const real = fs['lstat']!
    const gate = new Promise<void>((resolve) => Object.assign(globalThis, { letGo: resolve }))
    Object.assign(globalThis, { held: [] as string[] })
    fs['lstat'] = async (path) => {
      if (path === only) {
        ;(globalThis as unknown as { held: string[] }).held.push(path)
        await gate
      }
      return real(path)
    }
  }, moving)
  await download(serve('moving.bin').url)
  await choose(moving)
  await until(async () => (await held(run)).length === 1, 'the move')
  // One with its dialog open, and one that waits for it.
  const open = serve('open.bin', { holdAt: 100_000 })
  await download(open.url)
  await asked()
  await download(serve('queued.bin', { holdAt: 100_000 }).url)
  await until(() => parts().length >= 4, 'the parts')
  await until(async () => (await rows()) === 4, 'the rows')

  await forget(run, 'account')
  assert.equal(await rows(), 4)
  await forget(run, 'local')
  await until(async () => (await rows()) === 0, 'the list emptied')
  assert.equal(await state(), 'none')
  await letGo(run)
  await choose(join(app.dir, 'open.bin'))
  await until(() => parts().length === 0, 'the parts deleted')
  await page.waitForTimeout(500)
  assert.equal(await inMain(run, (f) => f.asked.length), 0, 'the one that waited asked')
  assert.equal(await rows(), 0)
  assert.equal(await state(), 'none')
  assert.deepEqual(['lost.bin', 'going.bin', 'open.bin', 'queued.bin'].filter((n) => existsSync(join(app.dir, n))), [])
  assert.equal(readFileSync(moving, 'utf8'), 'what was there')
  // What had been saved is the person's.
  assert.equal(existsSync(saved), true)
  await download(serve('next.bin').url)
  await choose(join(app.dir, 'next.bin'))
  await says(page, 'next.bin', /^Done/)
})

for (const left of [1, 0]) {
  test(`signing out while the quit question is open: ${left ? 'asked again with what is left' : 'nothing is left, and the app quits'}`, async (t) => {
    const { app, run, serve, download, choose, parts, quit } = await asked1(t)
    if (left) {
      await download(serve('theirs.bin', { holdAt: 100_000 }).url)
      await choose(join(app.dir, 'theirs.bin'))
      await until(() => parts().length === 2, 'both under way')
      await ofAccount(run, 'theirs.bin')
    }
    await quit()
    await until(async () => (await boxCount(run)) === 1, 'the question')
    await forget(run, 'local')
    if (!left) return void (await ends(run))
    await until(async () => (await boxCount(run)) === 2, 'asked again')
    assert.deepEqual(await inMain(run, (f) => f.boxes.map((b) => b.message)), ['2 downloads are not finished.', '1 download is not finished.'])
    await run.electron.evaluate(() => void (globalThis as unknown as { f: Fakes }).f.boxes.shift())
    await answerBox(run, 0)
    // The file of the one that was forgotten goes a moment later on Windows, which holds it while it is being closed.
    await until(() => parts().length === 1, 'its file gone')
  })
}

// An editor that saves beside the file and takes its name leaves no mark.
const replace = (path: string, body: string) => {
  writeFileSync(`${path}.new`, body)
  renameSync(`${path}.new`, path)
}

test('a file that was replaced is marked again before it is opened, and not opened when that fails', { skip: process.platform !== 'darwin' }, async (t) => {
  const { app, run, download, choose, menu, list } = await start(t)
  const serve = await files(t)
  await menu()
  const page = await list()
  await download(serve('notes.txt', { body: Buffer.from('as saved') }).url)
  const notes = join(app.dir, 'notes.txt')
  await choose(notes)
  await says(page, 'notes.txt', /^Done/)
  const opened = () => inMain(run, (f) => f.opened.length)
  replace(notes, 'another file')
  await press(page, 'notes.txt', 'Open')
  await until(async () => (await opened()) === 1, 'opened')
  assert.match(mark(notes), /;PetalBook;/)
  await run.electron.evaluate(() => {
    const programs = process.getBuiltinModule('node:child_process') as unknown as Record<string, (...given: unknown[]) => unknown>
    const real = programs['execFile']!
    programs['execFile'] = (...given) => (given[0] === '/usr/bin/xattr' ? (given.at(-1) as (error: Error) => void)(new Error('no')) : real(...given))
  })
  replace(notes, 'a third one')
  await press(page, 'notes.txt', 'Open')
  await says(page, 'notes.txt', /^The file has changed and cannot be opened here$/)
  assert.equal(await opened(), 1)
})

test('a file that changes while it is looked at is not opened', async (t) => {
  const { app, run, download, choose, menu, list } = await start(t)
  const serve = await files(t)
  await menu()
  const page = await list()
  await download(serve('notes.txt', { body: Buffer.from('as saved') }).url)
  const notes = join(app.dir, 'notes.txt')
  await choose(notes)
  await says(page, 'notes.txt', /^Done/)
  await run.electron.evaluate((_electron, notes) => {
    const fs = process.getBuiltinModule('node:fs/promises') as unknown as Record<string, (...given: unknown[]) => Promise<{ close(): Promise<void> }>>
    const other = process.getBuiltinModule('node:fs')
    const real = fs['open']!
    // Another takes its name once it has been read.
    fs['open'] = async (...given) => {
      const handle = await real(...given)
      if (given[0] !== notes) return handle
      const close = handle.close.bind(handle)
      handle.close = async () => {
        await close()
        other.writeFileSync(`${notes}.new`, '#!/bin/sh\n')
        other.renameSync(`${notes}.new`, notes)
      }
      return handle
    }
  }, notes)
  await press(page, 'notes.txt', 'Open')
  await says(page, 'notes.txt', /^The file has changed and cannot be opened here$/)
  assert.equal(await inMain(run, (f) => f.opened.length), 0)
})

// The server starts again with another file, drops it after so many bytes, and
// then sends the rest of it.
for (const [what, size, first, second] of [
  ['part way', 200_000, 100_000, 50_000],
  ['before its first byte', 200_000, 100_000, 0],
  ['a very small one', 10, 5, undefined],
] as const) {
  test(`a file that changed and starts again is not taken for a joined one: ${what}`, async (t) => {
    const { app, run, download, choose, list, parts } = await start(t)
    const serve = await files(t)
    const again = serve('again.bin', { body: Buffer.from('x'.repeat(size)), etag: '"1"', ranges: true, dropAt: first })
    await download(again.url)
    const target = join(app.dir, 'again.bin')
    await choose(target)
    const page = await list()
    const lost = () => says(page, 'again.bin', /^Connection lost/)
    await lost()
    // The new version's tag is told while nothing of it is here, before any loss.
    await inDownloads(run, `(downloads) => {
      const { item } = [...downloads.entries.values()][0]
      globalThis.told = []
      item.on('updated', (_event, state) => told.push([state, item.getReceivedBytes(), item.getETag()]))
    }`)
    const body = Buffer.from('y'.repeat(size))
    Object.assign(again.file, { away: false, etag: '"2"', body, dropAt: second })
    await press(page, 'again.bin', 'Resume')
    if (second !== undefined) {
      await until(() => again.file.away === true, 'dropped again')
      await lost()
      again.file.away = false
      await press(page, 'again.bin', 'Resume')
    }
    await says(page, 'again.bin', /^(Done|Cannot continue)/)
    assert.equal(await row(page, 'again.bin').locator('.line').innerText(), `Done · ${size === 10 ? '10 B' : '200 KB'}`)
    assert.equal(holds(target, body), true)
    await until(() => parts().length === 0, 'no part')
    assert.deepEqual(await run.electron.evaluate(() => (globalThis as unknown as { told: unknown[][] }).told.find(([, , etag]) => etag !== '"1"')), ['progressing', 0, '"2"'])
  })
}

// The same without a tag to compare: by the time of the last change.
const [monday, tuesday] = ['Mon, 30 Nov 2026 10:00:00 GMT', 'Tue, 01 Dec 2026 10:00:00 GMT']
for (const [what, before, after, deaf, ends] of [
  ['another time', { modified: monday }, { modified: tuesday }, true, 'fails'],
  ['another time, the tag gone', { etag: '"1"', modified: monday }, { etag: undefined, modified: tuesday }, true, 'fails'],
  ['another time and now a tag', { modified: monday }, { etag: '"2"', modified: tuesday }, true, 'fails'],
  ['the same time', { modified: monday }, { modified: monday }, true, 'done'],
  ['the same time, written otherwise', { modified: monday }, { modified: 'Monday, 30-Nov-26 10:00:00 GMT' }, true, 'done'],
  ['the same tag and another time', { etag: '"1"', modified: monday }, { etag: '"1"', modified: tuesday }, true, 'done'],
  ['no time any more', { modified: monday }, { modified: undefined }, true, 'done'],
  ['another time, and started again', { modified: monday }, { modified: tuesday }, false, 'done'],
] as const) {
  test(`a resume without a tag to compare, ${what}: ${ends}`, async (t) => {
    const { app, download, choose, list, parts } = await start(t)
    const serve = await files(t)
    const plain = serve('plain.bin', { ...before, ranges: true, deaf, dropAt: 100_000 })
    await download(plain.url)
    const target = join(app.dir, 'plain.bin')
    await choose(target)
    const page = await list()
    await says(page, 'plain.bin', /^Connection lost/)
    const body = ends === 'fails' || !deaf ? Buffer.from('y'.repeat(200_000)) : plain.file.body
    Object.assign(plain.file, { away: false, body, ...after })
    await press(page, 'plain.bin', 'Resume')
    await says(page, 'plain.bin', /^(Done|Cannot continue)/)
    assert.ok(plain.file.asked.at(-1)?.startsWith('bytes='), `asked: ${plain.file.asked}`)
    await until(() => parts().length === 0, 'no part')
    if (ends === 'done') return assert.equal(holds(target, body), true)
    assert.equal(await row(page, 'plain.bin').locator('.line').innerText(), 'Cannot continue. Download it again')
    assert.equal(existsSync(target), false)
  })
}

test('signing out while another place’s file takes its name: the file stays, and what was seen stays seen', async (t) => {
  const { app, run, download, choose, menu, list, views } = await start(t)
  await skipWelcome(run.page)
  const serve = await files(t)
  const state = async () => ((await call(run.page, 'downloads.state')) as { state: string }).state
  await download(serve('theirs.bin').url)
  await choose(join(app.dir, 'theirs.bin'))
  await until(async () => (await state()) === 'done', 'done')
  await ofAccount(run, 'theirs.bin')
  const mine = join(app.dir, 'mine.bin')
  writeFileSync(mine, 'what was there')
  await holdRenames(run, '.part', true)
  await download(serve('mine.bin').url)
  await choose(mine)
  await until(async () => (await held(run)).length === 1, 'moved')
  // The list is opened and closed: what is done has been seen.
  await menu()
  await (await list()).keyboard.press('Escape').catch(() => {})
  await until(async () => (await views()).length === 0, 'closed')
  await forget(run, 'local')
  await letGo(run)
  await run.page.waitForTimeout(500)
  assert.equal(await state(), 'idle')
  assert.equal(readFileSync(mine, 'utf8'), 'x'.repeat(200_000))
})
