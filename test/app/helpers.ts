// Runs the unpackaged app with the real pinned engine (npm run fetch first).
// Every run has its own data root and home, never the account's.
import assert from 'node:assert/strict'
import { spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'

export const appRoot = fileURLToPath(new URL('../..', import.meta.url))
const electronPath = createRequire(import.meta.url)('electron') as string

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

export function trial(): Trial {
  const dir = mkdtempSync(join(tmpdir(), 'pb-app-'))
  const data = join(dir, 'data')
  const home = join(dir, 'home')
  mkdirSync(home)
  const children: { child: ChildProcess; pid?: number }[] = []
  return {
    dir,
    data,
    async launch(env = {}, switches = [], first) {
      const electron = await _electron.launch({
        executablePath: electronPath,
        // Playwright turns Chromium's sandbox off unless told otherwise.
        chromiumSandbox: true,
        cwd: appRoot,
        args: [...(first ? ['-r', first] : []), '.', ...args(data), ...switches],
        env: {
          ...(process.env as Record<string, string>),
          ...(process.platform === 'linux'
            ? { HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'share'), XDG_CACHE_HOME: join(home, 'cache') }
            : {}),
          ...env,
        },
      })
      const child = electron.process()
      const started: { child: ChildProcess; pid?: number } = { child }
      children.push(started)
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      const pid = await electron.evaluate(() => process.pid)
      started.pid = pid
      const page = await placePage(electron)
      return { electron, page, exited, pid }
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

// Where the app's main process stands, for one that no longer answers.
export async function standing(run: Run): Promise<string> {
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
export async function situation(run: Run): Promise<string> {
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
  return `${state}\nwindows: ${JSON.stringify(windows)}\n${known}`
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
export async function placePage(electron: ElectronApplication): Promise<Page> {
  const find = () => electron.windows().find((w) => /^http:.*\/s\//.test(w.url()))
  await until(async () => find() !== undefined && (await isStarted(electron)), 'the page of the place', 60_000)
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
