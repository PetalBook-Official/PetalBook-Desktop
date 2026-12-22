// Whether the person is typing, so that a view that takes the keyboard does
// not come in the middle of a word.
import type { Clock } from './engine.ts'

// limit: somebody who never pauses is told all the same.
export const typingTimes = { pause: 1_000, limit: 10_000 }

export class Typing {
  private readonly clock: Clock
  private typing = false
  private timer: unknown
  private limit: unknown
  private waiting: (() => void)[] = []

  constructor(clock: Clock = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout) }) {
    this.clock = clock
  }

  // A key was pressed in a page.
  key(): void {
    this.typing = true
    this.clock.clearTimeout(this.timer)
    this.timer = this.clock.setTimeout(() => {
      this.typing = false
      this.release()
    }, typingTimes.pause)
  }

  paused(): Promise<void> {
    if (!this.typing) return Promise.resolve()
    return new Promise((resolve) => {
      if (this.waiting.push(resolve) === 1) this.limit = this.clock.setTimeout(() => this.release(), typingTimes.limit)
    })
  }

  private release(): void {
    this.clock.clearTimeout(this.limit)
    for (const resolve of this.waiting.splice(0)) resolve()
  }
}
