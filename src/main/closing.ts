// Closing windows without losing the last words (apps.md §6.3). A page with
// text the engine does not have yet refuses to close (beforeunload) and sends
// it within a few seconds, so the page is asked again until it lets the window go.
// The window is held here meanwhile, for the page may be too busy to refuse.
import type { Clock } from './engine.ts'

// Whether the app goes on without a window, as is usual on macOS: it stays in the Dock,
// and its icon opens a window again. A run from the sources may be told otherwise with
// --without-window=stay or =quit, to try either on any system.
export const staysWithoutWindow = (platform: NodeJS.Platform, run: { packaged: boolean; told: string }): boolean =>
  !run.packaged && (run.told === 'stay' || run.told === 'quit') ? run.told === 'stay' : platform === 'darwin'

export interface Closable {
  isDestroyed(): boolean
  // Asks the page, and waits for as long as it is busy. Chromium does not: half a
  // second to a second later it closes the window, whatever the page holds.
  mayGo(): Promise<boolean>
  close(): void
  destroy(): void
}

// silence: how long a page may leave the question unanswered.
export const closeTimes = { deadline: 5_000, silence: 5_000, hurry: 3_000, interval: 100 }

export async function closeWindows(
  windows: Closable[],
  options: {
    // Asked when a window still refuses or its page never answers; 'quit' closes it
    // all the same.
    ask: () => Promise<'keep' | 'quit'>
    // For a page that refuses. One that was busy first has all of it from then on.
    deadline?: number
    // The system is ending the session: wait less, and ask nobody. It may come
    // while a question is already open, and answers it.
    hurry?: AbortSignal
    clock?: Clock
  },
): Promise<boolean> {
  const { ask, deadline = closeTimes.deadline, hurry } = options
  const clock: Clock = options.clock ?? { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: () => {} }
  const open = () => windows.filter((w) => !w.isDestroyed())
  const waited = new Map(windows.map((w) => [w, { refusing: 0, else: 0 }]))
  const unanswered = new Set<Closable>()
  const refusing = new Set<Closable>()
  const isOver = (w: Closable) => {
    const time = waited.get(w)!
    if (time.refusing >= deadline || time.else >= closeTimes.silence) return true
    return hurry?.aborted === true && time.refusing + time.else >= closeTimes.hurry
  }
  let stopped = false
  const request = async (w: Closable) => {
    if (unanswered.has(w)) return
    unanswered.add(w)
    const may = await w.mayGo()
    unanswered.delete(w)
    if (may) refusing.delete(w)
    else refusing.add(w)
    // An answer that comes after the person's changes nothing.
    if (may && !stopped && !w.isDestroyed()) w.close()
  }
  while (open().some((w) => !isOver(w))) {
    for (const w of open()) void request(w)
    await new Promise<void>((resolve) => clock.setTimeout(resolve, closeTimes.interval))
    for (const w of open()) waited.get(w)![refusing.has(w) && !unanswered.has(w) ? 'refusing' : 'else'] += closeTimes.interval
  }
  stopped = true
  if (open().length === 0) return true
  if (!hurry?.aborted) {
    const hurried = new Promise<'quit'>((resolve) => hurry?.addEventListener('abort', () => resolve('quit'), { once: true }))
    if ((await Promise.race([ask(), hurried])) === 'keep') return false
  }
  for (const w of open()) w.destroy()
  return true
}
