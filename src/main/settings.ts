// The shell's own settings (app.json, beside the engine's files), where the
// data lives (apps.md §6.3), the engine's port and the window's place.
import { randomInt } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

// account: it showed the server's place.
// path: of its page, to be opened there at the next start.
export type SavedWindow = Rect & { maximized: boolean; account?: true; path?: string }

export interface Settings {
  v: 1
  // The engine's port. It is part of the page's origin, so it stays.
  port: number
  // Ports given up, so that the page storage under them can be found.
  previousPorts?: number[]
  // The one last used first.
  windows?: SavedWindow[]
  // The app's theme as its pages last told it, for what the shell shows first.
  theme?: 'light' | 'dark' | 'system'
  // The pages of this computer were opened.
  // false: its engine ran before anybody did, to prove a new version.
  local?: boolean
  // Where the app starts, in a build that has a server's place.
  lastPlace?: 'local' | 'account'
  // Whose pages the windows of the account were on (ofServer.ts).
  server?: string
}

// More than these are not brought back.
export const maxWindows = 10
// How far a new window stands from the one it came from.
const step = 30

export const portRange = { from: 20_000, to: 30_000 }

export function dataRoot(where: {
  platform: NodeJS.Platform
  appData: string
  home: string
  env: Record<string, string | undefined>
  override: string
  // A development build keeps its data apart.
  names?: { folder: string; linux: string }
}): string {
  if (where.override) {
    if (!isAbsolute(where.override)) throw new Error('--data-root must be an absolute path')
    return where.override
  }
  const names = where.names ?? { folder: 'PetalBook', linux: 'petalbook' }
  // Never the folder that a company's Windows copies to a server at each sign-out:
  // the pages are too large for that, and those of an account may not leave.
  const local = where.env['LOCALAPPDATA']
  if (where.platform === 'win32') return join(local && isAbsolute(local) ? local : join(where.home, 'AppData', 'Local'), names.folder)
  if (where.platform !== 'linux') return join(where.appData, names.folder)
  const xdg = where.env['XDG_DATA_HOME']
  return join(xdg && isAbsolute(xdg) ? xdg : join(where.home, '.local', 'share'), names.linux)
}

const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1024 && (v as number) <= 65535

function readWindow(v: unknown): SavedWindow | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const { x, y, width, height, maximized, account, path } = v as Record<string, unknown>
  if (![x, y, width, height].every(Number.isInteger)) return undefined
  return { x: x as number, y: y as number, width: width as number, height: height as number, maximized: maximized === true, ...(account === true ? { account } : {}), ...(typeof path === 'string' ? { path } : {}) }
}

// loadSettings returns null when there is no usable file; an unusable one is
// kept beside it as <file>.bad.
export function loadSettings(file: string): Settings | null {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  let value: Record<string, unknown> | null = null
  try {
    value = JSON.parse(text)
  } catch {
    // Handled below.
  }
  if (value?.['v'] !== 1 || !isPort(value['port'])) {
    renameSync(file, `${file}.bad`)
    return null
  }
  const settings: Settings = { v: 1, port: value['port'] }
  const previous = value['previousPorts']
  if (Array.isArray(previous)) settings.previousPorts = previous.filter(isPort).slice(-10)
  const windows = value['windows']
  if (Array.isArray(windows)) settings.windows = windows.map(readWindow).filter((w) => w !== undefined).slice(0, maxWindows)
  const theme = value['theme']
  if (theme === 'light' || theme === 'dark' || theme === 'system') settings.theme = theme
  if (typeof value['local'] === 'boolean') settings.local = value['local']
  const last = value['lastPlace']
  if (last === 'local' || last === 'account') settings.lastPlace = last
  if (typeof value['server'] === 'string') settings.server = value['server']
  return settings
}

export function saveSettings(file: string, settings: Settings): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.tmp`, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => resolve(true)))
  })
}

export async function choosePort(free: (port: number) => Promise<boolean> = portFree): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const port = randomInt(portRange.from, portRange.to)
    if (await free(port)) return port
  }
  throw new Error('no free port was found')
}

const usual = { width: 1200, height: 800 }
// Of the title bar, enough to take hold of the window.
const reach = { width: 100, height: 30 }

export function placeWindow(saved: SavedWindow | undefined, screens: Rect[]): Partial<Rect> & { width: number; height: number; maximized: boolean } {
  const visible =
    saved &&
    screens.find(
      (s) =>
        Math.min(saved.x + saved.width, s.x + s.width) - Math.max(saved.x, s.x) >= reach.width &&
        saved.y >= s.y &&
        saved.y <= s.y + s.height - reach.height,
    )
  if (saved && visible) return saved
  const primary = screens[0] ?? { x: 0, y: 0, ...usual }
  return {
    width: Math.min(saved?.width ?? usual.width, primary.width),
    height: Math.min(saved?.height ?? usual.height, primary.height),
    maximized: saved?.maximized ?? false,
  }
}

// A new window: of the size of the one it came from, a little lower and to the
// right, inside that screen's area. Where there is no room it starts again at
// the area's edge.
export function cascadeWindow(from: Rect, area: Rect): Rect {
  const width = Math.min(from.width, area.width)
  const height = Math.min(from.height, area.height)
  const along = (at: number, size: number, start: number, room: number) => (at + step >= start && at + step + size <= start + room ? at + step : start)
  return { x: along(from.x, width, area.x, area.width), y: along(from.y, height, area.y, area.height), width, height }
}
