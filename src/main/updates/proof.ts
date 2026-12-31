// Whether a version on trial shows the account's page and has an engine for this
// computer's pages, which nobody may ask for in this run (docs/updates.md).
import type { Clock } from '../engine.ts'

export const proofTimes = { every: 250, look: 5_000, limit: 60_000 }

export interface Proof {
  // Whether one of the account's windows shows its page, and no longer waits for it.
  drawn(): Promise<boolean>
  // A page that is not there says nothing now: it waits for the server, or no window is open.
  excused(): boolean
  // Starts the engine and asks it something.
  engine(): Promise<void>
  // The app is on its way out. Whoever is asked may still keep it open.
  leaving(): boolean
  // It has ended.
  over(): boolean
  // Once the page is there.
  came(): void
  started(): void
  failed(reason: string): void
  clock?: Clock
}

export async function prove(proof: Proof): Promise<void> {
  const clock: Clock = proof.clock ?? { setTimeout: (run, ms) => setTimeout(run, ms).unref(), clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout) }
  const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => clock.setTimeout(() => resolve(value), ms))
  // A page that is busy for good does not answer; its time counts as well. Counted, not
  // measured: the computer may have slept.
  let empty = 0
  for (; !proof.over(); await after(proofTimes.every, undefined)) {
    if (proof.leaving()) continue
    let answered = true
    const there = await Promise.race([proof.drawn().catch(() => false), after(proofTimes.look, false).then((is) => ((answered = false), is))])
    if (proof.leaving()) continue
    if (there) {
      proof.came()
      try {
        await proof.engine()
      } catch (error) {
        // Stopped with the app; when that stays after all, it is started again.
        if (proof.leaving()) continue
        return proof.failed(error instanceof Error ? error.message : String(error))
      }
      return proof.started()
    }
    if (proof.excused()) continue
    const before = empty
    empty += proofTimes.every + (answered ? 0 : proofTimes.look)
    // Told once. One that comes later is as good.
    if (before < proofTimes.limit && empty >= proofTimes.limit) proof.failed('the page of the account did not come')
  }
}
