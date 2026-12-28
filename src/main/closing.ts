// Closing windows without losing the last words (apps.md §6.3). A page with
// text the engine does not have yet refuses to close (beforeunload) and sends
// it within a few seconds, so the close is asked again until it is let.
import type { Clock } from './engine.ts'

// Whether the app goes on without a window, as is usual on macOS: it stays in the Dock,
// and its icon opens a window again. A run from the sources may be told otherwise with
// --without-window=stay or =quit, to try either on any system.
export const staysWithoutWindow = (platform: NodeJS.Platform, run: { packaged: boolean; told: string }): boolean =>
  !run.packaged && (run.told === 'stay' || run.told === 'quit') ? run.told === 'stay' : platform === 'darwin'

export interface Closable {
  isDestroyed(): boolean
  close(): void
  destroy(): void
}

export const closeTimes = { deadline: 5_000, hurry: 3_000, interval: 100 }

export async function closeWindows(
  windows: Closable[],
  options: {
    // Asked when a window still refuses; 'quit' closes it all the same.
    ask: () => Promise<'keep' | 'quit'>
    deadline?: number
    // The system is ending the session: wait less, and ask nobody. It may come
    // while a question is already open, and answers it.
    hurry?: AbortSignal
    clock?: Clock
  },
): Promise<boolean> {
  const { ask, deadline = closeTimes.deadline, hurry } = options
  const limit = () => (hurry?.aborted ? Math.min(deadline, closeTimes.hurry) : deadline)
  const clock: Clock = options.clock ?? { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: () => {} }
  const open = () => windows.filter((w) => !w.isDestroyed())
  for (let waited = 0; open().length > 0 && waited < limit(); waited += closeTimes.interval) {
    for (const w of open()) w.close()
    await new Promise<void>((resolve) => clock.setTimeout(resolve, closeTimes.interval))
  }
  if (open().length === 0) return true
  if (!hurry?.aborted) {
    const hurried = new Promise<'quit'>((resolve) => hurry?.addEventListener('abort', () => resolve('quit'), { once: true }))
    if ((await Promise.race([ask(), hurried])) === 'keep') return false
  }
  for (const w of open()) w.destroy()
  return true
}
