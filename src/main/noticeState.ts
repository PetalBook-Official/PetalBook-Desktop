// How the last notice of the system went, for the settings to say (apps.md
// §7.2, "Notices"). It is this computer's, so it stays over a sign-out.
import { readFileSync } from 'node:fs'
import { writeWhole } from './wholeFile.ts'

export type State = 'on' | 'off' | 'unknown'

// Without 'failed' for so long, a notice of Windows was shown.
const settled = 2000

export interface NoticeStateHost {
  file: string
  platform: NodeJS.Platform
  // The system has notices at all.
  supported(): boolean
  // Only when it is another than before.
  changed(state: State): void
}

export class NoticeState {
  private readonly host: NoticeStateHost
  private last: State
  // While nothing is known: one has failed (macOS).
  private failed: boolean
  private saved = true
  // Windows says 'show' as soon as it has taken a notice, and 'failed' only then.
  private waiting: NodeJS.Timeout | undefined

  constructor(host: NoticeStateHost) {
    this.host = host
    const kept = read(host.file)
    this.last = kept.state
    this.failed = kept.failed
  }

  state(): State {
    return this.host.supported() ? this.last : 'off'
  }

  // shown: the system said that it showed one, else that it could not.
  took(shown: boolean): void {
    clearTimeout(this.waiting)
    if (shown && this.host.platform === 'win32') this.waiting = setTimeout(() => this.keep(true), settled).unref()
    else this.keep(shown)
  }

  private keep(shown: boolean): void {
    // On Linux 'shown' only says that the desktop's service took it, also where
    // it shows nothing of the app.
    const taken: State = this.host.platform === 'linux' ? 'unknown' : 'on'
    // The first notice makes macOS ask the person, and may fail while they are asked.
    const first = !shown && this.host.platform === 'darwin' && this.last === 'unknown' && !this.failed
    const next: State = shown ? taken : first ? 'unknown' : 'off'
    if (next === this.last && !first && this.saved) return
    this.set(next, first)
  }

  // The app came to the front: the person may have been to the system's settings,
  // which the app cannot read, so off is not known any more.
  cameBack(): void {
    if (this.last === 'off') this.set('unknown', true)
  }

  // failed: of an unknown one, see above.
  private set(next: State, failed: boolean): void {
    const before = this.state()
    this.last = next
    this.failed = failed
    try {
      writeWhole(this.host.file, JSON.stringify({ v: 1, state: next, ...(failed ? { failed: true } : {}) }))
      this.saved = true
    } catch {
      // Known until the app ends, and written at the next notice.
      this.saved = false
    }
    if (this.state() !== before) this.host.changed(this.state())
  }
}

function read(file: string): { state: State; failed: boolean } {
  try {
    const { v, state, failed } = JSON.parse(readFileSync(file, 'utf8'))
    if (v === 1 && (state === 'on' || state === 'off')) return { state, failed: false }
    return { state: 'unknown', failed: v === 1 && failed === true }
  } catch {
    return { state: 'unknown', failed: false }
  }
}
