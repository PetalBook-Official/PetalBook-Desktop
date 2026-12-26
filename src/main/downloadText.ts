// What a download is, and the words and the icon that tell it.
import type { List, ListWords, Row, RowAction } from '../shared/downloads.ts'
import type { Lang, Strings } from './strings.ts'

// Why one cannot go on: asked for again it may work, the app's disk is full, the
// chosen place took nothing, or the app's own folder cannot be used.
export type Failure = 'again' | 'space' | 'save' | 'folder'

export interface Entry {
  id: string
  // The final name, as chosen.
  name: string
  state: Row['state']
  received: number
  // 0 while it is not known.
  total: number
  // Bytes a second, from a Rate; null while no time can be told.
  speed: number | null
  // It could not be continued and began again.
  restarted: boolean
  // Set with the state 'failed'.
  failure: Failure | null
  // Of a finished one: mayOpen said so.
  openable: boolean
  // Of a finished one, what a press found: it is not there; it has changed into
  // what may not be opened; the system did not open it.
  problem: 'missing' | 'changed' | 'system' | null
  // The state in which Resume was pressed while the local engine was down.
  engineStopped?: Row['state'] | null
}

// Puts values into the {places} of a text.
export function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (place, key: string) => String(values[key] ?? place))
}

export function sizeText(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  // By what would be shown: not "1000 KB".
  while (Math.round(value) >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit++
  }
  const tenths = unit > 0 && Math.round(value * 10) < 100
  return `${tenths ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

export function leftText(seconds: number, s: Strings): string {
  const whole = Math.max(1, Math.ceil(seconds))
  if (whole < 60) return fill(s.downloadSecondsLeft, { n: whole })
  const minutes = Math.round(whole / 60)
  if (minutes < 60) return fill(s.downloadMinutesLeft, { n: minutes })
  return fill(s.downloadHoursLeft, { n: Math.round(whole / 3600) })
}

const span = 5_000
const enough = 2_000

// The average speed of the last few seconds. One for each download, reset when
// it stops, so that the standing still is not counted.
export class Rate {
  private samples: { at: number; received: number }[] = []

  // at in ms. Returns bytes a second; null before there is enough to go by.
  add(at: number, received: number): number | null {
    // Began again from the start.
    if (received < (this.samples.at(-1)?.received ?? 0)) this.reset()
    this.samples.push({ at, received })
    // One sample from before the span stays, to measure from.
    while (this.samples.length > 1 && this.samples[1]!.at <= at - span) this.samples.shift()
    const first = this.samples[0]!
    const time = at - first.at
    return time >= enough && received > first.received ? ((received - first.received) * 1000) / time : null
  }

  reset(): void {
    this.samples = []
  }
}

export function unfinished(state: Entry['state']): boolean {
  return state !== 'done' && state !== 'failed'
}

function amounts(e: Entry, s: Strings): string {
  return e.total > 0 ? fill(s.downloadOf, { a: sizeText(e.received), b: sizeText(e.total) }) : fill(s.downloadSoFar, { a: sizeText(e.received) })
}

function lineOf(e: Entry, s: Strings): string {
  switch (e.state) {
    case 'running':
      return e.speed && e.total > e.received ? `${amounts(e, s)} · ${leftText((e.total - e.received) / e.speed, s)}` : amounts(e, s)
    case 'paused':
      return `${s.downloadPaused} · ${amounts(e, s)}`
    case 'waiting':
      return `${s.downloadWaiting} · ${amounts(e, s)}`
    case 'disconnected':
      return e.received > 0 ? s.downloadLost : s.downloadLostAll
    case 'saving':
      return s.downloadSaving
    case 'done':
      if (e.problem) return { missing: s.downloadMissing, changed: s.downloadChanged, system: s.downloadNotOpened }[e.problem]
      return `${s.downloadDone} · ${sizeText(e.received)}`
    case 'failed':
      return { again: s.downloadAgain, space: s.downloadNoSpace, save: s.downloadNotSaved, folder: s.downloadNoFolder }[e.failure ?? 'again']
  }
}

function actionsOf(e: Entry): RowAction[] {
  switch (e.state) {
    case 'running':
    case 'waiting':
      return ['pause', 'cancel']
    case 'paused':
    case 'disconnected':
      return ['resume', 'cancel']
    case 'saving':
      return ['cancel']
    case 'done':
      return e.openable ? ['open', 'show', 'remove'] : ['show', 'remove']
    case 'failed':
      return ['remove']
  }
}

export function rowOf(e: Entry, s: Strings, platform: NodeJS.Platform): Row {
  const labels: Record<RowAction, string> = {
    pause: s.downloadPause,
    resume: s.downloadResume,
    cancel: s.downloadCancel,
    open: s.downloadOpen,
    show: platform === 'darwin' ? s.showInFinder : platform === 'win32' ? s.showInFolder : s.showInFileManager,
    remove: s.downloadRemove,
  }
  const row: Row = {
    id: e.id,
    name: e.name,
    state: e.state,
    line: lineOf(e, s),
    actions: actionsOf(e).map((id) => ({ id, label: labels[id], name: fill(s.downloadAction, { action: labels[id], name: e.name }) })),
  }
  if (e.restarted && unfinished(e.state) && e.state !== 'saving') row.note = s.downloadRestarted
  if (e.engineStopped === e.state) row.note = s.downloadEngineStopped
  if (e.state === 'saving') row.progress = null
  else if (unfinished(e.state)) row.progress = e.total > 0 ? Math.min(1, e.received / e.total) : null
  return row
}

export function listOf(entries: Iterable<Entry>, s: Strings, platform: NodeJS.Platform): List {
  const all = [...entries]
  return { rows: all.map((e) => rowOf(e, s, platform)), clearable: all.some((e) => e.state === 'done') }
}

export function wordsOf(lang: Lang, s: Strings): ListWords {
  return { lang: lang === 'zh' ? 'zh-CN' : 'en', title: s.downloadsTitle, empty: s.downloadsEmpty, clear: s.downloadsClear, close: s.downloadsClose }
}

export function quitWords(n: number, s: Strings): { message: string; detail: string; keep: string; quit: string } {
  return {
    message: fill(n === 1 ? s.unfinishedOne : s.unfinished, { n }),
    detail: n === 1 ? s.unfinishedDetailOne : s.unfinishedDetail,
    keep: s.keepDownloading,
    quit: s.quitAnyway,
  }
}

export interface Icon {
  // none: the list is empty. idle: nothing under way, and what is done was seen.
  state: 'none' | 'idle' | 'active' | 'paused' | 'attention' | 'done'
  // Of all unfinished together; null while one of them has no known size.
  progress: number | null
}

// seen: the list has been closed after being open since the last one was done.
export function iconOf(entries: Iterable<Entry>, seen: boolean): Icon {
  const all = [...entries]
  const has = (...states: Entry['state'][]) => all.some((e) => states.includes(e.state))
  const open = all.filter((e) => unfinished(e.state))
  const total = open.reduce((sum, e) => sum + e.total, 0)
  const received = open.reduce((sum, e) => sum + e.received, 0)
  const progress = open.length > 0 && open.every((e) => e.total > 0) ? Math.min(1, received / total) : null
  const state = has('failed', 'disconnected')
    ? 'attention'
    : has('running', 'waiting', 'saving')
      ? 'active'
      : has('paused')
        ? 'paused'
        : all.length === 0
          ? 'none'
          : seen
            ? 'idle'
            : 'done'
  return { state, progress }
}
