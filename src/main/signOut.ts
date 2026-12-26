// Signing out of the server's place (Core's native-sign-in.md §12.6), with or
// without a network: this device forgets the person at once, and the server is
// told as soon as it can be, also in a later run.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Clock } from './engine.ts'

// A session the server has not ended yet. Its value is for that one request.
export interface Ended {
  origin: string
  cookie: string
  value: string
  // When it was noted, in ms.
  at: number
}

// As it is on the disk where the system has a key store.
type Locked = Omit<Ended, 'value'> & { locked: string }

interface Kept {
  v: 1
  ended: Ended[]
  // A sign-out that has begun and is not over: what becomes of the person's data.
  leaving?: { keep: boolean }
}

export const endTimes = { first: 5_000, longest: 600_000, forgotten: 90 * 24 * 3_600_000 }

export const sessionCookie = (origin: string): string => (origin.startsWith('https:') ? '__Host-petalbook_session' : 'petalbook_session')

const plain = (s: unknown): s is string => typeof s === 'string' && /^[\w-]+$/.test(s)
const isNote = (v: unknown): v is Ended | Locked => {
  if (typeof v !== 'object' || v === null) return false
  const { origin, cookie, value, locked, at } = v as Record<string, unknown>
  return typeof origin === 'string' && URL.parse(origin)?.origin === origin && typeof at === 'number' && plain(cookie) && (typeof locked === 'string' || plain(value))
}

// The system's key store.
export interface Keys {
  // null: there is none.
  lock(value: string): string | null
  // Throws when it cannot be opened.
  unlock(locked: string): string
}

export interface EndingsHost {
  // Beside the cookies, and readable by the same person alone. Without a key
  // store the value stands there as it stood among the cookies until then.
  file: string
  keys: Keys
  // Tells the server, and returns its status; rejects without an answer.
  tell(one: Ended): Promise<number>
  clock?: Clock
  now?(): number
  log(what: string, error: unknown): void
}

export class Endings {
  private kept: Kept = { v: 1, ended: [] }
  // Of an earlier run, which the key store does not open now; it may at a later
  // start.
  private readonly locked: Locked[] = []
  private readonly host: EndingsHost
  private readonly clock: Clock
  private readonly now: () => number
  // Noted by the sign-out under way, which may still fail.
  private fresh: Ended | null = null
  private telling = false
  private started = false
  // The last try had no answer at all.
  private away = false
  private wait = endTimes.first
  private timer: unknown

  constructor(host: EndingsHost) {
    this.host = host
    this.clock = host.clock ?? { setTimeout: (run, ms) => setTimeout(run, ms).unref(), clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout) }
    this.now = host.now ?? Date.now
    this.load()
  }

  // The app was ended in the middle of a sign-out.
  get leaving(): Kept['leaving'] {
    return this.kept.leaving
  }

  has(value: string): boolean {
    return this.kept.ended.some((one) => one.value === value)
  }

  any(): boolean {
    return this.kept.ended.length > 0
  }

  // A sign-out begins: on the disk before anything is removed.
  begin(session: { cookie: string; value: string; origin: string } | null, keep: boolean): void {
    this.fresh = session && !this.has(session.value) ? { ...session, at: this.now() } : null
    if (this.fresh) this.kept.ended.push(this.fresh)
    this.kept.leaving = { keep }
    this.save()
  }

  // It failed, and the person is still signed in.
  takeBack(): void {
    this.kept.ended = this.kept.ended.filter((one) => one !== this.fresh)
    this.over()
  }

  // Nobody is signed in any more.
  done(): void {
    this.over()
    this.wait = endTimes.first
    void this.tell()
  }

  // From now on the server is told.
  start(): void {
    this.started = true
    void this.tell()
  }

  // The server has answered something: it can be reached.
  reached(): void {
    if (!this.away) return
    this.wait = endTimes.first
    void this.tell()
  }

  private over(): void {
    this.fresh = null
    delete this.kept.leaving
    this.save()
  }

  private async tell(): Promise<void> {
    const due = () => this.kept.ended.filter((one) => one !== this.fresh)
    if (!this.started || this.telling || due().length === 0) return
    this.telling = true
    this.clock.clearTimeout(this.timer)
    this.away = false
    for (const one of due()) {
      const status = await this.host.tell(one).catch(() => null)
      if (status === null) {
        this.away = true
        break
      }
      if (status < 200 || status > 299) continue
      this.kept.ended = this.kept.ended.filter((other) => other !== one)
      this.save()
    }
    this.telling = false
    if (due().length === 0) return
    this.timer = this.clock.setTimeout(() => void this.tell(), this.wait)
    this.wait = Math.min(this.wait * 2, endTimes.longest)
  }

  private load(): void {
    let value: Partial<Kept> | null = null
    try {
      value = JSON.parse(readFileSync(this.host.file, 'utf8')) as Partial<Kept> | null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.host.log('could not read what is still to be signed out', (error as NodeJS.ErrnoException).code)
      return
    }
    if (value?.v !== 1) return
    const all = Array.isArray(value.ended) ? (value.ended as unknown[]).filter(isNote) : []
    const recent = all.filter((one) => this.now() - one.at < endTimes.forgotten)
    for (const note of recent) this.take(note)
    if (typeof value.leaving?.keep === 'boolean') this.kept.leaving = { keep: value.leaving.keep }
    if (recent.length < all.length) this.save()
  }

  private take(note: Ended | Locked): void {
    const { origin, cookie, at } = note
    if (!('locked' in note)) return void this.kept.ended.push({ origin, cookie, value: note.value, at })
    try {
      const value = this.host.keys.unlock(note.locked)
      if (plain(value)) this.kept.ended.push({ origin, cookie, value, at })
    } catch {
      this.locked.push(note)
      this.host.log('could not open a note of a sign-out', 'the key store refused')
    }
  }

  private lock(value: string): string | null {
    try {
      return this.host.keys.lock(value)
    } catch {
      this.host.log('could not lock a note of a sign-out', 'the key store refused')
      return null
    }
  }

  private written(): unknown {
    const { v, ended, leaving } = this.kept
    const notes = ended.map(({ value, ...rest }) => {
      const locked = this.lock(value)
      return locked === null ? { ...rest, value } : { ...rest, locked }
    })
    return { v, ended: [...this.locked, ...notes], leaving }
  }

  // Without it the server is still told in this run.
  private save(): void {
    const { file } = this.host
    try {
      if (this.kept.ended.length + this.locked.length === 0 && !this.kept.leaving) return rmSync(file, { force: true })
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      rmSync(`${file}.tmp`, { force: true })
      const to = openSync(`${file}.tmp`, 'wx', 0o600)
      try {
        writeSync(to, JSON.stringify(this.written()))
        fsyncSync(to)
      } finally {
        closeSync(to)
      }
      renameSync(`${file}.tmp`, file)
    } catch (error) {
      this.host.log('could not write what is still to be signed out', error)
    }
  }
}

// What of Electron's session a sign-out needs.
export type Storage = Pick<Electron.Session, 'clearStorageData' | 'clearCache' | 'flushStorageData'> & {
  cookies: Pick<Electron.Cookies, 'get' | 'remove' | 'flushStore'>
}

export interface LeavingHost {
  storage: Storage
  origin: string
  endings: Endings
  // No answer to a request made until now sets a cookie any more.
  seal(): void
  // The rest the shell itself has of the person: downloads, addresses of pages.
  forget(): void
  log(what: string, error: unknown): void
}

const addressOf = (c: Electron.Cookie) => `${c.secure ? 'https' : 'http'}://${(c.domain ?? '').replace(/^\./, '')}${c.path ?? '/'}`

// The session goes last: while another cookie cannot be removed, the person is
// still signed in.
async function removeCookies({ storage: { cookies }, origin }: LeavingHost): Promise<void> {
  const name = sessionCookie(origin)
  const all = await cookies.get({})
  for (const cookie of [...all.filter((c) => c.name !== name), ...all.filter((c) => c.name === name)]) await cookies.remove(addressOf(cookie), cookie.name)
}

// The cookies are gone: clears or keeps the rest, as the person chose.
async function finish(host: LeavingHost, keep: boolean): Promise<void> {
  const { storage, endings, log } = host
  if (keep) storage.flushStorageData()
  else {
    const clear = () => storage.clearStorageData()
    await clear().catch(clear).catch((error: unknown) => log('could not clear what the pages stored', error))
  }
  await storage.clearCache().catch((error: unknown) => log('could not clear the cache', error))
  try {
    host.forget()
  } catch (error) {
    log('could not forget the downloads or the pages', error)
  }
  endings.done()
}

// Rejects when the person is still signed in, and has then removed nothing of
// theirs.
export async function signOut(host: LeavingHost, keep: boolean): Promise<void> {
  const { storage, origin, endings } = host
  const { cookies } = storage
  const session = (await cookies.get({ name: sessionCookie(origin) }))[0]
  endings.begin(session ? { origin, cookie: session.name, value: session.value } : null, keep)
  try {
    host.seal()
    await removeCookies(host)
    // Also the requests that began meanwhile, and what the last answers before the
    // seal brought.
    host.seal()
    await removeCookies(host)
    if ((await cookies.get({ name: sessionCookie(origin) })).length > 0) throw new Error('the session is still there')
  } catch (error) {
    endings.takeBack()
    throw error
  }
  // Should the disk still have it, the next start removes it (resume).
  await cookies.flushStore().catch((error: unknown) => host.log('could not write the cookies', error))
  await finish(host, keep)
}

// At a start, before anything of the place is shown: ends a sign-out in which
// the app was ended, and removes a noted session that is still among the cookies.
export async function resume(host: LeavingHost): Promise<void> {
  const { storage, origin, endings } = host
  const { leaving } = endings
  try {
    if (leaving) {
      await removeCookies(host)
      await storage.cookies.flushStore()
      return await finish(host, leaving.keep)
    }
    if (!endings.any()) return
    for (const cookie of await storage.cookies.get({ name: sessionCookie(origin) })) if (endings.has(cookie.value)) await storage.cookies.remove(addressOf(cookie), cookie.name)
  } catch (error) {
    host.log('could not finish signing out', error)
  }
}
