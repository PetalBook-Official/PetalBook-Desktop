// The notices of the system (Core's docs/design/apps.md §7.2, "Notices"): those the
// pages ask for, and, while no window of the account is open, those the app finds
// itself. A person turns them off in the page's settings or in the system's.
import type { Place } from './windows.ts'

export interface Notice {
  id: string
  title: string
  body: string
  // A path of the interface.
  path: string
}

export interface NoticesHost {
  // Has the system show it. gone: it is not there any more, also as it is clicked.
  show(notice: Notice, on: { clicked(): void; gone(): void }): { close(): void }
  // A window of the place is in front.
  inFront(place: Place['id']): boolean
  // Brings a window of the place forward and leads it there.
  open(place: Place['id'], path: string): void
  // The account has a window.
  isOpen(): boolean
  // An answer of its server; null when there is none.
  ask(path: string): Promise<unknown>
  // So many came.
  words(count: number): string
}

// What of the system's notice is used here.
export interface SystemNotice {
  on(event: 'click' | 'close' | 'show' | 'failed', listener: () => void): unknown
  show(): void
  close(): void
}

// Shows it. 'failed': the system would not, as where it has the app's notices
// off; the notice is gone then, and nothing of it is kept or written down.
// went: whether it was shown, once the system says.
export function systemShow(notice: SystemNotice, { clicked, gone }: { clicked(): void; gone(): void }, went: (shown: boolean) => void): { close(): void } {
  notice.on('click', clicked)
  notice.on('close', gone)
  notice.on('show', () => went(true))
  notice.on('failed', () => {
    went(false)
    gone()
  })
  notice.show()
  return { close: () => notice.close() }
}

interface Item {
  id: string
  kind: string
  ref?: unknown
  at?: unknown
  payload?: Record<string, unknown> | null
}

// How often the count is asked for without a window, as the page does with one.
export const often = 60_000
const mostRead = 20
const mostTodos = 5
// As many are known to have been shown.
const mostKnown = 1_000

const text = (v: unknown) => (typeof v === 'string' ? [...v].slice(0, 200).join('') : '')

// What is said of the newest events, as the page says it: a to-do by its name and its
// space, of the rest how many.
export function noticesOf(items: Item[], count: number, unread: number, words: (count: number) => string): Notice[] {
  const todos = items.filter((n) => n.kind === 'todo' && text(n.payload?.['title'])).slice(0, mostTodos)
  const out = todos.map((n): Notice => {
    const { title, space, page, pageGone } = n.payload!
    const there = pageGone !== true && typeof n.ref === 'string' && n.ref && typeof page === 'string' && page
    return {
      id: n.id,
      title: text(title),
      body: pageGone === true ? '' : text(space),
      path: there ? `/s/${encodeURIComponent(n.ref as string)}/p/${encodeURIComponent(page as string)}` : '/todos',
    }
  })
  const left = count - todos.length
  if (left <= 0) return out
  const id = items.find((n) => !todos.includes(n))?.id ?? `unread-${unread}`
  return [...out, { id, title: words(left), body: '', path: '/notifications' }]
}

export class Notices {
  private readonly host: NoticesHost
  // Every window finds the same: each is shown once.
  private readonly known = new Set<string>()
  // Kept, as one that is collected cannot be clicked.
  private readonly shown = new Map<string, { place: Place['id']; close(): void }>()
  private timer: NodeJS.Timeout | undefined
  private unread = 0
  // Goes up when what was asked for is of no use any more.
  private turn = 0

  constructor(host: NoticesHost) {
    this.host = host
  }

  show(place: Place['id'], notice: Notice): void {
    const key = `${place} ${notice.id}`
    if (this.known.has(key)) return
    this.known.add(key)
    if (this.known.size > mostKnown) this.known.delete(this.known.values().next().value!)
    // Whoever looks at a window sees it there.
    if (this.host.inFront(place)) return
    // Perhaps already as it is shown, where the system refuses at once.
    let over = false
    const gone = () => {
      over = true
      this.shown.delete(key)
    }
    const { close } = this.host.show(notice, {
      clicked: () => {
        gone()
        this.host.open(place, notice.path)
      },
      gone,
    })
    if (!over) this.shown.set(key, { place, close })
  }

  // What a page of the account says: whether the person wants notices, and what the
  // bell counts.
  watch(on: boolean, unread: number): void {
    this.turn++
    this.unread = unread
    if (!on) return this.rest()
    this.timer ??= setInterval(() => void this.look(), often)
    this.timer.unref()
  }

  // Nobody is signed in any more, or somebody else is.
  forget(): void {
    this.turn++
    this.rest()
    for (const { place, close } of this.shown.values()) if (place === 'account') close()
    for (const [key, { place }] of this.shown) if (place === 'account') this.shown.delete(key)
  }

  private rest(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  async look(): Promise<void> {
    if (this.host.isOpen()) return
    const turn = ++this.turn
    const isOld = () => turn !== this.turn || this.host.isOpen()
    const got = (await this.host.ask('/api/notifications/unread')) as { count?: unknown } | null
    const count = got?.count
    if (isOld() || typeof count !== 'number') return
    const came = count - this.unread
    if (came <= 0) return void (this.unread = count)
    const list = (await this.host.ask(`/api/notifications?unread=1&limit=${mostRead}`)) as { items?: unknown } | null
    // Asked again the next time.
    if (isOld() || !Array.isArray(list?.items)) return
    this.unread = count
    const events = (list.items as Item[]).filter((n) => typeof n?.id === 'string' && n.at !== null).slice(0, came)
    for (const notice of noticesOf(events, came, count, this.host.words)) this.show('account', notice)
  }
}
