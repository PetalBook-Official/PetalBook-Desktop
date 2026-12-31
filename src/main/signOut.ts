// Signing out of the server's place (Core's native-sign-in.md §12.6), with or
// without a network: this device forgets the person at once, and the server is
// told as soon as it can be, also in a later run.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import type { Clock } from './engine.ts'
import { writeWhole } from './wholeFile.ts'

// A sign-in the server has not ended yet: a session, by the cookie it stood in,
// or without one the refresh token of the app. Its value is for that one request.
export interface Ended {
  origin: string
  cookie?: string
  value: string
  // When it was noted, in ms.
  at: number
}

// Which session or token something belongs to, without its value.
const digest = (value: string) => createHash('sha256').update(value).digest('base64url')

// As it is on the disk where the system has a key store.
export interface Sealed {
  locked: string
  of: string
}
export type Secret = { value: string } | Sealed
export const digestOf = (secret: Secret): string => ('locked' in secret ? secret.of : digest(secret.value))
type Locked = Omit<Ended, 'value'> & Sealed
// What a sign-out ends, or a sign-in that takes the place of another.
export type Ending = { cookie?: string } & Secret

interface Kept {
  v: 1
  ended: Ended[]
  leaving?: Leaving
}

// A sign-out that has begun and is not over: what becomes of the person's data,
// and the session and the token it is for. Another person's are never touched
// for it.
interface Leaving {
  keep: boolean
  of: string[]
}

// page: how long a page has to say that nobody is signed in, and that again to
// get to the disk. direct: for the server, where nothing can be noted.
export const endTimes = { first: 5_000, longest: 600_000, forgotten: 90 * 24 * 3_600_000, page: 2_000, direct: 5_000, answer: 30_000 }

export const sessionCookie = (origin: string): string => (origin.startsWith('https:') ? '__Host-petalbook_session' : 'petalbook_session')

const plain = (s: unknown): s is string => typeof s === 'string' && /^[\w.-]+$/.test(s)
const isNote = (v: unknown): v is Ended | Locked => {
  if (typeof v !== 'object' || v === null) return false
  const { origin, cookie, value, locked, of, at } = v as Record<string, unknown>
  return typeof origin === 'string' && URL.parse(origin)?.origin === origin && typeof at === 'number' && (cookie === undefined || plain(cookie)) && ((typeof locked === 'string' && plain(of)) || plain(value))
}

// The key store cannot be asked now; it may answer later.
export class Shut extends Error {}
// The system's key store.
export interface Keys {
  // null: there is none. Throws when it does not lock now.
  lock(value: string): string | null
  // Throws Shut, or another error where it answers and will never open this one:
  // its key is gone, or it was another one's.
  unlock(locked: string): string
}

export interface EndingsHost {
  // Beside the cookies, and readable by the same person alone. Without a key
  // store a session stands there as it stood among the cookies until then; a
  // refresh token does not, and is ended in this run or not at all.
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
  // What the sign-out under way has noted, which may still fail.
  private fresh: string[] = []
  // The file is not as it should be.
  private behind = false
  // There is a file, and it cannot be read now (its rights, a virus scanner).
  private unread = false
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

  // Whether the sign-out that is not over is for this one.
  leaves(secret: Secret): boolean {
    return this.kept.leaving?.of.includes(digestOf(secret)) ?? false
  }

  has(secret: Secret): boolean {
    const of = digestOf(secret)
    return [...this.kept.ended, ...this.locked].some((one) => digestOf(one) === of)
  }

  any(): boolean {
    return this.kept.ended.length + this.locked.length > 0
  }

  // A sign-out begins: on the disk before anything is removed. Returns whether it
  // is there. Without a key store the token is not (EndingsHost.file): the device
  // then stays in the person's list at the server when the app is ended before that
  // has heard of it.
  // The token comes before the session, which ends with it.
  begin(origin: string, ends: Ending[], keep: boolean): boolean {
    const fresh = ends.filter((one) => !this.has(one))
    this.fresh = fresh.map(digestOf)
    for (const one of fresh) this.note(origin, one)
    this.kept.leaving = { keep, of: ends.map(digestOf) }
    return this.save() || this.save()
  }

  // Ends a sign-in in whose place there is another one, or that nobody waits for
  // any more. Returns whether it is on the disk, or cannot be there.
  add(origin: string, one: Ending): boolean {
    if (!this.has(one)) this.note(origin, one)
    const saved = this.save() || this.save()
    this.told()
    return saved
  }

  private note(origin: string, { cookie, ...secret }: Ending): void {
    const note = { origin, ...(cookie === undefined ? {} : { cookie }), at: this.now() }
    this.take('locked' in secret ? { ...note, locked: secret.locked, of: secret.of } : { ...note, value: secret.value })
  }

  // Tells the server of the sign-out under way before anything is removed.
  // Returns whether it has ended the sign-in.
  async tellFirst(): Promise<boolean> {
    if (this.fresh.length === 0) return true
    const one = this.kept.ended.find((e) => digestOf(e) === this.fresh[0])
    const status = one ? await this.host.tell(one, endTimes.direct).catch(() => 0) : 0
    if (status < 200 || status > 299) return false
    this.kept.ended = this.kept.ended.filter((other) => other !== one)
    this.fresh = []
    return true
  }

  // It failed, and the person is still signed in.
  takeBack(): void {
    const other = (one: Ended | Locked) => !this.fresh.includes(digestOf(one))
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
    this.fresh = []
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
    if (this.kept.leaving && !this.leaves({ value })) this.over()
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
    this.fresh = []
    delete this.kept.leaving
    if (this.save() || this.save() || this.unread) return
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
    const due = () => this.kept.ended.filter((one) => !this.fresh.includes(digestOf(one)))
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

  // A file that could not be read is looked at once more. One that still cannot is
  // set aside when somebody is signed in: of the sign-out it may speak of nothing
  // is cleared later, when they have written since. What the server is to be told
  // is not lost.
  look(isSignedIn: boolean): void {
    if (this.unread) this.load()
    if (!this.unread || !isSignedIn) return
    try {
      this.setAside()
    } catch (error) {
      this.host.log('could not set aside what is still to be signed out', error)
    }
  }

  private get aside(): string {
    return `${this.host.file}.unread`
  }

  private setAside(): void {
    // One that is there already is not written over either.
    if (existsSync(this.aside)) this.recover()
    if (existsSync(this.aside)) throw new Error('two notes cannot be read')
    if (existsSync(this.host.file)) renameSync(this.host.file, this.aside)
    this.unread = false
  }

  private load(): void {
    const value = this.read(this.host.file)
    this.unread = value === 'unread'
    if (value === 'unread') return
    if (value) {
      const dropped = this.takeAll(value)
      const { keep, of } = value.leaving ?? {}
      if (typeof keep === 'boolean' && Array.isArray(of) && of.every(plain)) {
        this.kept.leaving = { keep, of }
        this.fresh = of
      }
      if (dropped) this.save()
    }
    this.recover()
  }

  // What was set aside, once it can be read.
  private recover(): void {
    const before = this.read(this.aside)
    if (before === null || before === 'unread') return
    this.takeAll(before)
    if (!this.save()) return
    try {
      rmSync(this.aside, { force: true })
    } catch (error) {
      this.host.log('could not remove what was set aside', error)
    }
  }

  // null: there is none.
  private read(file: string): Partial<Kept> | null | 'unread' {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT') return null
      this.host.log('could not read what is still to be signed out', code)
      return 'unread'
    }
    try {
      const value = JSON.parse(text) as Partial<Kept> | null
      return value?.v === 1 ? value : {}
    } catch {
      this.host.log('could not read what is still to be signed out', 'it is damaged')
      return {}
    }
  }

  // Returns whether some of it is too old.
  private takeAll({ ended }: Partial<Kept>): boolean {
    const all = Array.isArray(ended) ? (ended as unknown[]).filter(isNote) : []
    const recent = all.filter((one) => this.now() - one.at < endTimes.forgotten)
    for (const note of recent) if (!this.has('locked' in note ? { locked: note.locked, of: note.of } : { value: note.value })) this.take(note)
    return recent.length < all.length
  }

  private take(note: Ended | Locked): void {
    const { origin, cookie, at } = note
    const known = { origin, ...(cookie === undefined ? {} : { cookie }), at }
    if (!('locked' in note)) return void this.kept.ended.push({ ...known, value: note.value })
    try {
      const value = this.host.keys.unlock(note.locked)
      if (plain(value)) this.kept.ended.push({ ...known, value })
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

  // null: there is nothing to be written.
  private written(): string | null {
    const { v, ended, leaving } = this.kept
    const notes = ended.flatMap((note): (Ended | Locked)[] => {
      const { value, ...rest } = note
      const locked = this.lock(value)
      if (locked === null) return note.cookie === undefined ? [] : [note]
      return [{ ...rest, locked, of: digest(value) }]
    })
    const all = [...this.locked, ...notes]
    return all.length === 0 && !leaving ? null : JSON.stringify({ v, ended: all, leaving })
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
    const text = this.written()
    if (this.unread) {
      // Nothing of ours is in it.
      if (text === null) return
      this.setAside()
    }
    if (text === null) rmSync(this.host.file, { force: true })
    else writeWhole(this.host.file, text)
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
  // The app's own sign-in on this device; null when there is none.
  held(): Secret | null
  // Takes it away.
  drop(): void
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

// The web keeps each change of a text in a table of the database as well (Core's
// lib/lastingStorage), for an app that ends before its storage is on the disk. The
// table goes with the last answers, so the storage is written first.
export async function clearAnswers(storage: Pick<Storage, 'clearStorageData' | 'flushStorageData'>): Promise<void> {
  storage.flushStorageData()
  const clear = () => storage.clearStorageData(answers)
  await clear().catch(clear)
}

// The cookies are gone: clears the rest, but for the texts if the person keeps
// them. page: one is there, and says after the answer that nobody is signed in.
async function finish(host: LeavingHost, keep: boolean, page: boolean): Promise<void> {
  const { storage, endings, log } = host
  const all = () => storage.clearStorageData()
  const cleared = await (keep ? clearAnswers(storage) : all().catch(all))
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
  const token = host.held()
  const noted = endings.begin(origin, [...(token ? [token] : []), ...(session ? [{ cookie: session.name, value: session.value }] : [])], keep)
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
  host.drop()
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
    // The app's own sign-in says whose the device is; the session may be an older
    // one that the disk still has.
    const token = host.held()
    const signedIn = token ?? (session ? { value: session.value } : null)
    endings.look(signedIn !== null)
    // Somebody has signed in since: all of it is theirs.
    if (endings.leaving && signedIn && !endings.leaves(signedIn)) endings.over()
    if (endings.leaving) {
      const remove = () => removeCookies(host)
      await remove()
        .catch(remove)
        .catch(async (error: unknown) => {
          if (await here()) throw error
          log('could not remove every cookie', error)
        })
      host.drop()
      await cookies.flushStore().catch((error: unknown) => log('could not write the cookies', error))
      return await finish(host, endings.leaving.keep, false)
    }
    if (token && endings.has(token)) host.drop()
    if (session && endings.has({ value: session.value })) await cookies.remove(addressOf(session), session.name)
  } catch (error) {
    log('could not finish signing out', error)
    // The person is still signed in, so the server is not told, and what they
    // write from now on is not cleared at a later start.
    if (endings.leaving) endings.takeBack()
  }
}
