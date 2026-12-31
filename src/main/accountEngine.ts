// The engine that keeps spaces of a server on this device (Core's
// server-spaces-offline.md and docs/api.md, "The engine of an account"): a
// process of its own beside the engine of this computer's pages. It has the
// spaces of whoever is signed in, one person at a time, and of nobody else: the
// page gets answers only from the engine of the person whose page it is.
//
// It is started again by itself, without a word: with a connection no window
// needs it, and a page keeps its text until it is back. Only when it stays
// stopped is that said, by the page.
import type { EngineToken } from './appSignIn.ts'
import type { Credential } from './credential.ts'
import { type Clock, type EngineProcess, type Ready, Supervisor, times } from './engine.ts'
import { call, Fault, forPage, type PageAnswer, type PageRequest } from './engineCalls.ts'

// Why a call of the page's came to nothing.
export class Refusal extends Error {
  readonly code: 'unsent' | 'canceled' | 'disk_full' | 'failed' | 'denied' | 'offline' | 'gone' | 'too_large'
  constructor(code: Refusal['code']) {
    super(code)
    this.code = code
  }
}

// everything: `discard` of somebody who was told that nothing can be shown; it alone
// deletes a damaged account. For one call, and never on the disk.
export type Changes = 'send' | 'export' | 'discard' | 'everything'
export interface Copy {
  space: string
  state: string
  unsent: number
}
// How the engine reaches the server: `proxy` as docs/api.md has it.
export interface Network {
  proxy: string
  metered: boolean
}
// Until the system has said it, which may take long: a proxy that is none, so that
// the engine goes past no proxy, and nothing large.
const notSaid: Network = { proxy: 'unknown', metered: true }

// A new folder for files, where the person says; null: they do not. full: the one
// before had no room.
export type Choose = (full: boolean) => Promise<string | null>

// stop: the person does not want to sign out any more. limit: how long it may take.
export interface Ends {
  stop?: AbortSignal | undefined
  limit?: AbortSignal | undefined
}

export interface AccountEngineHost {
  origin: string
  // What the server calls this device, and the app's version.
  device: string
  version: string
  bridge: number
  // An engine for the folder of the accounts, on a free port.
  spawn(): EngineProcess
  credential: Credential
  token(person: string, refused?: string): Promise<EngineToken>
  // What the system says of the network, whenever that is.
  proxy(): Promise<string>
  metered(): Promise<boolean>
  // To every window of the account: `copies.changed`. Without a space it is about
  // the engine itself: it is there again, or stays stopped.
  changed(news: { space?: string; state?: string }): void
  // Never what a request holds.
  log(what: string, error: unknown): void
  clock?: Clock
  now?(): number
}

// first: until it is started again, twice as long each time, so many times. well:
// after so long nothing of that counts any more. again: until an account that does
// not open is tried once more. ready: how long a request waits while the engine
// starts. unfinished: how long a start waits for a sign-out that was cut short.
// cancel: until a call that is to end is told so once more.
export const accountTimes = { first: 1_000, failures: 5, well: 60_000, again: 60_000, ready: 10_000, unfinished: 10_000, cancel: 500 }

const wordOf = (error: unknown) => (error instanceof Fault ? error.word : 'failed')

export class AccountEngine {
  private readonly host: AccountEngineHost
  private readonly clock: Clock
  private readonly now: () => number
  private readonly supervisor: Supervisor
  // Starting, opening and forgetting, one after the other.
  private line: Promise<unknown> = Promise.resolve()
  // Whose account is open, and for whom tokens are asked.
  private opened: string | null = null
  private whose: string | null = null
  private given: string | undefined
  // What the system has said, and what of it the engine has.
  private network: Partial<Network> = {}
  private passedOn: Network = notSaid
  private telling: Promise<void> = Promise.resolve()
  // A sign-in since the account was opened.
  private isNew = false
  private failures = 0
  private openedAt = 0
  private timer: unknown
  // It is not started again by itself.
  private isStopped = false
  // A sign-out is under way: nothing is opened.
  private isLeaving = false
  private isEnding = false
  private told = new Set<string>()

  constructor(host: AccountEngineHost) {
    this.host = host
    this.clock = host.clock ?? { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout) }
    this.now = host.now ?? Date.now
    this.supervisor = new Supervisor({
      spawn: () => host.spawn(),
      ports: { current: () => 0, free: async () => true, renew: async () => 0 },
      retries: 0,
      onLine: (line) => this.heard(line),
      onCrash: () => {
        this.gone()
        this.failed()
      },
      ...(host.clock ? { clock: host.clock } : {}),
    })
  }

  // For the report.
  get state(): string {
    return this.isStopped ? 'stopped' : this.opened ? 'open' : this.supervisor.state
  }
  tail(): string[] {
    return this.supervisor.tail()
  }

  // ---- Whose it is

  // Whoever is signed in may be another one now, or have signed in anew.
  follow(isNew = false): void {
    this.isNew ||= isNew
    this.line = this.line.then(() => this.followNow()).catch((error: unknown) => this.host.log('the engine of the account', error))
  }

  private async followNow(): Promise<void> {
    if (this.isLeaving || this.isEnding) return
    const { credential } = this.host
    const held = credential.held
    // Who that is the server has not said yet, or it cannot be read: nothing is
    // concluded from that.
    if (!credential.isRead || (held.refresh && held.user === null)) return
    const wanted = held.user
    if (wanted === null && held.copies.length === 0) return this.rest()
    if (this.network.proxy === undefined || this.network.metered === undefined) void this.learn()
    if (!(await this.up())) return
    if (wanted === null || this.opened !== wanted) {
      if (this.opened !== null) await this.dismiss(this.opened)
      if (wanted !== null && !(await this.open(wanted))) return
    } else if (this.isNew) await this.event({ event: 'signedInAgain' })
    this.isNew = false
    for (const other of credential.held.copies) if (other !== wanted) await this.forgetOther(other)
    if (wanted === null) await this.rest()
  }

  // For nobody no process runs.
  private async rest(): Promise<void> {
    if (this.supervisor.ready) await this.supervisor.stop()
    this.gone()
  }

  // What the server does not have stays, unseen, until that person is here again.
  private async dismiss(person: string): Promise<void> {
    const word = await this.tried('the account of the person before', 'signOut', { how: '' })
    if (word === null) this.forgotten(person)
    else if (word !== 'left') await this.tried('closing the account', 'close')
    this.gone()
  }

  // Never `everything`, however it was given up: that held for its one call.
  private async forgetOther(person: string): Promise<void> {
    const how = this.host.credential.held.givenUp.includes(person) ? 'discard' : ''
    if ((await this.tried('the spaces of somebody else', 'forget', { origin: this.host.origin, person, how })) === null) this.forgotten(person)
  }

  // Nothing of theirs is here any more.
  private forgotten(person: string): void {
    const { copies, givenUp } = this.host.credential.held
    this.note({ copies: copies.filter((one) => one !== person), givenUp: givenUp.filter((one) => one !== person) })
  }

  // Returns whether it is on the disk.
  private note(change: Parameters<Credential['change']>[0]): boolean {
    try {
      this.host.credential.change(change)
      return true
    } catch (error) {
      this.host.log('could not write whose spaces are here', error)
      return false
    }
  }

  // null: it went well. Else the word for it.
  private async tried(what: string, name: string, body: object = {}, signal?: AbortSignal): Promise<string | null> {
    try {
      const { ready } = this.supervisor
      if (!ready) throw new Fault('gone')
      await call(ready, name, body, signal)
      return null
    } catch (error) {
      const word = wordOf(error)
      // The message may name files. (What is only not to be done now is no fault.)
      if (!['unsent', 'left', 'canceled'].includes(word)) this.host.log(what, word)
      if (word === 'late') this.giveUp()
      return word
    }
  }

  // The engine did not answer in time, and nobody knows what it did. A new process
  // does, and finishes what was begun.
  private giveUp(): void {
    const ended = this.supervisor.stop(times.grace)
    this.gone()
    this.line = this.line.then(() => ended)
  }

  private gone(): void {
    this.opened = this.whose = null
    this.given = undefined
  }

  private async open(person: string): Promise<boolean> {
    const { credential, origin, device, version, bridge } = this.host
    if (credential.held.givenUp.includes(person)) {
      await this.forgetOther(person)
      // What they write from now on was not given up.
      this.note({ givenUp: credential.held.givenUp.filter((one) => one !== person) })
    }
    // First: what is there of them must not be forgotten when the app is ended now.
    const isNoted = credential.held.copies.includes(person) || this.note({ copies: [...credential.held.copies, person] })
    const network = (this.passedOn = { ...notSaid, ...this.network })
    this.whose = person
    const word = isNoted
      ? await this.tried('the account does not open', 'open', { origin, person, name: '', device, version, bridge, writes: true, ...network })
      : 'failed'
    if (word !== null) {
      this.whose = null
      // (An engine that is gone has been counted.)
      if (this.supervisor.ready) this.failed()
      return false
    }
    this.opened = person
    this.openedAt = this.now()
    this.isStopped = false
    this.told.clear()
    void this.passOn()
    await this.tell(true)
    return true
  }

  // ---- The process

  private async up(): Promise<boolean> {
    if (this.supervisor.ready) return true
    // It is waited until the next try.
    if (this.timer !== undefined || this.isStopped || this.isEnding) return false
    try {
      await this.supervisor.start()
      return true
    } catch (error) {
      this.host.log('the engine of the account does not start', error)
      this.failed()
      return false
    }
  }

  // It ended, did not start, or does not open the account.
  private failed(): void {
    if (this.isEnding || this.timer !== undefined) return
    if (this.openedAt > 0 && this.now() - this.openedAt >= accountTimes.well) this.failures = 0
    this.openedAt = 0
    this.failures++
    let wait = accountTimes.first * 2 ** (this.failures - 1)
    if (this.failures >= accountTimes.failures) {
      const isNews = !this.isStopped
      this.isStopped = true
      if (isNews) this.host.changed({})
      // The account may open later, once there is room for it.
      if (!this.supervisor.ready) return
      wait = accountTimes.again
    }
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined
      this.follow()
    }, wait)
  }

  private fresh(): void {
    this.clock.clearTimeout(this.timer)
    this.timer = undefined
    this.failures = 0
    this.isStopped = false
  }

  // The person asks for it. Rejects when it is not there after it.
  async restart(): Promise<void> {
    this.line = this.line.then(async () => {
      if (this.opened || this.isEnding || this.isLeaving) return
      this.fresh()
      // One that runs and does not open the account.
      if (this.supervisor.ready) await this.supervisor.stop()
    })
    this.follow()
    await this.line
    if (this.opened) return
    // What is left are tries that nobody has asked for.
    this.clock.clearTimeout(this.timer)
    this.timer = undefined
    this.isStopped = true
    throw new Refusal('failed')
  }

  // The app ends: what was written is sent for a few seconds.
  stop(timeout?: number): Promise<void> {
    this.isEnding = true
    this.clock.clearTimeout(this.timer)
    return this.supervisor.stop(timeout)
  }

  // ---- What the engine says

  private heard(line: string): void {
    let said: Record<string, unknown> | null = null
    try {
      said = JSON.parse(line) as Record<string, unknown> | null
    } catch {
      return
    }
    if (said?.['type'] === 'changed') void this.tell()
    if (said?.['type'] === 'token' && typeof said['ask'] === 'number') void this.answer(said['ask'], said['fresh'] === true)
  }

  // Also while the app ends, until the process has.
  private async answer(ask: number, isFresh: boolean): Promise<void> {
    const ready = this.supervisor.listening
    const { whose } = this
    const answer = whose === null ? {} : await this.host.token(whose, isFresh ? this.given : undefined).catch(() => ({}) as EngineToken)
    if (answer.token) this.given = answer.token
    if (ready && this.supervisor.listening === ready) await call(ready, 'token', { ask, ...answer }).catch(() => {})
  }

  // isAll: also what is as it was.
  private async tell(isAll = false): Promise<void> {
    const { ready } = this.supervisor
    const copies = ready && this.opened ? await copiesOf(ready).catch(() => null) : null
    if (!copies) return
    const before = this.told
    this.told = new Set(copies.map(({ space }) => space))
    const news = [
      // (The engine says that something changed; which numbers did is not looked at.)
      ...copies.map(({ space, state }) => ({ space, state })),
      ...[...before].filter((space) => !this.told.has(space)).map((space) => ({ space, state: 'removed' })),
    ]
    for (const one of news) this.host.changed(one)
    if (isAll && news.length === 0) this.host.changed({})
  }

  private async event(body: object): Promise<void> {
    if (this.opened) await this.tried('an event', 'event', body)
  }

  // A window is looked at; the sign-in can be read again.
  inFront(): void {
    void this.event({ event: 'inFront' })
  }
  unlocked(): void {
    void this.event({ event: 'unlocked' })
  }

  // The network may be another one. isBack: it was away, or the computer slept.
  async look(isBack: boolean): Promise<void> {
    if (!this.opened) return
    await this.learn()
    if (isBack) await this.event({ event: 'networkBack' })
  }

  // Asks the system. Each answer is passed on when it is there.
  private async learn(): Promise<void> {
    const { host, network } = this
    const heard = (said: Partial<Network>) => {
      Object.assign(network, said)
      return this.passOn()
    }
    await Promise.all([
      host.proxy().catch(() => network.proxy ?? '').then((proxy) => heard({ proxy })),
      host.metered().catch(() => network.metered ?? false).then((metered) => heard({ metered })),
    ])
  }

  // Tells the engine what it does not have yet, one after the other.
  private passOn(): Promise<void> {
    return (this.telling = this.telling.then(async () => {
      if (!this.opened) return
      const before = this.passedOn
      const { proxy, metered } = (this.passedOn = { ...before, ...this.network })
      if (proxy !== before.proxy) await this.event({ event: 'proxy', proxy })
      if (metered !== before.metered) await this.event({ event: 'metered', on: metered })
      // Until now it reached nothing.
      if (before.proxy === notSaid.proxy && proxy !== before.proxy) await this.event({ event: 'networkBack' })
    }))
  }

  // ---- What the page asks for

  // The engine of the person whose the page is. While it starts it is waited for a
  // little. null: there is none now.
  private async mine(): Promise<Ready | null> {
    const isMine = () => this.opened !== null && this.opened === this.host.credential.held.user
    if (!isMine() && this.timer === undefined && !this.isStopped && !this.isLeaving) {
      let timer: unknown
      await Promise.race([this.line, new Promise((resolve) => (timer = this.clock.setTimeout(() => resolve(null), accountTimes.ready)))])
      this.clock.clearTimeout(timer)
    }
    return isMine() ? (this.supervisor.ready ?? null) : null
  }

  // Rejects when the engine went meanwhile: what was written may be there or not.
  // A word: there is no engine for this page now.
  async forPage(request: PageRequest): Promise<PageAnswer | 'closed' | 'stopped'> {
    const ready = await this.mine()
    return ready ? forPage(ready, request) : this.isStopped ? 'stopped' : 'closed'
  }

  private async asked<T>(work: (ready: Ready) => Promise<T>): Promise<T> {
    const ready = await this.mine()
    if (!ready) throw new Refusal('failed')
    try {
      return await work(ready)
    } catch (error) {
      if (error instanceof Refusal) throw error
      this.host.log('a call of the page', wordOf(error))
      throw new Refusal(wordOf(error) === 'unsent' ? 'unsent' : 'failed')
    }
  }

  // `copies.list`.
  list(): Promise<Copy[]> {
    return this.asked(copiesOf)
  }

  // `copies.set`.
  async set(space: string, keep: boolean, sure: boolean): Promise<void> {
    if (this.isLeaving) throw new Refusal('failed')
    await this.asked(async (ready) => {
      try {
        await (keep ? call(ready, 'keep', { space }) : call(ready, 'drop', { space, sure }))
      } catch (error) {
        // The page asks to free up space.
        if (wordOf(error) !== 'disk_full') throw error
        this.host.log('a call of the page', 'disk_full')
        throw new Refusal('disk_full')
      }
    })
  }

  // `copies.export`: resolves once the files are where the person chose.
  async export(space: string, choose: Choose): Promise<void> {
    if (this.isLeaving) throw new Refusal('failed')
    await this.asked(async (ready) => {
      for (let isFull = false; ; isFull = true) {
        const dir = await choose(isFull)
        if (dir === null) throw new Refusal('canceled')
        try {
          await call(ready, 'export', { space, dir })
          return
        } catch (error) {
          if (wordOf(error) !== 'disk_full') throw error
        }
      }
    })
  }

  // ---- Signing out

  // The first step of a sign-out: deletes what is kept of the person, and waits
  // until that is done. Rejects with a Refusal, and all is then as it was. After
  // `discard` that is only for what the person was not shown, or when they stop it:
  // nothing else keeps them in. From here to left() nothing is opened.
  async leave(keep: boolean, changes: Changes | undefined, choose: Choose, ends: Ends = {}): Promise<void> {
    if (this.isLeaving) throw new Refusal('failed')
    this.isLeaving = true
    try {
      // After it, for an engine that is just being opened.
      await until(this.line, ends)
      if (ends.stop?.aborted) throw new Refusal('canceled')
      const { credential } = this.host
      const { user } = credential.held
      // Without a word of whose it is here nobody knows whether something is unsent.
      if (!credential.isRead && !isGivenUp(changes)) throw new Refusal('failed')
      if (user === null) return
      this.note({ leaving: { keep, discard: isGivenUp(changes) } })
      await this.leaves(user, changes, choose, ends)
    } catch (error) {
      this.left()
      throw error
    }
  }

  private async leaves(person: string, changes: Changes | undefined, choose: Choose, ends: Ends): Promise<void> {
    const { stop, limit } = ends
    this.line = this.line.then(() => this.reach(person)).catch((error: unknown) => this.host.log('the engine of the account', error))
    await until(this.line, ends)
    const ask = async (how: string, exportTo?: string): Promise<string | null> => {
      if (stop?.aborted) throw new Refusal('canceled')
      const said = { how, ...(exportTo === undefined ? {} : { exportTo }) }
      const answered = this.cancels(stop)
      try {
        if (this.opened === person) return await this.tried('the account is not signed out', 'signOut', said, limit)
        return await this.tried('the account is not forgotten', 'forget', { origin: this.host.origin, person, ...said }, limit)
      } finally {
        answered()
      }
    }
    let word: string | null
    if (changes === 'export') {
      let isFull = false
      do {
        if (stop?.aborted) throw new Refusal('canceled')
        const to = await choose(isFull)
        if (to === null) throw new Refusal('canceled')
        word = await ask('export', to)
        isFull = true
      } while (word === 'disk_full')
    } else word = await ask(changes ?? '')
    // Where it cannot send now it does not say what is here, and that may be
    // nothing that is unsent.
    if (changes === 'send' && word !== null && !['left', 'unsent', 'canceled'].includes(word)) word = await ask('')
    if (isGivenUp(changes) && isBroken(word) && !stop?.aborted) {
      // Whatever is wrong with the engine must not hold a person who has given
      // everything up. Once more, of an account that is closed.
      if (this.opened === person) await this.tried('closing the account', 'close', {}, limit)
      this.gone()
      this.note({ copies: [...new Set([...this.host.credential.held.copies, person])] })
      word = await ask(changes)
      if (isBroken(word) && !stop?.aborted) {
        // The rest goes later, as far as it is what they were shown.
        this.note({ givenUp: [...new Set([...this.host.credential.held.givenUp, person])] })
        return
      }
    }
    if (word === null || word === 'left') {
      if (this.opened === person) this.gone()
      // Else it is still remembered, and the rest goes later.
      if (word === null) this.forgotten(person)
      return
    }
    // Nothing was deleted, and the person wants to stay.
    if (stop?.aborted) throw new Refusal('canceled')
    if (word === 'canceled') throw new Refusal('canceled')
    const isUnsent = word === 'unsent' || (this.opened === person && (await this.list().catch(() => [])).some((copy) => copy.unsent > 0))
    throw new Refusal(isUnsent ? 'unsent' : 'failed')
  }

  // Ends the call that is about to be made once the person asks for it; the call
  // says what became of it. Repeated until it has, as the engine may hear of the end
  // before it has begun with the call. To be called when it has answered.
  private cancels(stop: AbortSignal | undefined): () => void {
    let isAnswered = false
    let timer: unknown
    const cancel = async () => {
      await this.tried('ending a sign-out', 'cancel')
      if (!isAnswered) timer = this.clock.setTimeout(() => void cancel(), accountTimes.cancel)
    }
    const stopped = () => void cancel()
    stop?.addEventListener('abort', stopped, { once: true })
    return () => {
      isAnswered = true
      stop?.removeEventListener('abort', stopped)
      this.clock.clearTimeout(timer)
    }
  }

  // Has the engine there for a sign-out, if it can be had.
  private async reach(person: string): Promise<void> {
    if (this.opened === person || !this.isLeaving) return
    if (!this.supervisor.ready) this.fresh()
    if ((await this.up()) && this.isLeaving) await this.open(person)
    // The sign-out goes by itself from here.
    this.clock.clearTimeout(this.timer)
    this.timer = undefined
  }

  // The sign-out is over, or came to nothing.
  left(): void {
    if (this.host.credential.held.leaving) this.note({ leaving: null })
    this.isLeaving = false
    this.follow()
  }

  // At a start: a sign-out that the app was ended in is brought to its end,
  // unless something is unsent that nobody gave up, or that they were not shown: the
  // person is then signed in as before, and the page can ask again. Returns whether
  // the sign-in is to go now, and what stays; left() follows it.
  async unfinished(): Promise<{ keep: boolean } | null> {
    const { leaving, user, refresh } = this.host.credential.held
    if (!leaving) return null
    if (user === null && refresh === null) {
      this.note({ leaving: null })
      return null
    }
    try {
      await this.leave(leaving.keep, leaving.discard ? 'discard' : undefined, async () => null, { limit: AbortSignal.timeout(accountTimes.unfinished) })
      return { keep: leaving.keep }
    } catch {
      return null
    }
  }
}

const isGivenUp = (changes: Changes | undefined): changes is 'discard' | 'everything' => changes === 'discard' || changes === 'everything'
// The engine did not do it, and not because of what is there.
const isBroken = (word: string | null) => word !== null && word !== 'left' && word !== 'unsent'

// Without their names: these are for the page's own lists, which ask the engine.
async function copiesOf(ready: Ready): Promise<Copy[]> {
  const { copies } = await call(ready, 'state', null)
  return Array.isArray(copies) ? (copies as Copy[]).map(({ space, state, unsent }) => ({ space, state, unsent })) : []
}

// Work, or the end of the wait for it: what comes after looks for itself how far
// it is.
function until(work: Promise<unknown>, { stop, limit }: Ends): Promise<unknown> {
  const ends = AbortSignal.any([stop, limit].filter((one) => one !== undefined))
  return Promise.race([work, new Promise<void>((resolve) => (ends.aborted ? resolve() : ends.addEventListener('abort', () => resolve(), { once: true })))])
}
