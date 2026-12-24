// How a checked package takes the place of the running app, per system
// (docs/updates.md). Nothing here decides whether to; every file is compared with
// its hash again right before it is used.
import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { copyFile, open, rm } from 'node:fs/promises'
import { setPriority } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { isWhole, type Kept } from './state.ts'

export interface Installer {
  // Of a package file in the updates folder.
  extension: string
  // Gets the version ready for install(), which must then be quick.
  prepare(next: Kept): Promise<void>
  // The package of the running version, if it is at hand. fromItself: it is a copy
  // of what runs, and not one that the list has to vouch for.
  current(folder: string): Promise<string | null>
  fromItself?: boolean
  // At the end of the app. restart is asked once the file has been checked, right
  // before the installation. false: nothing was changed, and the version is not to
  // blame.
  install(next: Kept, restart: () => boolean): Promise<boolean>
  // Puts the version before back and starts it once this process has ended.
  back(previous: Kept): Promise<boolean>
  // Drops what prepare() left beside the app.
  forget(): void
  // Installs once prepared, whether install() is called or not.
  byItself?: boolean
}

// It did not work, and says nothing against the version.
export class NotNow extends Error {}

// Whether files can be made there. Access rights alone do not tell on Windows.
export function writable(folder: string): boolean {
  const file = join(folder, `.petalbook-${process.pid}.tmp`)
  try {
    writeFileSync(file, '', { flag: 'wx' })
    unlinkSync(file)
    return true
  } catch {
    return false
  }
}

// The file of the AppImage this program runs from. Its variables are inherited
// by every program an AppImage starts, so they are compared with the program.
export function appImageFile(env: Record<string, string | undefined>, program: string): string | null {
  const { APPIMAGE: file, APPDIR: mount } = env
  if (!file || !mount || !program.startsWith(mount.endsWith(sep) ? mount : mount + sep)) return null
  try {
    const real = realpathSync(file)
    return statSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

// What an AppImage sets for its own program, and its paths inside the mount.
function outside(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const { APPIMAGE: _file, APPDIR: mount, ARGV0: _name, OWD: _where, ...rest } = env
  if (!mount) return rest
  for (const [name, value] of Object.entries(rest)) {
    if (!value?.includes(mount)) continue
    const kept = value.split(':').filter((part) => !part.startsWith(mount)).join(':')
    if (kept) rest[name] = kept
    else delete rest[name]
  }
  return rest
}

// Starts an AppImage when a process has ended. Electron's relaunch does not do it:
// its helper is this program, in a mount that goes away.
export function startAfter(file: string, args: string[], env: Record<string, string | undefined>, pid: number): void {
  // What this process holds open is passed on, and would keep the old mount and
  // the app's sockets for as long as the new one runs. An AppImage needs bash in
  // any case.
  const script = `for f in /proc/self/fd/*; do n=\${f##*/}; if [ "$n" -gt 2 ]; then eval "exec $n>&-"; fi; done
    while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; shift; exec "$@"`
  spawn('bash', ['-c', script, 'bash', String(pid), file, ...args], { env: outside(env), stdio: 'ignore', detached: true, cwd: '/' })
    .on('error', () => {})
    .unref()
}

async function copyWhole(from: string, to: string): Promise<void> {
  await rm(to, { force: true })
  await copyFile(from, to)
  const handle = await open(to, 'r+')
  await handle.sync()
  await handle.close()
}

const replaced = "the app's file was replaced since it started"

export class AppImage implements Installer {
  readonly extension = 'AppImage'
  readonly fromItself = true
  private readonly file: string
  private readonly beside: string
  private readonly relaunch: (file: string) => void
  private readonly trialStart: (file: string) => Promise<void>
  // The file this program was started from.
  private readonly started: string | null

  // folder: of the updates, by which the file beside the app is told from the one
  // of another copy of the app with its own data.
  constructor(file: string, relaunch: (file: string) => void, trialStart: (file: string) => Promise<void>, folder: string) {
    this.file = file
    this.beside = join(dirname(file), `.${basename(file)}.${createHash('sha256').update(folder).digest('hex').slice(0, 8)}.new`)
    this.relaunch = relaunch
    this.trialStart = trialStart
    this.started = this.stamp()
  }

  private stamp(): string | null {
    try {
      const { ino, size, mtimeMs } = statSync(this.file)
      return `${ino} ${size} ${mtimeMs}`
    } catch {
      return null
    }
  }

  // false: somebody has put another file there since the app started.
  private untouched(): boolean {
    return this.started !== null && this.stamp() === this.started
  }

  async prepare(next: Kept): Promise<void> {
    if (!this.untouched()) throw new NotNow(replaced)
    try {
      await copyWhole(next.file, this.beside)
      chmodSync(this.beside, statSync(this.file).mode | 0o700)
      if (!(await isWhole({ ...next, file: this.beside }))) throw new NotNow('the copy is not whole')
      await this.trialStart(this.beside)
    } catch (error) {
      this.forget()
      throw error
    }
  }

  async current(folder: string): Promise<string> {
    const kept = join(folder, 'running.AppImage')
    await copyWhole(this.file, kept)
    // Of the running version only.
    if (!this.untouched()) throw new NotNow(replaced)
    return kept
  }

  async install(next: Kept, restart: () => boolean): Promise<boolean> {
    if (!(await isWhole({ ...next, file: this.beside })) || !this.untouched()) return false
    renameSync(this.beside, this.file)
    if (restart()) this.relaunch(this.file)
    return true
  }

  async back(previous: Kept): Promise<boolean> {
    await copyWhole(previous.file, this.beside)
    chmodSync(this.beside, statSync(this.file).mode | 0o700)
    if (!(await isWhole({ ...previous, file: this.beside }))) return false
    renameSync(this.beside, this.file)
    this.relaunch(this.file)
    return true
  }

  forget(): void {
    rmSync(this.beside, { force: true })
  }
}

// Starts the new file once with a data folder of its own and no window, as the
// smoke test of a build does. One that cannot run here never takes the place.
export function trialStart(folder: string, env: Record<string, string | undefined>, limit = 180_000) {
  return async (file: string): Promise<void> => {
    const data = join(folder, 'trial')
    rmSync(data, { recursive: true, force: true })
    mkdirSync(data, { recursive: true })
    const child = spawn(file, ['--ozone-platform=headless', '--disable-gpu', '--smoke-test', `--data-root=${data}`], { env: outside(env), stdio: 'ignore', detached: true })
    try {
      if (child.pid) setPriority(child.pid, 10)
    } catch {
      // It has ended already.
    }
    try {
      const ended = await ending(child, limit)
      if (ended === 'late') throw new NotNow('the trial start took too long')
      // Not by itself: the system was out of memory, or is ending.
      if (ended === 'SIGKILL' || ended === 'SIGTERM') throw new NotNow('the trial start was ended')
      const said = saidIn(join(data, 'smoke.json'))
      if (said?.late === true) throw new NotNow('the new version ran out of time')
      if (ended !== 0 || said?.ok !== true) throw new Error('the new version does not start here')
    } finally {
      rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }
}

// null: nothing that can be read.
function saidIn(file: string): { ok?: unknown; late?: unknown } | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function ending(child: ChildProcess, limit: number): Promise<number | NodeJS.Signals | null | 'late'> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      // It and all it started.
      if (child.pid) process.kill(-child.pid, 'SIGKILL')
      resolve('late')
    }, limit)
    child.once('error', (error) => (clearTimeout(timer), reject(error)))
    child.once('exit', (code, signal) => (clearTimeout(timer), resolve(signal ?? code)))
  })
}

// Runs a program that outlives this one; false when it did not start.
function hand(program: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { detached: true, stdio: 'ignore' })
    child.once('error', () => resolve(false))
    child.once('spawn', () => {
      child.unref()
      resolve(true)
    })
  })
}

export class Nsis implements Installer {
  readonly extension = 'exe'
  // Where the installer keeps a copy of itself.
  private readonly copy: string
  private readonly run: typeof hand

  constructor(localAppData: string, run = hand) {
    this.copy = join(localAppData, 'petalbook-desktop-updater', 'installer.exe')
    this.run = run
  }

  async prepare(): Promise<void> {}

  async current(folder: string): Promise<string | null> {
    const kept = join(folder, 'running.exe')
    return copyWhole(this.copy, kept).then(() => kept, () => null)
  }

  async install(next: Kept, restart: () => boolean): Promise<boolean> {
    if (!(await isWhole(next))) return false
    if (!(await this.run(next.file, ['/S', '--updated', ...(restart() ? ['--force-run'] : [])]))) throw new Error('the installer did not start')
    return true
  }

  back(previous: Kept): Promise<boolean> {
    return this.install(previous, () => true)
  }

  forget(): void {}
}
