import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Clock } from '../src/main/engine.ts'
import { type Proof, proofTimes, prove } from '../src/main/updates/proof.ts'

// Time passes as fast as somebody waits for it.
function trial(change: Partial<Proof>, ends = 1_000_000) {
  let now = 0
  const waiting: { at: number; run: () => void }[] = []
  const clock: Clock = { setTimeout: (run, ms) => waiting.push({ at: now + ms, run }), clearTimeout: () => {} }
  const told: string[] = []
  const proof: Proof = {
    drawn: async () => true,
    excused: () => false,
    engine: async () => void told.push('engine'),
    leaving: () => false,
    over: () => now >= ends,
    came: () => told.push('came'),
    started: () => told.push('started'),
    failed: (reason) => told.push(`failed: ${reason}`),
    clock,
    ...change,
  }
  const run = async () => {
    let done = false
    void prove(proof).then(() => (done = true))
    while (!done) {
      await new Promise(setImmediate)
      waiting.sort((a, b) => a.at - b.at)
      const next = waiting.shift()
      if (done || !next) break
      now = Math.max(now, next.at)
      next.run()
    }
    assert.ok(done)
    return told
  }
  return { run, now: () => now }
}
const empty = 'failed: the page of the account did not come'

test('a version has started once its page is there and its engine has answered, in this order', async () => {
  assert.deepEqual(await trial({}).run(), ['came', 'engine', 'started'])
})

test('an engine that does not start is a failure', async () => {
  assert.deepEqual(await trial({ engine: () => Promise.reject(new Error('broken')) }).run(), ['came', 'failed: broken'])
})

test('a page that stays empty, cannot be asked or does not answer is a failure, told once', async () => {
  for (const drawn of [async () => false, () => Promise.reject(new Error('gone')), () => new Promise<boolean>(() => {})]) assert.deepEqual(await trial({ drawn }).run(), [empty])
})

test('a page that comes after all is as good', async () => {
  const late = trial({ drawn: async () => late.now() > 2 * proofTimes.limit })
  assert.deepEqual(await late.run(), [empty, 'came', 'engine', 'started'])
})

test('a page that waits for the server, or no window, is no failure', async () => {
  assert.deepEqual(await trial({ drawn: async () => false, excused: () => true }).run(), [])
})

test('an app that ends meanwhile has not failed', async () => {
  let leaving = false
  const stopped = async () => {
    leaving = true
    throw new Error('the engine was stopped while starting')
  }
  assert.deepEqual(await trial({ engine: stopped, leaving: () => leaving }).run(), ['came'])
  assert.deepEqual(await trial({ drawn: async () => false }, 30_000).run(), [])
})

test('an app that is kept open after all goes on with it', async () => {
  const kept = trial({ leaving: () => kept.now() < 90_000 && kept.now() > 10_000, drawn: async () => kept.now() > 90_000 })
  assert.deepEqual(await kept.run(), ['came', 'engine', 'started'])
})
