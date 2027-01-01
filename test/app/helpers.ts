// Runs the unpackaged app with the real pinned engine (npm run fetch first).
// Every run has its own data root and home, never the account's.
import assert from 'node:assert/strict'
import { spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'node:test'
import { fileURLToPath } from 'node:url'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'

export const appRoot = fileURLToPath(new URL('../..', import.meta.url))
const engineLog = join(appRoot, 'test', 'app', 'engineLog.cjs')
const electronPath = createRequire(import.meta.url)('electron') as string

// What the engines of a file's runs write goes to a file as well, and is shown with each test that fails.
const logs = new Set<string>()
afterEach((t) => {
  if (!('passed' in t) || t.passed) return
  for (const file of logs) if (existsSync(file)) console.log(`THE ENGINE SAID, up to the end of "${t.name}":\n${readFileSync(file, 'utf8').slice(-20_000)}`)
})

export interface Trial {
  dir: string
  data: string
  // first: a file that runs in the main process before the app's own code.
  launch(env?: Record<string, string>, switches?: string[], first?: string): Promise<Run>
  clean(): void
}

export interface Run {
  electron: ElectronApplication
  page: Page
  exited: Promise<void>
  // The app's own process: on Windows electron.process() is a command shell around it.
  pid: number
}

export function args(data: string): string[] {
  // On Linux never on a real display, so that a run opens no window there.
  const headless = process.platform === 'linux'
  // Without a display Chromium's attempt to use the GPU fails, and on a busy
  // computer it then sometimes draws nothing at all: no attempt is made.
  // And nothing is written to the keyring of whoever runs the tests.
  // Closing the last window ends the app on macOS too, as the tests expect.
  return [...(headless ? ['--ozone-platform=headless', '--ozone-override-screen-size=1440,900', '--disable-gpu', '--password-store=basic'] : []), `--data-root=${data}`, '--without-window=quit']
}

// at: the folder of the app, for one built otherwise.
export function trial(at = appRoot): Trial {
  // `npm run build` makes the app for the real server, which a test must never ask.
  const { origin } = JSON.parse(readFileSync(join(appRoot, 'build', 'server.json'), 'utf8')) as { origin: string }
  if (readFileSync(join(at, 'dist', 'main.cjs'), 'utf8').includes(origin)) throw new Error('dist/ holds the app for the real server: build it with node scripts/build.ts --without-server')
  const dir = mkdtempSync(join(tmpdir(), 'pb-app-'))
  const data = join(dir, 'data')
  const home = join(dir, 'home')
  mkdirSync(home)
  const log = join(dir, 'engine.log')
  logs.add(log)
  const children: { child: ChildProcess; pid?: number }[] = []
  // null: the process of the first page crashed, by Playwright's doing. It turns on
  // Emulation.setFocusEmulationEnabled in every page, and Chromium reads a frame that
  // is gone when it takes that back while the first page replaces the empty one (about
  // one start in 300 on GitHub's Intel Macs; blink::FrameSelection::FocusedOrActiveStateChanged
  // under InspectorEmulationAgent::disable). Without Playwright nothing turns it on.
  async function start(env: Record<string, string>, switches: string[], first?: string): Promise<Run | null> {
    const electron = await _electron.launch({
      executablePath: electronPath,
      // Playwright turns Chromium's sandbox off unless told otherwise.
      chromiumSandbox: true,
      cwd: at,
      args: ['-r', engineLog, ...(first ? ['-r', first] : []), '.', ...args(data), ...switches],
      env: {
        ...(process.env as Record<string, string>),
        ...(process.platform === 'linux'
          ? { HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'share'), XDG_CACHE_HOME: join(home, 'cache') }
          : {}),
        PB_TEST_ENGINE_LOG: log,
        ...env,
      },
    })
    const child = electron.process()
    const started: { child: ChildProcess; pid?: number } = { child }
    children.push(started)
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    let said = ''
    let over = false
    let crashed = () => {}
    const crash = new Promise<null>((resolve) => (crashed = () => resolve(null)))
    child.stderr?.on('data', (chunk) => {
      said += String(chunk)
      if (process.platform === 'darwin' && said.includes('the process of a page is gone: crashed (11)')) crashed()
      said = said.slice(-2_000)
    })
    const pid = await electron.evaluate(() => process.pid)
    started.pid = pid
    const placed = placePage(electron, () => over).catch(async (error: Error) => {
      if (over) throw error
      // An app that ends or stops answering meanwhile must not hide what went wrong.
      let timer: NodeJS.Timeout | undefined
      const stands = await Promise.race([
        situation({ electron, pid }).catch((why: Error) => `not known: ${why.message}`),
        new Promise<string>((resolve) => (timer = setTimeout(() => resolve('not known: no answer'), 90_000))),
      ])
      clearTimeout(timer)
      throw new Error(`${error.message}\n${stands}\nthe app said: ${said}`, { cause: error })
    })
    placed.catch(() => {})
    const page = await Promise.race([placed, crash])
    if (page) return { electron, page, exited, pid }
    over = true
    // To be counted: far more often than named above would be another fault.
    console.log(`STARTED AGAIN: the first page crashed (11), presumably by Playwright's doing. The app said: ${said}`)
    const engine = existsSync(join(data, 'app.json')) ? port(data) : 0
    child.kill('SIGKILL')
    await exited
    if (engine) await until(async () => !(await listening(engine)), 'the engine of the first start gone')
    return null
  }
  return {
    dir,
    data,
    async launch(env = {}, switches = [], first) {
      const fresh = !existsSync(data)
      const run = await start(env, switches, first)
      if (run) return run
      if (fresh) rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      const again = await start(env, switches, first)
      assert.ok(again, 'the process of the first page crashed at two starts, one after the other')
      return again
    },
    clean() {
      for (const { child, pid } of children) {
        if (child.exitCode !== null || child.signalCode !== null) continue
        // On Windows a killed process leaves its children, which hold the folder.
        if (process.platform === 'win32') for (const id of [child.pid, pid ?? child.pid]) spawnSync('taskkill', ['/T', '/F', '/PID', String(id)], { stdio: 'ignore' })
        else child.kill('SIGKILL')
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      } catch (error) {
        throw new Error(`${(error as Error).message}\n${processes()}`)
      }
    },
  }
}

// What still runs, for a folder that cannot be removed.
function processes(): string {
  if (process.platform !== 'win32') return ''
  const ask = "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'electron|petalbook|git' } | Select-Object ProcessId, ParentProcessId, CommandLine | Format-List | Out-String -Width 300"
  return spawnSync('powershell', ['-NoProfile', '-Command', ask], { encoding: 'utf8', timeout: 30_000 }).stdout
}

// The part of the screen that windows may take. macOS moves a window that does not
// fit in it, and some computers that run the tests have a small screen.
let area: Electron.Rectangle | undefined
export function workArea(): Electron.Rectangle {
  if (area) return area
  const dir = mkdtempSync(join(tmpdir(), 'pb-screen-'))
  try {
    writeFileSync(join(dir, 'package.json'), '{"name":"screen","main":"main.cjs"}')
    writeFileSync(
      join(dir, 'main.cjs'),
      `const { app, screen } = require('electron')
      app.whenReady().then(() => {
        require('node:fs').writeFileSync(require('node:path').join(__dirname, 'area.json'), JSON.stringify(screen.getPrimaryDisplay().workArea))
        app.exit(0)
      })`,
    )
    // As Playwright starts the app: without what is meant for the tests' own Node.
    const { NODE_OPTIONS: _, ...env } = process.env
    const ask = () => spawnSync(electronPath, [dir, ...args(dir), `--user-data-dir=${join(dir, 'data')}`], { env, encoding: 'utf8', timeout: 60_000 })
    // On Windows this small program, which is not the app, has once ended in an access violation as it started: asked once more.
    let { status, stderr } = ask()
    if (status === 0xc0000005) ({ status, stderr } = ask())
    assert.equal(status, 0, `the size of the screen: ${stderr}`)
    return (area = JSON.parse(readFileSync(join(dir, 'area.json'), 'utf8')) as Electron.Rectangle)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}

// A place for a window as near to the one wanted (counted from the area's corner) as
// this screen has room for. Some of the area stays free, so that it is neither the
// place of a new window nor one the system has corrected.
export function fitting(wanted: Electron.Rectangle): Electron.Rectangle {
  const room = workArea()
  const width = Math.min(wanted.width, room.width - 100)
  const height = Math.min(wanted.height, room.height - 100)
  return { x: room.x + Math.min(wanted.x, room.width - width), y: room.y + Math.min(wanted.y, room.height - height), width, height }
}

// Where the app's main process stands, for one that no longer answers.
export async function standing(run: Pick<Run, 'electron' | 'pid'>): Promise<string> {
  const answers = await Promise.race([
    run.electron.evaluate(() => true).catch(() => false),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 5_000)),
  ])
  if (answers) return 'the main process answers'
  if (process.platform !== 'darwin') return 'the main process does not answer'
  const sample = spawnSync('/usr/bin/sample', [String(run.pid), '2'], { encoding: 'utf8', timeout: 60_000 })
  return `the main process does not answer\n${sample.stdout.split('\n').slice(0, 120).join('\n')}`
}

// The app as it stands, for a step that takes too long: whether it answers, and its
// windows. The last are those Playwright knows, which are told without asking the app.
export async function situation(run: Pick<Run, 'electron' | 'pid'>): Promise<string> {
  const known = `Playwright's pages: ${JSON.stringify(run.electron.windows().map((w) => w.url()))}`
  const state = await standing(run)
  if (state !== 'the main process answers') return `${state}\n${known}`
  const windows = await run.electron.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((w) => {
      if (w.isDestroyed() || !w.webContents) return { id: w.id, gone: true }
      const layers = w.contentView.children.flatMap((v) => (v as Electron.WebContentsView).webContents?.getURL() ?? [])
      return { id: w.id, url: w.webContents.getURL(), layers, visible: w.isVisible(), loading: w.webContents.isLoading(), crashed: w.webContents.isCrashed() }
    }),
  )
  // What the start screen says, when there is one: still waiting, or that it cannot start.
  const words = await Promise.race([
    startScreen(run.electron)?.locator('body').innerText({ timeout: 5_000 }).catch(() => 'no answer'),
    new Promise<string>((resolve) => setTimeout(() => resolve('no answer'), 6_000)),
  ])
  return `${state}\nwindows: ${JSON.stringify(windows)}\nstart screen: ${JSON.stringify(words ?? null)}\n${known}`
}

// A step with a limit. An answer that never comes would otherwise use up the time of
// the whole run, and nothing would say which one it was.
export async function within<T>(step: string, work: Promise<T>, late: () => Promise<string>, limit = 45_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const over = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), limit)))
  // One that fails after the limit is nobody's any more.
  work.catch(() => {})
  try {
    const first = await Promise.race([work.then((value) => ({ value })), over])
    if (first !== 'late') return first.value
  } finally {
    clearTimeout(timer)
  }
  assert.fail(`after ${limit / 1_000} s still waiting for: ${step}\n${await late()}`)
}

// The start screen over a window, when there is one. Not firstWindow(), which may
// be the window beneath it, with no page yet.
export const startScreen = (electron: ElectronApplication): Page | undefined => electron.windows().find((w) => w.url().endsWith('start.html') && !w.isClosed())

export async function startPage(electron: ElectronApplication): Promise<Page> {
  await until(() => startScreen(electron) !== undefined, 'the start screen', 60_000)
  return startScreen(electron)!
}

// Whether every start is over: each window is in sight, with no start screen on it.
// That none is there is not enough: on a busy computer it may be still to come.
export const isStarted = (electron: ElectronApplication): Promise<boolean> =>
  electron
    .evaluate(({ BrowserWindow }) => {
      const all = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
      const covered = (w: Electron.BrowserWindow) => w.contentView.children.some((v) => (v as Electron.WebContentsView).webContents?.getURL().endsWith('start.html'))
      return all.length > 0 && all.every((w) => (w.isVisible() || w.isMinimized()) && !covered(w))
    })
    .then((is) => is && startScreen(electron) === undefined)

// The window on the place, once its start screen has gone.
export async function placePage(electron: ElectronApplication, over = () => false): Promise<Page> {
  const find = () => electron.windows().find((w) => /^http:.*\/s\//.test(w.url()))
  await until(async () => over() || (find() !== undefined && (await isStarted(electron))), 'the page of the place', 60_000)
  if (over()) throw new Error('the app was ended')
  const page = find()!
  await page.waitForSelector('h1:visible, .ProseMirror:visible')
  return page
}

// The errors nobody catches in the main process, from now on. Electron would
// show each in a box, which on macOS holds up the app until a person answers.
export async function uncaught(run: Run): Promise<string[]> {
  const said: string[] = []
  run.electron.process().stderr?.on('data', (chunk) => {
    if (String(chunk).includes('uncaught:')) said.push(String(chunk))
  })
  await run.electron.evaluate(() => void process.on('uncaughtException', (error) => process.stderr.write(`uncaught: ${error.stack}\n`)))
  return said
}

export async function quit(run: Run): Promise<void> {
  void run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<true>((resolve) => (timer = setTimeout(() => resolve(true), 60_000)))
  const isLate = await Promise.race([run.exited, late])
  clearTimeout(timer)
  if (isLate) assert.fail(`the app has not quit: ${await standing(run)}`)
}

export const port = (data: string): number => JSON.parse(readFileSync(join(data, 'app.json'), 'utf8')).port

export function listening(at: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port: at })
    socket.once('connect', () => (socket.destroy(), resolve(true)))
    socket.once('error', () => resolve(false))
  })
}

export async function until(what: () => Promise<boolean> | boolean, message: string, limit = 20_000): Promise<number> {
  const start = Date.now()
  let timer: NodeJS.Timeout | undefined
  // Also a question that is never answered ends the wait.
  const over = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), limit)))
  try {
    while (Date.now() - start < limit) {
      const is = await Promise.race([what(), over])
      if (is === 'late') assert.fail(`never happened: ${message} (nobody answered)`)
      if (is) return Date.now() - start
      await new Promise((r) => setTimeout(r, 50))
    }
  } finally {
    clearTimeout(timer)
  }
  assert.fail(`never happened: ${message}`)
}

export async function skipWelcome(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Skip' }).click()
}

// Makes a page through the engine's API, as the web app does, and opens it.
export async function newPage(page: Page, title: string): Promise<string> {
  const address = await page.evaluate(async (title) => {
    const space = location.pathname.split('/')[2]
    const res = await fetch(`/api/spaces/${space}/pages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ meta: { title }, body: 'Start.\n' }),
    })
    const made = (await res.json()) as { meta: { id: string } }
    return `${location.origin}/s/${space}/p/${made.meta.id}`
  }, title)
  await page.goto(address)
  await page.locator('.ProseMirror').waitFor()
  return address
}

export async function type(page: Page, text: string): Promise<void> {
  await page.locator('.ProseMirror').click()
  await page.keyboard.press('ControlOrMeta+End')
  if (process.platform === 'darwin') await page.keyboard.press('Meta+ArrowDown')
  await page.keyboard.type(text)
}

export const editorText = (page: Page) => page.locator('.ProseMirror').innerText()

export async function enginePids(electron: ElectronApplication): Promise<number[]> {
  return electron.evaluate(() =>
    (process as unknown as { _getActiveHandles(): { spawnfile?: string; pid?: number }[] })
      ._getActiveHandles()
      .filter((h) => h.spawnfile?.includes('petalbook-engine'))
      .map((h) => h.pid as number),
  )
}

// Whether the engine has the text of the page shown, as a draft or as the page. Asked of
// the engine, as each version of the interface says it with words of its own.
export const isStored = (page: Page, text: string): Promise<boolean> =>
  page
    .evaluate(async () => {
      const [, , space, , id] = location.pathname.split('/')
      return (await fetch(`/api/spaces/${space}/pages/${id}`)).text()
    })
    .then((answer) => answer.includes(text))
    .catch(() => false)
