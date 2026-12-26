// The app's own sign-in, as the device keeps it (Core's native-sign-in.md §5.6
// and §12.3). One file, so that each step is there whole or not at all.
//
// The refresh token is there only as the system's key store has locked it.
// Without a real key store (Linux with no Secret Service or KWallet) it is in
// memory alone and ends with the app: the person signs in at each start. Who
// they are is kept all the same, so that what this device holds of theirs can be
// opened without them.
import { readFileSync, renameSync, rmSync } from 'node:fs'
import { digestOf, type Ending, type Keys, type Sealed, type Secret, Shut } from './signOut.ts'
import { writeWhole } from './wholeFile.ts'

// How the server ended the sign-in: its reason, and what is to become of the
// copies on this device. Only the engine acts on it.
export interface End {
  reason: string
  copies?: string
  remove?: string[]
}

export interface Held {
  // The id the server has for this device. Kept after a sign-out: the server
  // then knows the device again.
  device: string | null
  // Whose sign-in it is, or was when the server ended it. null after a sign-out,
  // and until the server has said it.
  user: string | null
  refresh: Secret | null
  // The last sign-in here is over by the server's word.
  ended: End | null
  // Whose downloads and pages the shell may still have, though somebody else
  // signed in: an id, or '' when it is not known.
  former: string | null
  // Sign-ins that another one has taken the place of, until they are noted to be
  // ended (Endings).
  replaced: Ending[]
  // Whose kept spaces there may be on this device, by their ids: from before
  // the engine first opens until they are known to be gone (accountEngine.ts).
  copies: string[]
  // Of whom also what no server has was given up and is still to be deleted.
  givenUp: string[]
  // A sign-out that was asked for, from before the engine is told until nobody is
  // signed in any more, or it came to nothing.
  leaving: { keep: boolean; discard: boolean } | null
}

const nothing: Held = { device: null, user: null, refresh: null, ended: null, former: null, replaced: [], copies: [], givenUp: [], leaving: null }

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((one) => typeof one === 'string')
const ids = (v: unknown): string[] => (strings(v) ? v : [])
const sealed = (v: unknown): Sealed | null => {
  const { locked, of } = (v ?? {}) as Partial<Sealed>
  return typeof locked === 'string' && typeof of === 'string' ? { locked, of } : null
}
const leavingOf = (v: unknown): Held['leaving'] => {
  const { keep, discard } = (v ?? {}) as Partial<NonNullable<Held['leaving']>>
  return typeof keep === 'boolean' && typeof discard === 'boolean' ? { keep, discard } : null
}
const both = (a: string[], b: string[]) => [...new Set([...a, ...b])]
const endOf = (v: unknown): End | null => {
  const { reason, copies, remove } = (v ?? {}) as Partial<End>
  if (typeof reason !== 'string') return null
  return { reason, ...(typeof copies === 'string' ? { copies } : {}), ...(strings(remove) ? { remove } : {}) }
}

export class Credential {
  private readonly host: { file: string; keys: Keys; log(what: string, error: unknown): void }
  private now: Held = nothing
  // Whether the token outlives the app.
  private lasts = true
  // There is a file, and it cannot be read now (its rights, a virus scanner).
  private unread = false

  constructor(host: Credential['host']) {
    this.host = host
    this.load()
  }

  get held(): Readonly<Held> {
    if (this.unread) this.load()
    return this.now
  }

  // false: what is held here cannot be said now, which is not "nobody".
  get isRead(): boolean {
    if (this.unread) this.load()
    return !this.unread
  }

  get isKept(): boolean {
    return this.lasts
  }

  // null: there is none, or one that can never be opened again. Throws Shut when
  // it cannot be read now: nothing follows from that.
  refresh(): string | null {
    const { refresh } = this.held
    if (this.unread) throw new Shut()
    if (refresh === null || 'value' in refresh) return refresh?.value ?? null
    try {
      const value = this.host.keys.unlock(refresh.locked)
      this.now = { ...this.now, refresh: { value } }
      return value
    } catch (error) {
      this.host.log('could not open the sign-in of this device', error instanceof Shut ? 'the key store is shut' : 'the key store refused')
      if (error instanceof Shut) throw error
      return null
    }
  }

  // Throws when it is not on the disk; all is then as it was. A file that cannot
  // be read is set aside for it, until it can be.
  change(change: Partial<Held>): void {
    const next = { ...this.held, ...change }
    const { refresh, replaced, ...rest } = next
    const locked = refresh && this.lock(refresh)
    const kept = replaced.flatMap(({ cookie, ...secret }) => {
      const one = this.lock(secret)
      return one ? [{ ...(cookie === undefined ? {} : { cookie }), ...one }] : []
    })
    const aside = this.unread
    if (aside) renameSync(this.host.file, this.aside)
    try {
      writeWhole(this.host.file, JSON.stringify({ v: 1, ...rest, refresh: locked, replaced: kept }))
    } catch (error) {
      if (aside) renameSync(this.aside, this.host.file)
      throw error
    }
    this.unread = false
    this.now = next
    this.lasts = !refresh || locked !== null
  }

  // Nobody is signed in any more. Without room for the new file the old one
  // goes, rather than sign somebody in at the next start.
  drop(): void {
    const { device, replaced, copies, givenUp } = this.held
    const left = { ...nothing, device, replaced, copies, givenUp }
    try {
      this.change(left)
    } catch (error) {
      this.host.log('could not write that nobody is signed in', error)
      this.now = left
      try {
        if (this.unread) renameSync(this.host.file, this.aside)
        else rmSync(this.host.file, { force: true })
        this.unread = false
      } catch (again) {
        this.host.log('could not remove the sign-in of this device', again)
      }
    }
  }

  private lock(secret: Secret): Sealed | null {
    if ('locked' in secret) return { locked: secret.locked, of: secret.of }
    const locked = this.host.keys.lock(secret.value)
    return locked === null ? null : { locked, of: digestOf(secret) }
  }

  private get aside(): string {
    return `${this.host.file}.unread`
  }

  private load(): void {
    const held = this.read(this.host.file)
    this.unread = held === 'unread'
    if (held === 'unread') return
    this.now = held ?? nothing
    // Whose place another sign-in, or a sign-out, has taken meanwhile: it is over,
    // and the server is to hear of it. What it says of kept spaces still holds.
    const before = this.read(this.aside)
    if (before === null || before === 'unread') return
    const same = before.device !== null && before.device === this.now.device && this.now.refresh !== null
    try {
      this.change({
        replaced: [...this.now.replaced, ...(before.refresh && !same ? [before.refresh] : []), ...before.replaced],
        copies: both(this.now.copies, before.copies),
        // Not of somebody who is here again: they have written since.
        givenUp: both(this.now.givenUp, before.givenUp.filter((one) => one !== this.now.user)),
      })
      rmSync(this.aside, { force: true })
    } catch (error) {
      this.host.log('could not write the sign-in of this device', error)
    }
  }

  // null: there is no such file.
  private read(file: string): Held | null | 'unread' {
    let json: string
    try {
      json = readFileSync(file, 'utf8')
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT') return null
      this.host.log('could not read the sign-in of this device', code)
      return 'unread'
    }
    let value: Record<string, unknown> | null = null
    try {
      value = JSON.parse(json) as Record<string, unknown> | null
    } catch {
      this.host.log('could not read the sign-in of this device', 'it is damaged')
    }
    if (value?.['v'] !== 1) return nothing
    const replaced = (Array.isArray(value['replaced']) ? (value['replaced'] as unknown[]) : []).flatMap((one) => {
      const secret = sealed(one)
      const cookie = text((one as { cookie?: unknown } | null)?.cookie)
      return secret ? [{ ...secret, ...(cookie === null ? {} : { cookie }) }] : []
    })
    return { device: text(value['device']), user: text(value['user']), refresh: sealed(value['refresh']), ended: endOf(value['ended']), former: text(value['former']), replaced, copies: ids(value['copies']), givenUp: ids(value['givenUp']), leaving: leavingOf(value['leaving']) }
  }
}
