// How the last notice of the system went, for the settings to say (apps.md
// §7.2, "Notices"). It is this computer's, so it stays over a sign-out.
import { readFileSync } from 'node:fs'
import { writeWhole } from './wholeFile.ts'

export type State = 'on' | 'off' | 'unknown'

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

  constructor(host: NoticeStateHost) {
    this.host = host
    this.last = read(host.file)
  }

  state(): State {
    return this.host.supported() ? this.last : 'off'
  }

  // shown: the system said that it showed one, else that it could not.
  took(shown: boolean): void {
    // On Linux 'shown' only says that the desktop's service took it, also where
    // it shows nothing of the app.
    const next: State = !shown ? 'off' : this.host.platform === 'linux' ? 'unknown' : 'on'
    if (next === this.last) return
    const before = this.state()
    this.last = next
    try {
      writeWhole(this.host.file, JSON.stringify({ v: 1, state: next }))
    } catch {
      // Known until the app ends.
    }
    if (this.state() !== before) this.host.changed(this.state())
  }
}

function read(file: string): State {
  try {
    const { v, state } = JSON.parse(readFileSync(file, 'utf8'))
    return v === 1 && (state === 'on' || state === 'off') ? state : 'unknown'
  } catch {
    return 'unknown'
  }
}
