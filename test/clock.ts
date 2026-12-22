// A clock moved by hand: timers fire only when a test advances it.
import type { Clock } from '../src/main/engine.ts'

export class ManualClock implements Clock {
  private now = 0
  private next = 1
  private timers = new Map<number, { at: number; run: () => void }>()

  setTimeout(run: () => void, ms: number): number {
    const id = this.next++
    this.timers.set(id, { at: this.now + ms, run })
    return id
  }

  clearTimeout(id: unknown): void {
    this.timers.delete(id as number)
  }

  pending(): number[] {
    return [...this.timers.values()].map((t) => t.at - this.now).sort((a, b) => a - b)
  }

  advance(ms: number): void {
    this.now += ms
    for (const [id, t] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at > this.now) continue
      this.timers.delete(id)
      t.run()
    }
  }
}
