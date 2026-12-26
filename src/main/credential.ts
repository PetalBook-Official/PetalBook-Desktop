// The app's own sign-in, as the device keeps it (Core's native-sign-in.md §5.6
// and §12.3). One file, so that each step is there whole or not at all.
//
// The refresh token is there only as the system's key store has locked it.
// Without a real key store (Linux with no Secret Service or KWallet) it is in
// memory alone and ends with the app: the person signs in at each start. Who
// they are is kept all the same, so that what this device holds of theirs can be
// opened without them.
import { readFileSync, rmSync } from 'node:fs'
import { digestOf, type Ending, type Keys, type Sealed, type Secret } from './signOut.ts'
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
}

const nothing: Held = { device: null, user: null, refresh: null, ended: null, former: null, replaced: [] }

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((one) => typeof one === 'string')
const sealed = (v: unknown): Sealed | null => {
  const { locked, of } = (v ?? {}) as Partial<Sealed>
  return typeof locked === 'string' && typeof of === 'string' ? { locked, of } : null
}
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

  constructor(host: Credential['host']) {
    this.host = host
    this.load()
  }

  get held(): Readonly<Held> {
    return this.now
  }

  get isKept(): boolean {
    return this.lasts
  }

  // null: there is none, or the key store does not open it now. It may later,
  // so nothing follows from that but that nobody can be signed in with it.
  refresh(): string | null {
    const { refresh } = this.now
    if (refresh === null || 'value' in refresh) return refresh?.value ?? null
    try {
      const value = this.host.keys.unlock(refresh.locked)
      this.now = { ...this.now, refresh: { value } }
      return value
    } catch {
      this.host.log('could not open the sign-in of this device', 'the key store refused')
      return null
    }
  }

  // Throws when it is not on the disk; all is then as it was.
  change(change: Partial<Held>): void {
    const next = { ...this.now, ...change }
    const { refresh, replaced, ...rest } = next
    const locked = refresh && this.lock(refresh)
    const kept = replaced.flatMap(({ cookie, ...secret }) => {
      const one = this.lock(secret)
      return one ? [{ ...(cookie === undefined ? {} : { cookie }), ...one }] : []
    })
    writeWhole(this.host.file, JSON.stringify({ v: 1, ...rest, refresh: locked, replaced: kept }))
    this.now = next
    this.lasts = !refresh || locked !== null
  }

  // Nobody is signed in any more. Without room for the new file the old one
  // goes, rather than sign somebody in at the next start.
  drop(): void {
    const left = { ...nothing, device: this.now.device, replaced: this.now.replaced }
    try {
      this.change(left)
    } catch (error) {
      this.host.log('could not write that nobody is signed in', error)
      this.now = left
      try {
        rmSync(this.host.file, { force: true })
      } catch (again) {
        this.host.log('could not remove the sign-in of this device', again)
      }
    }
  }

  private lock(secret: Secret): Sealed | null {
    if ('locked' in secret) return { locked: secret.locked, of: secret.of }
    try {
      const locked = this.host.keys.lock(secret.value)
      return locked === null ? null : { locked, of: digestOf(secret) }
    } catch {
      this.host.log('could not lock the sign-in of this device', 'the key store refused')
      return null
    }
  }

  private load(): void {
    let value: Record<string, unknown> | null = null
    try {
      value = JSON.parse(readFileSync(this.host.file, 'utf8')) as Record<string, unknown> | null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.host.log('could not read the sign-in of this device', (error as NodeJS.ErrnoException).code)
      return
    }
    if (value?.['v'] !== 1) return
    const replaced = (Array.isArray(value['replaced']) ? (value['replaced'] as unknown[]) : []).flatMap((one) => {
      const secret = sealed(one)
      const cookie = text((one as { cookie?: unknown } | null)?.cookie)
      return secret ? [{ ...secret, ...(cookie === null ? {} : { cookie }) }] : []
    })
    this.now = { device: text(value['device']), user: text(value['user']), refresh: sealed(value['refresh']), ended: endOf(value['ended']), former: text(value['former']), replaced }
  }
}
