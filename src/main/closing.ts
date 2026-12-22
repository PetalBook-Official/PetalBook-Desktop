// Closing windows without losing the last words (apps.md §6.3). A page with
// text the engine does not have yet refuses to close (beforeunload) and sends
// it within a few seconds, so the close is asked again until it is let.
import type { Clock } from './engine.ts'

export interface Closable {
  isDestroyed(): boolean
  close(): void
  destroy(): void
}

export const closeTimes = { deadline: 5_000, interval: 100 }

export async function closeWindows(
  windows: Closable[],
  options: {
    // Asked when a window still refuses; 'quit' closes it all the same.
    ask: () => Promise<'keep' | 'quit'>
    deadline?: number
    clock?: Clock
  },
): Promise<boolean> {
  const { ask, deadline = closeTimes.deadline } = options
  const clock: Clock = options.clock ?? { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: () => {} }
  const open = () => windows.filter((w) => !w.isDestroyed())
  for (let waited = 0; open().length > 0 && waited < deadline; waited += closeTimes.interval) {
    for (const w of open()) w.close()
    await new Promise<void>((resolve) => clock.setTimeout(resolve, closeTimes.interval))
  }
  if (open().length === 0) return true
  if ((await ask()) === 'keep') return false
  for (const w of open()) w.destroy()
  return true
}
