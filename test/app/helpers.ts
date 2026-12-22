// Runs the unpackaged app with the real pinned engine (npm run fetch first).
// Every run has its own data root and home, never the account's.
import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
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
  launch(env?: Record<string, string>, switches?: string[]): Promise<Run>
  clean(): void
}

export interface Run {
  electron: ElectronApplication
  page: Page
  exited: Promise<void>
}

export function args(data: string): string[] {
  // On Linux never on a real display, so that a run opens no window there.
  const headless = process.platform === 'linux'
  return [...(headless ? ['--ozone-platform=headless', '--ozone-override-screen-size=1440,900'] : []), `--data-root=${data}`]
}

export function trial(): Trial {
  const dir = mkdtempSync(join(tmpdir(), 'pb-app-'))
  const data = join(dir, 'data')
  const home = join(dir, 'home')
  mkdirSync(home)
  const children: ChildProcess[] = []
  return {
    dir,
    data,
    async launch(env = {}, switches = []) {
      const electron = await _electron.launch({
        executablePath: electronPath,
        // Playwright turns Chromium's sandbox off unless told otherwise.
        chromiumSandbox: true,
        cwd: appRoot,
        args: ['.', ...args(data), ...switches],
        env: {
          ...(process.env as Record<string, string>),
          ...(process.platform === 'linux'
            ? { HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'share'), XDG_CACHE_HOME: join(home, 'cache') }
            : {}),
          ...env,
        },
      })
      const child = electron.process()
      children.push(child)
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      const page = await placePage(electron)
      return { electron, page, exited }
    },
    clean() {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    },
  }
}

// The window on the place; a slow start shows a view of the shell's own first.
export async function placePage(electron: ElectronApplication): Promise<Page> {
  const find = () => electron.windows().find((w) => /^http:.*\/s\//.test(w.url()))
  await until(() => find() !== undefined, 'the page of the place', 60_000)
  const page = find()!
  await page.waitForSelector('h1')
  return page
}

export async function quit(run: Run): Promise<void> {
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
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
  while (Date.now() - start < limit) {
    if (await what()) return Date.now() - start
    await new Promise((r) => setTimeout(r, 50))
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
