// What the page is told of updates (docs/updates.md).
export interface UpdateState {
  // self: the app updates itself. tell: it only says that there is a version.
  // off: this build has no updater.
  mode: 'self' | 'tell' | 'off'
  step: 'none' | 'checking' | 'available' | 'downloading' | 'ready'
  version: string
  next: string | null
  progress: number | null
  checkedAt: number | null
  problem: 'offline' | 'refused' | 'space' | 'failed' | null
  metered: boolean
  returnedFrom: string | null
}
