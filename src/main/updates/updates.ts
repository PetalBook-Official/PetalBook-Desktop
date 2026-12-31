// The updater (docs/updates.md): looks for a version, fetches it, gets it ready
// and installs it when the app ends. It knows nothing of Electron.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { UpdateState } from '../../shared/updates.ts'
import type { Clock } from '../engine.ts'
import { type Fetch, fetchList, fetchPackage, Offline } from './fetch.ts'
import { type Installer, NotNow } from './install.ts'
import { type Channel, channelOf, choose, compareVersions, type List, type Offer, type Package, packageOf, readList, Refused, type Target } from './list.ts'
import { countFailure, failedTwice, hashFile, isWhole, type Kept, loadRecord, mayGoBack, saveRecord, type UpdateRecord, writeSafely } from './state.ts'

const minute = 60_000
export const periods = { first: minute / 2, usual: 240 * minute, retry: 10 * minute, sure: 10_000 }
// How long a package that was wrong at a source is not fetched there again, for one list.
const wrongFor = 24 * 60 * minute
// Trial starts that failed before a version is left out.
const maxTrials = 2

export interface UpdatesOptions {
  folder: string
  running: string
  target: Target
  address: string
  keys: string[]
  fetch: Fetch
  // The releases on GitHub, asked only when ours has failed. What comes from there is
  // believed no more and no less.
  second?: { address: string; fetch: Fetch } | null
  // null: the app only tells.
  installer: Installer | null
  metered: () => Promise<boolean>
  changed: (state: UpdateState) => void
  // Free bytes where a folder is.
  room?: (folder: string) => Promise<number>
  clock?: Clock
  now?: () => number
  log?: (message: string) => void
}

interface Prepared {
  offer: Offer
  package: Kept
  previous?: Kept
}

// A package on its way; stop ends it when another one is offered instead.
interface Getting {
  offer: Offer
  stop: AbortController
  // It comes from the second source because ours could not be reached or was too slow.
  away: boolean
}

interface Source {
  fetch: Fetch
  list: string
  package: (version: string, name: string) => string
}

const listFile = (channel: Channel) => `list-${channel}.json`

const same = (a: Offer | null | undefined, b: Offer | null | undefined): boolean => a?.version === b?.version && a?.package.sha512 === b?.package.sha512

const freeBytes = async (folder: string): Promise<number> => {
  const { bavail, bsize } = await statfs(folder)
  return bavail * bsize
}

// Whether another source may do better.
const ofSource = (error: unknown): boolean => error instanceof Offline || error instanceof Refused

const noRoom = () => Object.assign(new Error('the disk is full'), { code: 'ENOSPC' })

// Whether an error speaks against the version. One with a code comes from the
// system: a full disk, a file that cannot be written, a program that cannot be
// started now.
const ofVersion = (error: unknown): boolean => !(error instanceof NotNow) && typeof (error as NodeJS.ErrnoException).code !== 'string'

const realClock: Clock = {
  setTimeout: (run, ms) => setTimeout(run, ms).unref(),
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
}

export class Updates {
  private readonly o: UpdatesOptions
  private readonly clock: Clock
  private readonly record: UpdateRecord
  private readonly channel: Channel
  private readonly stop = new AbortController()
  private list: List | null = null
  private offer: Offer | null = null
  private prepared: Prepared | null = null
  private busy: Promise<void> | undefined
  private fetching: Promise<void> | undefined
  private getting: Getting | null = null
  private step: 'none' | 'checking' | 'available' | 'downloading' = 'none'
  private progress: number | null = null
  private problem: UpdateState['problem'] = null
  private metered = false
  private timer: unknown
  // Set while a start of a version on trial may still turn out good.
  private sure: unknown
  // A version waits for the trial of the running one to end.
  private held = false
  // One after the other, of the list and of the package offered.
  private failures = 0
  private packageFailures = 0
  private told = ''
  // When a package was refused, by source, list and package.
  private readonly refused = new Map<string, number>()
  private failedStart = false

  constructor(options: UpdatesOptions) {
    this.o = options
    this.clock = options.clock ?? realClock
    this.channel = channelOf(options.running)
    mkdirSync(options.folder, { recursive: true, mode: 0o700 })
    this.record = loadRecord(options.folder)
    try {
      this.list = readList(readFileSync(join(options.folder, listFile(this.channel)), 'utf8'), options.keys, this.channel)
    } catch {
      // None yet, or of another key: the next look brings one.
    }
    // The record may have been lost.
    this.record.serials[this.channel] = Math.max(this.seen(), this.list?.serial ?? 0)
    // Not while a version is on trial: the one before is kept there.
    if (!this.record.trial) this.tidy()
  }

  state(): UpdateState {
    const ready = this.prepared !== null
    const next = this.prepared?.offer.version ?? this.offer?.version ?? null
    const step = ready ? 'ready' : this.step
    return {
      mode: this.o.installer ? 'self' : 'tell',
      step,
      version: this.o.running,
      next: step === 'available' || step === 'downloading' || step === 'ready' ? next : null,
      progress: step === 'downloading' ? (this.progress ?? 0) : null,
      checkedAt: this.record.checkedAt ?? null,
      problem: this.problem,
      metered: this.metered && step === 'available',
      returnedFrom: this.record.returnedFrom ?? null,
    }
  }

  // The version that is fetched once the running one has proved itself.
  later(): string | null {
    return this.held ? (this.offer?.version ?? null) : null
  }

  // Looks from now on by itself.
  start(): void {
    this.again(periods.first)
  }

  // Looks for a version; resolves when it is known, not when it is downloaded.
  check(): Promise<void> {
    return (this.busy ??= this.look().finally(() => (this.busy = undefined)))
  }

  // The person asks for the package although the connection is metered.
  download(): Promise<void> {
    if (!this.offer || !this.o.installer || this.step !== 'available') return Promise.resolve()
    this.metered = false
    return this.fetchOffer(this.offer)
  }

  // Resolves when nothing is being downloaded or got ready.
  async settled(): Promise<void> {
    await this.busy
    await this.fetching
  }

  // Whether the running version still has to show that it starts.
  onTrial(): boolean {
    return this.record.trial?.version === this.o.running
  }

  // The page of this start has come. A version on trial has started once it has
  // been there for a while.
  started(): void {
    this.failedStart = false
    if (!this.onTrial()) return
    this.unsure()
    this.sure = this.clock.setTimeout(() => this.keep(), periods.sure)
  }

  // This start has failed, or its engine has ended. true: for the second time, and
  // the app is to end with back().
  failed(): boolean {
    this.failedStart = true
    this.unsure()
    return failedTwice(this.record, this.o.running)
  }

  // Restart was pressed where the app says that it cannot start or has stopped: a
  // further start of this version, although the app itself has not ended.
  startedOver(): void {
    const { trial } = this.record
    if (!this.failedStart || trial?.version !== this.o.running) return
    this.failedStart = false
    trial.starts++
    this.save()
  }

  // Puts the version before back, which starts once the app has ended.
  back(): Promise<boolean> {
    this.stop.abort()
    this.clock.clearTimeout(this.timer)
    return goBack(this.o.folder, this.record, this.o.installer, this.o.log)
  }

  // The app ends, with nothing left to save. Resolves to whether something is
  // installed; the new version then starts by itself if restart says so, which is
  // asked at the last moment.
  async end(restart: () => boolean): Promise<boolean> {
    this.leave()
    const { prepared, record } = this
    const { installer } = this.o
    if (!prepared || !installer || compareVersions(prepared.offer.version, this.o.running) <= 0) return false
    try {
      this.putOnTrial(prepared)
      if (await installer.install(prepared.package, restart)) return true
    } catch (error) {
      this.log('the new version was not installed', error)
      if (ofVersion(error)) countFailure(record, prepared.offer.version)
    }
    delete record.trial
    this.save()
    return false
  }

  // The app ends without installing anything: the system is ending the session.
  leave(): void {
    this.stop.abort()
    this.clock.clearTimeout(this.timer)
    this.unsure()
    // Ended by a person before it was known whether this version starts.
    const { trial } = this.record
    if (trial?.version !== this.o.running || this.failedStart || trial.starts === 0) return
    trial.starts--
    this.save()
  }

  private putOnTrial({ offer, previous }: Prepared): void {
    this.record.trial = { version: offer.version, from: this.o.running, starts: 0, backs: 0, ...(previous ? { previous } : {}) }
    saveRecord(this.o.folder, this.record)
  }

  private unsure(): void {
    this.clock.clearTimeout(this.sure)
    this.sure = undefined
  }

  // The running version stays.
  private keep(): void {
    this.sure = undefined
    const { trial } = this.record
    // The next version may be on trial already.
    if (trial?.version !== this.o.running) return
    delete this.record.trial
    delete this.record.returnedFrom
    this.save()
    const { installer, folder } = this.o
    // Where nothing else has it, its package is kept for the next way back.
    if (installer?.byItself) {
      try {
        renameSync(this.fileOf(trial.version), join(folder, `running.${installer.extension}`))
      } catch {
        // Fetched again when it is needed.
      }
    }
    if (!this.getting) this.tidy()
    this.tell()
    if (!this.held) return
    this.held = false
    this.again(periods.first)
  }

  // Whether the running version is on trial and its way back still needed.
  private proving(): boolean {
    return this.onTrial() && (this.sure !== undefined || mayGoBack(this.record))
  }

  // Whether the package of the offer is on its way.
  private coming(): boolean {
    return this.getting !== null && !this.getting.stop.signal.aborted
  }

  private fileOf(version: string): string {
    return join(this.o.folder, `${version}.${this.o.installer!.extension}`)
  }

  // The number of the last list believed in this channel.
  private seen(): number {
    return this.record.serials[this.channel] ?? 0
  }

  // Deletes what no version needs any more.
  private tidy(keep?: string): void {
    const { folder, installer, running } = this.o
    const wanted = installer && this.list ? choose(this.list, running, this.o.target, this.record.left)?.version : undefined
    const names = ['state.json', listFile('stable'), listFile('beta'), ...(installer ? [`running.${installer.extension}.part`] : []), ...(installer?.byItself ? [`running.${installer.extension}`] : [])]
    for (const kept of [this.prepared?.package, this.prepared?.previous]) if (kept) names.push(basename(kept.file))
    for (const version of [wanted, keep]) if (version) names.push(`${version}.${installer!.extension}`, `${version}.${installer!.extension}.part`)
    try {
      for (const name of readdirSync(folder)) if (!names.includes(name)) rmSync(join(folder, name), { recursive: true, force: true })
      if (!this.prepared) installer?.forget()
    } catch (error) {
      this.log('could not tidy up', error)
    }
  }

  // From ours, and only when that has failed from the second. Said is what was wrong with
  // ours. An error of this computer would be the same there. failed: that of ours.
  private async fromEither<T>(stop: AbortSignal, get: (source: Source, failed?: unknown) => Promise<T>): Promise<T> {
    const { address, fetch, second } = this.o
    try {
      return await get({ fetch, list: `${address}/updates.json`, package: (_version, name) => `${address}/${name}` })
    } catch (error) {
      if (!second || stop.aborted || !ofSource(error)) throw error
      this.log('the first source failed', error)
      try {
        return await get({ fetch: second.fetch, list: `${second.address}/latest/download/updates-${this.channel}.json`, package: (version, name) => `${second.address}/download/v${version}/${name}` }, error)
      } catch (again) {
        if (!ofSource(again)) throw again
        this.log('the second source failed', again)
        throw error
      }
    }
  }

  private fetchFile(getting: Getting, version: string, want: Package, file: string, stop: AbortSignal, progress: (part: number) => void): Promise<void> {
    const now = (this.o.now ?? Date.now)()
    return this.fromEither(stop, async (source, failed) => {
      getting.away = failed instanceof Offline
      const which = [source.list, this.list?.serial, want.sha512].join(' ')
      if (Math.abs(now - (this.refused.get(which) ?? -Infinity)) < wrongFor) throw new Refused('the package was wrong here already and is not fetched again yet')
      try {
        await fetchPackage(source.fetch, source.package(version, want.name), want, file, stop, progress, Boolean(this.o.second))
      } catch (error) {
        if (error instanceof Refused) this.refused.set(which, now)
        throw error
      }
    }).finally(() => (getting.away = false))
  }

  private async look(): Promise<void> {
    const { folder, keys, running, target, installer } = this.o
    let ours = true
    if (this.stop.signal.aborted) return
    const before = this.step
    if (before !== 'downloading') this.to('checking')
    try {
      const { text, list } = await this.fromEither(this.stop.signal, async (source, failed) => {
        ours = !failed
        const text = await fetchList(source.fetch, source.list, this.stop.signal)
        const list = readList(text, keys, this.channel)
        if (list.serial < this.seen()) throw new Refused('the list is older than one seen before')
        return { text, list }
      })
      this.list = list
      writeSafely(join(folder, listFile(this.channel)), text)
      this.record.serials[this.channel] = list.serial
      this.record.checkedAt = (this.o.now ?? Date.now)()
      this.save()
      this.problem = null
      this.failures = 0
    } catch (error) {
      if (this.stop.signal.aborted) return
      this.failures++
      this.wrong(error)
      // A download may have ended meanwhile.
      this.to(this.coming() ? 'downloading' : before === 'available' ? 'available' : 'none')
      return this.again()
    }
    const offer = choose(this.list, running, target, this.record.left)
    if (!same(offer, this.offer)) this.packageFailures = 0
    this.offer = offer
    if (!same(offer, this.getting?.offer)) this.getting?.stop.abort()
    const { prepared } = this
    if (prepared && !same(offer, prepared.offer) && !installer?.byItself && !this.list.releases.some((r) => r.version === prepared.offer.version)) {
      // It was taken out.
      this.prepared = null
      installer?.forget()
    }
    this.again()
    this.held = false
    if (!offer || same(offer, prepared?.offer)) return this.to('none')
    if (!installer) return this.to('available')
    if (this.coming()) {
      if (!ours || !this.getting!.away) return this.to('downloading')
      // Ours is there again: it goes on from there.
      this.getting!.stop.abort()
      return void this.fetchOffer(offer)
    }
    this.held = this.proving()
    if (this.held) return this.to('none')
    this.to('checking')
    const there = await isWhole({ file: this.fileOf(offer.version), sha512: offer.package.sha512 })
    this.metered = !there && (await this.o.metered().catch(() => false))
    if (this.metered) return this.to('available')
    void this.fetchOffer(offer)
  }

  // One at a time: another one waits until the one before has stopped.
  private fetchOffer(offer: Offer): Promise<void> {
    if (this.fetching && this.coming() && same(offer, this.getting?.offer)) return this.fetching
    this.getting?.stop.abort()
    const getting: Getting = { offer, stop: new AbortController(), away: false }
    this.getting = getting
    this.progress = 0
    this.to('downloading')
    const before = this.fetching ?? Promise.resolve()
    const run = before
      .then(() => this.get(getting))
      .finally(() => {
        this.over(getting)
        if (this.fetching === run) this.fetching = undefined
      })
    return (this.fetching = run)
  }

  private over(getting: Getting): void {
    if (this.getting === getting) this.getting = null
  }

  private async get(getting: Getting): Promise<void> {
    const { offer } = getting
    // The app ends, or the list offers something else by now.
    const stop = AbortSignal.any([this.stop.signal, getting.stop.signal])
    if (stop.aborted) return
    const installer = this.o.installer!
    try {
      const file = this.fileOf(offer.version)
      this.tidy(offer.version)
      await this.fetchFile(getting, offer.version, offer.package, file, stop, (part) => this.advance(part))
      const next: Kept = { file, sha512: offer.package.sha512 }
      const previous = await this.wayBack(getting, installer, stop)
      if (stop.aborted) return
      // It may be installed from here on without a word.
      const prepared: Prepared = { offer, package: next, ...(previous ? { previous } : {}) }
      // Its place beside the app is taken over.
      this.prepared = null
      try {
        if (installer.byItself) this.putOnTrial(prepared)
        await installer.prepare(next)
      } catch (error) {
        if (installer.byItself) delete this.record.trial
        // A trial that had no room cannot always say so.
        const full = ofVersion(error) && (await this.room()) < offer.package.size
        if (ofVersion(error) && !full && !stop.aborted) countFailure(this.record, offer.version, maxTrials)
        this.save()
        throw full ? noRoom() : error
      }
      if (this.stop.signal.aborted) return
      // What the system has already is installed in any case.
      if (stop.aborted && !installer.byItself) return installer.forget()
      this.prepared = prepared
      this.packageFailures = 0
      if (stop.aborted) return this.tell()
      this.over(getting)
      this.problem = null
      this.again()
      this.to('none')
    } catch (error) {
      if (stop.aborted) return
      this.over(getting)
      this.packageFailures++
      this.wrong(error)
      this.to('none')
      this.again()
    }
  }

  // The package of the running version, for when the new one does not start.
  private async wayBack(getting: Getting, installer: Installer, stop: AbortSignal): Promise<Kept | undefined> {
    const { folder, running, target } = this.o
    if (installer.fromItself) {
      const file = await installer.current(folder)
      return file ? { file, sha512: await hashFile(file) } : undefined
    }
    const own = packageOf(this.list?.releases.find((r) => r.version === running), { ...target, system: '999' })
    if (!own) return undefined
    const file = join(folder, `running.${installer.extension}`)
    if (!(await isWhole({ file, sha512: own.sha512 }))) {
      await installer.current(folder)
      await this.fetchFile(getting, running, own, file, stop, () => {})
    }
    return { file, sha512: own.sha512 }
  }

  private room(): Promise<number> {
    return (this.o.room ?? freeBytes)(this.o.folder).catch(() => Infinity)
  }

  private advance(part: number): void {
    const rounded = Math.floor(part * 100) / 100
    if (rounded === this.progress) return
    this.progress = rounded
    this.tell()
  }

  private wrong(error: unknown): void {
    const code = (error as NodeJS.ErrnoException).code
    this.problem = error instanceof Refused ? 'refused' : error instanceof Offline ? 'offline' : code === 'ENOSPC' || code === 'EDQUOT' ? 'space' : 'failed'
    this.log('no update', error)
  }

  // The next look, sooner after a failure.
  private again(ms?: number): void {
    const failed = Math.max(this.failures, this.packageFailures)
    ms ??= failed > 0 ? Math.min(periods.retry * 2 ** (failed - 1), periods.usual) : periods.usual
    this.clock.clearTimeout(this.timer)
    if (this.stop.signal.aborted) return
    this.timer = this.clock.setTimeout(() => void this.check(), ms)
  }

  private to(step: Updates['step']): void {
    this.step = step
    this.tell()
  }

  private tell(): void {
    const state = this.state()
    const text = JSON.stringify(state)
    if (text === this.told || this.stop.signal.aborted) return
    this.told = text
    this.o.changed(state)
  }

  private save(): void {
    try {
      saveRecord(this.o.folder, this.record)
    } catch (error) {
      this.log('could not save the state of updates', error)
    }
  }

  private log(what: string, error: unknown): void {
    this.o.log?.(`${what}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// Brings the version before back; the app is to end then. Every try is counted,
// and saved first, so that a way back that does not work is not tried for ever:
// also when the app cannot replace itself (no installer).
export async function goBack(folder: string, record: UpdateRecord, installer: Installer | null, log?: (message: string) => void): Promise<boolean> {
  const { trial } = record
  if (!trial?.previous) return false
  try {
    trial.backs++
    saveRecord(folder, record)
    if (installer && (await isWhole(trial.previous)) && (await installer.back(trial.previous))) return true
  } catch (error) {
    log?.(`the version before could not be brought back: ${error instanceof Error ? error.message : String(error)}`)
  }
  return false
}
