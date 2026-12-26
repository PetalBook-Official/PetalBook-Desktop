import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { type Ended, Endings, endTimes, type LeavingHost, resume, sessionCookie, signOut, type Storage } from '../src/main/signOut.ts'
import { ManualClock } from './clock.ts'

const origin = 'https://server.example'
const name = sessionCookie(origin)
const settled = () => new Promise((resolve) => setImmediate(resolve))

function device(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pb-out-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'signed-out.json')
  const log: string[] = []
  const said: string[] = []
  const jar = new Map<string, string>()
  const state = { now: 1_000_000, answer: null as number | null, stuck: '', told: [] as Ended[], clear: 0, store: 'none' as 'none' | 'open' | 'shut' }
  const signIn = (value: string) => (jar.set(name, value), jar.set('flow', 'x'))
  const cookie = (n: string) => ({ name: n, value: jar.get(n)!, domain: 'server.example', path: '/', secure: true, sameSite: 'lax' as const })
  const storage: Storage = {
    cookies: {
      get: async (filter) => [...jar.keys()].filter((n) => !filter.name || n === filter.name).map(cookie),
      remove: async (url, n) => {
        assert.equal(url, 'https://server.example/')
        if (state.stuck === n) throw new Error('stuck')
        jar.delete(n)
        log.push(`removed ${n}`)
      },
      flushStore: async () => void log.push('cookies written'),
    },
    clearStorageData: async () => {
      if (state.clear-- > 0) throw new Error('busy')
      log.push('storage cleared')
    },
    clearCache: async () => void log.push('cache cleared'),
    flushStorageData: () => void log.push('storage written'),
  }
  // The app as started anew, with what is on the disk.
  const run = () => {
    const clock = new ManualClock()
    const endings = new Endings({
      file,
      keys: {
        lock: (value) => (state.store === 'none' ? null : Buffer.from(value).toString('hex')),
        unlock: (locked) => (state.store === 'open' ? Buffer.from(locked, 'hex').toString() : assert.fail('shut')),
      },
      clock,
      now: () => state.now,
      log: (what, error) => said.push(`${what}: ${String(error)}`),
      tell: async (one) => {
        state.told.push(one)
        if (state.answer === null) throw new Error('no network')
        return state.answer
      },
    })
    const host: LeavingHost = { storage, origin, endings, seal: () => void log.push('sealed'), forget: () => void log.push('forgotten'), log: (what) => void said.push(what) }
    return { clock, endings, host }
  }
  return { file, log, said, jar, state, signIn, run, dir }
}

test('without a network: signed out here at once, the server told when it can be, also in a later run', async (t) => {
  const { file, log, said, jar, state, signIn, run } = device(t)
  signIn('one')
  const first = run()
  first.endings.start()
  await signOut(first.host, false)
  assert.equal(jar.size, 0)
  assert.deepEqual(log, ['sealed', 'removed flow', `removed ${name}`, 'sealed', 'cookies written', 'storage cleared', 'cache cleared', 'forgotten'])
  await settled()
  assert.deepEqual(state.told.map((e) => e.value), ['one'])
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)

  // Tried again after growing waits.
  for (const wait of [5_000, 10_000, 20_000]) {
    assert.deepEqual(first.clock.pending(), [wait])
    first.clock.advance(wait)
    await settled()
  }
  assert.equal(state.told.length, 4)

  const second = run()
  assert.equal(second.endings.leaving, undefined)
  await resume(second.host)
  state.answer = 204
  second.endings.start()
  await settled()
  assert.deepEqual(state.told.at(-1), { origin, cookie: name, value: 'one', at: 1_000_000 })
  assert.equal(existsSync(file), false)
  assert.deepEqual(second.clock.pending(), [])
  assert.deepEqual(said, [])
})

test('what the pages stored stays when the person keeps it', async (t) => {
  const { log, signIn, run } = device(t)
  signIn('one')
  await signOut(run().host, true)
  assert.equal(log.includes('storage cleared'), false)
  assert.ok(log.includes('storage written') && log.includes('cache cleared'))
})

test('a cookie that cannot be removed: refused, still signed in, nothing cleared and nothing told', async (t) => {
  for (const stuck of ['flow', name]) {
    const { file, log, jar, state, signIn, run } = device(t)
    signIn('one')
    state.stuck = stuck
    const { host, endings } = run()
    endings.start()
    await assert.rejects(signOut(host, false))
    assert.equal(jar.get(name), 'one')
    assert.equal(log.includes('storage cleared') || log.includes('forgotten'), false)
    await settled()
    assert.deepEqual(state.told, [])
    assert.equal(existsSync(file), false)
  }
})

test('the network is back: tried at once; an answer that refuses is not taken for that', async (t) => {
  const { state, signIn, run } = device(t)
  signIn('one')
  const { host, endings } = run()
  endings.start()
  await signOut(host, false)
  await settled()
  state.answer = 503
  endings.reached()
  await settled()
  assert.equal(state.told.length, 2)
  endings.reached()
  await settled()
  assert.equal(state.told.length, 2, 'every answer of a server in trouble would be another try')
})

test('signed out twice without a network: both are told, each once', async (t) => {
  const { state, signIn, run } = device(t)
  for (const value of ['one', 'two']) {
    signIn(value)
    await signOut(run().host, false)
  }
  state.answer = 204
  run().endings.start()
  await settled()
  assert.deepEqual(state.told.map((e) => e.value), ['one', 'two'])
})

test('the app ends in the middle of a sign-out: the next start ends it, as the person chose', async (t) => {
  for (const keep of [true, false]) {
    const { log, jar, state, signIn, run } = device(t)
    signIn('one')
    // Noted, and no further.
    run().endings.begin({ origin, cookie: name, value: 'one' }, keep)
    const { host, endings } = run()
    assert.deepEqual(endings.leaving, { keep })
    await resume(host)
    assert.equal(jar.size, 0)
    assert.equal(log.includes('storage cleared'), !keep)
    // Not once more for whoever signs in after that.
    log.length = 0
    const later = run()
    await resume(later.host)
    assert.deepEqual(log, [])
    state.answer = 200
    later.endings.start()
    await settled()
    assert.deepEqual(state.told.map((e) => e.value), ['one'])
  }
})

test('a session still among the cookies at the next start is removed, another one is not', async (t) => {
  const { jar, signIn, run } = device(t)
  signIn('one')
  await signOut(run().host, false)
  signIn('one')
  await resume(run().host)
  assert.equal(jar.has(name), false)
  signIn('two')
  await resume(run().host)
  assert.equal(jar.get(name), 'two')
})

test('storage that cannot be cleared at first is cleared at the second try', async (t) => {
  const { log, said, state, signIn, run } = device(t)
  signIn('one')
  state.clear = 1
  await signOut(run().host, false)
  assert.ok(log.includes('storage cleared'))
  assert.deepEqual(said, [])
})

test('with a key store the session is not readable in the file, and waits when the store is shut', async (t) => {
  const { file, state, signIn, run } = device(t)
  state.store = 'open'
  signIn('session-one')
  await signOut(run().host, false)
  assert.equal(readFileSync(file, 'utf8').includes('session-one'), false)
  state.answer = 204
  state.store = 'shut'
  const shut = run()
  shut.endings.start()
  signIn('session-two')
  await signOut(shut.host, false)
  await settled()
  assert.deepEqual(state.told.map((e) => e.value), ['session-two'])
  state.store = 'open'
  run().endings.start()
  await settled()
  assert.deepEqual(state.told.map((e) => e.value), ['session-two', 'session-one'])
  assert.equal(existsSync(file), false)
})

test('a note is forgotten after 90 days, and a file that is none is as nothing', async (t) => {
  const { file, state, said, signIn, run } = device(t)
  signIn('one')
  await signOut(run().host, false)
  state.now += endTimes.forgotten
  assert.equal(run().endings.any(), false)
  assert.equal(existsSync(file), false)
  for (const text of ['', '{', 'null', '{"v":1,"ended":[{"origin":"https://server.example/x","cookie":"a","value":"b","at":1}]}', '{"v":1,"ended":[{"origin":"https://server.example","cookie":"a","value":"b\\r\\nx: y","at":1}]}']) {
    writeFileSync(file, text)
    assert.equal(run().endings.any(), false, text)
  }
  assert.equal(said.some((line) => line.includes('one')), false)
  assert.equal(existsSync(file) && readFileSync(file, 'utf8').includes('one'), false)
})
