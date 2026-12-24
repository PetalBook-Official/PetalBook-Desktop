// The updater (docs/updates.md): looks for a version, fetches it, gets it ready
// and installs it when the app ends. It knows nothing of Electron.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { UpdateState } from '../../shared/updates.ts'
import type { Clock } from '../engine.ts'
import { type Fetch, fetchList, fetchPackage, Offline } from './fetch.ts'
import { type Installer, NotNow } from './install.ts'
import { choose, compareVersions, type List, type Offer, packageOf, readList, Refused, type Target } from './list.ts'
import { countFailure, failedTwice, hashFile, isWhole, type Kept, loadRecord, saveRecord, type UpdateRecord, writeSafely } from './state.ts'

const minute = 60_000
export const periods = { first: minute / 2, usual: 240 * minute, retry: 10 * minute, sure: 10_000 }
// Trial starts that failed before a version is left out.
const maxTrials = 2

export interface UpdatesOptions {
  folder: string
  running: string
  target: Target
  address: string
  keys: string[]
  fetch: Fetch
  // null: the app only tells.
  installer: Installer | null
  metered: () => Promise<boolean>
  changed: (state: UpdateState) => void
  clock?: Clock
  now?: () => number
  log?: (message: string) => void
}

interface Prepared {
  offer: Offer
  package: Kept
  previous?: Kept
}

const realClock: Clock = {
  setTimeout: (run, ms) => setTimeout(run, ms).unref(),
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
}

export class Updates {
  private readonly o: UpdatesOptions
  private readonly clock: Clock
  private readonly record: UpdateRecord
  private readonly stop = new AbortController()
  private list: List | null = null
  private offer: Offer | null = null
  private prepared: Prepared | null = null
  private busy: Promise<void> | undefined
  private fetching: Promise<void> | undefined
  private step: 'none' | 'checking' | 'available' | 'downloading' = 'none'
  private progress: number | null = null
  private problem: UpdateState['problem'] = null
  private metered = false
  private timer: unknown
  private sure: unknown
  private failures = 0
  private told = ''
  private failedStart = false

  constructor(options: UpdatesOptions) {
    this.o = options
    this.clock = options.clock ?? realClock
    mkdirSync(options.folder, { recursive: true, mode: 0o700 })
    this.record = loadRecord(options.folder)
    try {
      this.list = readList(readFileSync(join(options.folder, 'list.json'), 'utf8'), options.keys)
    } catch {
      // None yet, or of another key: the next look brings one.
    }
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
    if (!this.offer || !this.o.installer || this.step === 'checking') return Promise.resolve()
    this.metered = false
    return this.fetchOffer(this.offer)
  }

  // Resolves when nothing is being downloaded or got ready.
  async settled(): Promise<void> {
    await this.busy
    await this.fetching
  }

  // The page of this start has come. A version on trial has started once it has
  // been there for a while.
  started(): void {
    this.failedStart = false
    if (this.record.trial?.version !== this.o.running) return
    this.clock.clearTimeout(this.sure)
    this.sure = this.clock.setTimeout(() => this.keep(), periods.sure)
  }

  // This start has failed. true: for the second time, and the app is to end with
  // back().
  failed(): boolean {
    this.failedStart = true
    this.clock.clearTimeout(this.sure)
    return failedTwice(this.record, this.o.running)
  }

  // Puts the version before back, which starts once the app has ended.
  back(): Promise<boolean> {
    this.stop.abort()
    this.clock.clearTimeout(this.timer)
    return goBack(this.o.folder, this.record, this.o.installer, this.o.log)
  }

  // The app ends, with nothing left to save. Resolves to whether something is
  // installed; with restart, the new version then starts by itself.
  async end(restart: boolean): Promise<boolean> {
    this.leave()
    const { prepared, record } = this
    const { installer } = this.o
    if (!prepared || !installer || compareVersions(prepared.offer.version, this.o.running) <= 0) return false
    try {
      this.putOnTrial(prepared)
      if (await installer.install(prepared.package, restart)) return true
    } catch (error) {
      this.log('the new version was not installed', error)
    }
    delete record.trial
    countFailure(record, prepared.offer.version)
    this.save()
    return false
  }

  // The app ends without installing anything: the system is ending the session.
  leave(): void {
    this.stop.abort()
    this.clock.clearTimeout(this.timer)
    this.clock.clearTimeout(this.sure)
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

  // The running version stays.
  private keep(): void {
    const { trial } = this.record
    delete this.record.trial
    delete this.record.returnedFrom
    this.save()
    const { installer, folder } = this.o
    // Where nothing else has it, its package is kept for the next way back.
    if (installer?.byItself && trial) {
      try {
        renameSync(this.fileOf(trial.version), join(folder, `running.${installer.extension}`))
      } catch {
        // Fetched again when it is needed.
      }
    }
    this.tidy()
    this.tell()
  }

  private fileOf(version: string): string {
    return join(this.o.folder, `${version}.${this.o.installer!.extension}`)
  }

  // Deletes what no version needs any more.
  private tidy(keep?: string): void {
    const { folder, installer, running } = this.o
    const wanted = installer && this.list ? choose(this.list, running, this.o.target, this.record.left)?.version : undefined
    const names = ['state.json', 'list.json', ...(installer ? [`running.${installer.extension}.part`] : []), ...(installer?.byItself ? [`running.${installer.extension}`] : [])]
    for (const kept of [this.prepared?.package, this.prepared?.previous]) if (kept) names.push(basename(kept.file))
    for (const version of [wanted, keep]) if (version) names.push(`${version}.${installer!.extension}`, `${version}.${installer!.extension}.part`)
    try {
      for (const name of readdirSync(folder)) if (!names.includes(name)) rmSync(join(folder, name), { recursive: true, force: true })
      if (!this.prepared) installer?.forget()
    } catch (error) {
      this.log('could not tidy up', error)
    }
  }

  private async look(): Promise<void> {
    const { folder, keys, address, running, target, installer } = this.o
    if (this.stop.signal.aborted) return
    const before = this.step
    if (before !== 'downloading') this.to('checking')
    try {
      const text = await fetchList(this.o.fetch, `${address}/updates.json`, this.stop.signal)
      const list = readList(text, keys)
      if (list.serial < this.record.serial) throw new Refused('the list is older than one seen before')
      this.list = list
      writeSafely(join(folder, 'list.json'), text)
      this.record.serial = list.serial
      this.record.checkedAt = (this.o.now ?? Date.now)()
      this.save()
      this.problem = null
      this.failures = 0
    } catch (error) {
      if (this.stop.signal.aborted) return
      this.wrong(error)
      this.to(before === 'checking' ? 'none' : before)
      return this.again()
    }
    this.offer = choose(this.list, running, target, this.record.left)
    const { prepared, offer } = this
    if (prepared && !this.sameAsReady(offer) && !installer?.byItself && !this.list.releases.some((r) => r.version === prepared.offer.version)) {
      // It was taken out.
      this.prepared = null
      installer?.forget()
    }
    this.again()
    if (!offer || this.sameAsReady(offer)) return this.to('none')
    if (!installer) return this.to('available')
    if (this.fetching) return this.to('downloading')
    if (this.record.trial?.version === running) {
      // The way back of the running version is still needed.
      this.again(minute)
      return this.to('none')
    }
    const there = await isWhole({ file: this.fileOf(offer.version), sha512: offer.package.sha512 })
    this.metered = !there && (await this.o.metered().catch(() => false))
    if (this.metered) return this.to('available')
    void this.fetchOffer(offer)
  }

  private sameAsReady(offer: Offer | null): boolean {
    return offer !== null && this.prepared?.offer.version === offer.version && this.prepared.package.sha512 === offer.package.sha512
  }

  private fetchOffer(offer: Offer): Promise<void> {
    return (this.fetching ??= this.get(offer).finally(() => (this.fetching = undefined)))
  }

  private async get(offer: Offer): Promise<void> {
    const { address, fetch } = this.o
    const installer = this.o.installer!
    const stop = this.stop.signal
    this.progress = 0
    this.to('downloading')
    try {
      const file = this.fileOf(offer.version)
      this.tidy(offer.version)
      await fetchPackage(fetch, `${address}/${offer.package.name}`, offer.package, file, stop, (part) => this.advance(part))
      const next: Kept = { file, sha512: offer.package.sha512 }
      const previous = await this.wayBack(installer, stop)
      if (stop.aborted) return
      // It may be installed from here on without a word.
      const prepared: Prepared = { offer, package: next, ...(previous ? { previous } : {}) }
      if (installer.byItself) this.putOnTrial(prepared)
      // Its place beside the app is taken over.
      this.prepared = null
      try {
        await installer.prepare(next)
      } catch (error) {
        if (installer.byItself) delete this.record.trial
        if (!(error instanceof NotNow) && !stop.aborted) countFailure(this.record, offer.version, maxTrials)
        this.save()
        throw error
      }
      if (stop.aborted) return
      this.prepared = prepared
      this.problem = null
      this.failures = 0
      this.to('none')
    } catch (error) {
      if (stop.aborted) return
      this.wrong(error)
      this.to('none')
      this.again()
    }
  }

  // The package of the running version, for when the new one does not start.
  private async wayBack(installer: Installer, stop: AbortSignal): Promise<Kept | undefined> {
    const { folder, running, target, address, fetch } = this.o
    if (installer.fromItself) {
      const file = await installer.current(folder)
      return file ? { file, sha512: await hashFile(file) } : undefined
    }
    const own = packageOf(this.list?.releases.find((r) => r.version === running), { ...target, system: '999' })
    if (!own) return undefined
    const file = join(folder, `running.${installer.extension}`)
    if (!(await isWhole({ file, sha512: own.sha512 }))) {
      await installer.current(folder)
      await fetchPackage(fetch, `${address}/${own.name}`, own, file, stop, () => {})
    }
    return { file, sha512: own.sha512 }
  }

  private advance(part: number): void {
    const rounded = Math.floor(part * 100) / 100
    if (rounded === this.progress) return
    this.progress = rounded
    this.tell()
  }

  private wrong(error: unknown): void {
    this.failures++
    const code = (error as NodeJS.ErrnoException).code
    this.problem = error instanceof Refused ? 'refused' : error instanceof Offline ? 'offline' : code === 'ENOSPC' || code === 'EDQUOT' ? 'space' : 'failed'
    this.log('no update', error)
  }

  // The next look, sooner after a failure.
  private again(ms = this.failures > 0 ? Math.min(periods.retry * 2 ** (this.failures - 1), periods.usual) : periods.usual): void {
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

// Brings the version before back; the app is to end then. The record is saved
// first, so that a way back that does not work is not tried for ever.
export async function goBack(folder: string, record: UpdateRecord, installer: Installer | null, log?: (message: string) => void): Promise<boolean> {
  const { trial } = record
  if (!installer || !trial?.previous) return false
  try {
    trial.backs++
    saveRecord(folder, record)
    if ((await isWhole(trial.previous)) && (await installer.back(trial.previous))) return true
  } catch (error) {
    log?.(`the version before could not be brought back: ${error instanceof Error ? error.message : String(error)}`)
  }
  return false
}
