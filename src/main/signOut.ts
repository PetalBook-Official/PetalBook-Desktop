// Signing out of the server's place (Core's native-sign-in.md §12.6), with or
// without a network: this device forgets the person at once, and the server is
// told as soon as it can be, also in a later run.
import { createHash } from 'node:crypto'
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

// Which session something belongs to, without its value.
const digest = (value: string) => createHash('sha256').update(value).digest('base64url')

// As it is on the disk where the system has a key store.
type Locked = Omit<Ended, 'value'> & { locked: string; of: string }

interface Kept {
  v: 1
  ended: Ended[]
  leaving?: Leaving
}

// A sign-out that has begun and is not over: what becomes of the person's data,
// and the session it is for. Another person's is never touched for it.
interface Leaving {
  keep: boolean
  of: string | null
}

// page: how long a page has to say that nobody is signed in, and that again to
// get to the disk. direct: for the server, where nothing can be noted.
export const endTimes = { first: 5_000, longest: 600_000, forgotten: 90 * 24 * 3_600_000, page: 2_000, direct: 5_000, answer: 30_000 }

export const sessionCookie = (origin: string): string => (origin.startsWith('https:') ? '__Host-petalbook_session' : 'petalbook_session')

const plain = (s: unknown): s is string => typeof s === 'string' && /^[\w-]+$/.test(s)
const isNote = (v: unknown): v is Ended | Locked => {
  if (typeof v !== 'object' || v === null) return false
  const { origin, cookie, value, locked, of, at } = v as Record<string, unknown>
  return typeof origin === 'string' && URL.parse(origin)?.origin === origin && typeof at === 'number' && plain(cookie) && ((typeof locked === 'string' && plain(of)) || plain(value))
}
const sessionOf = (note: Ended | Locked): string => ('locked' in note ? note.of : digest(note.value))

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
  // Tells the server, and returns its status; rejects without an answer in that
  // time.
  tell(one: Ended, limit: number): Promise<number>
  clock?: Clock
  now?(): number
  log(what: string, error: unknown): void
}

export class Endings {
  private kept: Kept = { v: 1, ended: [] }
  // Of an earlier run, which the key store does not open now; it may at a later
  // start.
  private locked: Locked[] = []
  private readonly host: EndingsHost
  private readonly clock: Clock
  private readonly now: () => number
  // The session noted by the sign-out under way, which may still fail.
  private fresh: string | null = null
  // The file is not as it should be.
  private behind = false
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

  // Whether the sign-out that is not over is this session's.
  leaves(value: string): boolean {
    return this.kept.leaving?.of === digest(value)
  }

  has(value: string): boolean {
    const of = digest(value)
    return [...this.kept.ended, ...this.locked].some((one) => sessionOf(one) === of)
  }

  any(): boolean {
    return this.kept.ended.length + this.locked.length > 0
  }

  // A sign-out begins: on the disk before anything is removed. Returns whether it
  // is there.
  begin(session: { cookie: string; value: string; origin: string } | null, keep: boolean): boolean {
    const of = session && digest(session.value)
    this.fresh = session && !this.has(session.value) ? of : null
    if (session && this.fresh) this.kept.ended.push({ ...session, at: this.now() })
    this.kept.leaving = { keep, of }
    return this.save() || this.save()
  }

  // Tells the server of the sign-out under way before anything is removed.
  // Returns whether nothing of it is left to be told.
  async tellFirst(): Promise<boolean> {
    const one = this.kept.ended.find((e) => sessionOf(e) === this.fresh)
    if (!one) return true
    const status = await this.host.tell(one, endTimes.direct).catch(() => 0)
    if (status < 200 || status > 299) return false
    this.kept.ended = this.kept.ended.filter((other) => other !== one)
    this.fresh = null
    return true
  }

  // It failed, and the person is still signed in.
  takeBack(): void {
    const other = (one: Ended | Locked) => sessionOf(one) !== this.fresh
    this.kept.ended = this.kept.ended.filter(other)
    this.locked = this.locked.filter(other)
    this.over()
  }

  // Nobody is signed in any more, and nothing is left to do here.
  done(): void {
    this.over()
    this.told()
  }

  // Nobody is signed in any more, but until it is over the next start does the
  // rest once more. written: puts on the disk what the page said after the
  // answer; without it something could not be cleared.
  almostDone(written?: () => void): void {
    this.fresh = null
    const { leaving } = this.kept
    const later = (run: () => void) => this.clock.setTimeout(() => leaving && this.kept.leaving === leaving && run(), endTimes.page)
    if (written)
      later(() => {
        written()
        later(() => this.over())
      })
    this.told()
  }

  // Somebody signs in. What they write is not cleared for a sign-out before that.
  signedIn(value: string): void {
    if (this.kept.leaving && !this.leaves(value)) this.over()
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

  // Nothing more is done here for the sign-out that was noted. A file that cannot
  // be replaced goes, rather than say otherwise; what the server is still to be
  // told is written again later.
  over(): void {
    this.fresh = null
    delete this.kept.leaving
    if (this.save() || this.save()) return
    try {
      rmSync(this.host.file, { force: true })
    } catch (error) {
      this.host.log('could not remove the note of a sign-out', error)
    }
  }

  private told(): void {
    this.wait = endTimes.first
    void this.tell()
  }

  private async tell(): Promise<void> {
    const due = () => this.kept.ended.filter((one) => sessionOf(one) !== this.fresh)
    if (!this.started || this.telling || due().length === 0) return
    this.telling = true
    this.clock.clearTimeout(this.timer)
    this.away = false
    for (const one of due()) {
      const status = await this.host.tell(one, endTimes.answer).catch(() => null)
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
    this.timer = this.clock.setTimeout(() => {
      if (this.behind) this.save()
      void this.tell()
    }, this.wait)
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
    const { keep, of } = value.leaving ?? {}
    if (typeof keep === 'boolean' && (of === null || plain(of))) {
      this.kept.leaving = { keep, of }
      this.fresh = of
    }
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
      return locked === null ? { ...rest, value } : { ...rest, locked, of: digest(value) }
    })
    return { v, ended: [...this.locked, ...notes], leaving }
  }

  // Returns whether the file is as it should be.
  private save(): boolean {
    try {
      this.write()
      this.behind = false
    } catch (error) {
      this.behind = true
      this.host.log('could not write what is still to be signed out', error)
    }
    return !this.behind
  }

  private write(): void {
    const { file } = this.host
    if (!this.any() && !this.kept.leaving) return rmSync(file, { force: true })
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

// What the pages keep beside the texts that were not sent, which are in
// localStorage: the server's last answers (Core's lib/lastAnswers). They would be
// shown to whoever starts the app next without a network.
const answers: Electron.ClearStorageDataOptions = { storages: ['indexdb', 'cachestorage', 'serviceworkers'] }

// The cookies are gone: clears the rest, but for the texts if the person keeps
// them. page: one is there, and says after the answer that nobody is signed in.
async function finish(host: LeavingHost, keep: boolean, page: boolean): Promise<void> {
  const { storage, endings, log } = host
  const clear = () => storage.clearStorageData(keep ? answers : undefined)
  const cleared = await clear()
    .catch(clear)
    .then(
      () => true,
      (error: unknown) => (log('could not clear what the pages stored', error), false),
    )
  if (keep) storage.flushStorageData()
  await storage.clearCache().catch((error: unknown) => log('could not clear the cache', error))
  try {
    host.forget()
  } catch (error) {
    log('could not forget the downloads or the pages', error)
  }
  if (!cleared) endings.almostDone()
  else if (page) endings.almostDone(() => storage.flushStorageData())
  else endings.done()
}

// Rejects when the person is still signed in, and has then removed nothing of
// theirs.
export async function signOut(host: LeavingHost, keep: boolean): Promise<void> {
  const { storage, origin, endings } = host
  const { cookies } = storage
  const session = (await cookies.get({ name: sessionCookie(origin) }))[0]
  const noted = endings.begin(session ? { origin, cookie: session.name, value: session.value } : null, keep)
  try {
    // Or the session would go on at the server after the app has ended, and
    // nobody would know.
    if (!noted && !(await endings.tellFirst())) throw new Error('the sign-out can neither be noted nor told to the server')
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
  await finish(host, keep, true)
}

// At a start, before anything of the place is shown: ends a sign-out in which
// the app was ended, and removes a noted session that is still among the cookies.
export async function resume(host: LeavingHost): Promise<void> {
  const { storage, origin, endings, log } = host
  const { cookies } = storage
  const here = async () => (await cookies.get({ name: sessionCookie(origin) }))[0]
  try {
    const session = await here()
    // Somebody has signed in since: all of it is theirs.
    if (endings.leaving && session && !endings.leaves(session.value)) endings.over()
    if (endings.leaving) {
      const remove = () => removeCookies(host)
      await remove()
        .catch(remove)
        .catch(async (error: unknown) => {
          if (await here()) throw error
          log('could not remove every cookie', error)
        })
      await cookies.flushStore().catch((error: unknown) => log('could not write the cookies', error))
      return await finish(host, endings.leaving.keep, false)
    }
    if (session && endings.has(session.value)) await cookies.remove(addressOf(session), session.name)
  } catch (error) {
    log('could not finish signing out', error)
    // The person is still signed in, so the server is not told, and what they
    // write from now on is not cleared at a later start.
    if (endings.leaving) endings.takeBack()
  }
}
