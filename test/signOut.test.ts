import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  const state = { now: 1_000_000, answer: null as number | null, stuck: '', told: [] as Ended[], clear: 0, unflushed: 0, token: null as string | null, store: 'none' as 'none' | 'open' | 'shut' }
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
      flushStore: async () => {
        if (state.unflushed-- > 0) throw new Error('disk')
        log.push('cookies written')
      },
    },
    clearStorageData: async (options) => {
      if (state.clear-- > 0) throw new Error('busy')
      log.push(options ? `cleared ${options.storages!.join(' ')}` : 'storage cleared')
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
    const host: LeavingHost = { storage, origin, endings, held: () => (state.token === null ? null : { value: state.token }), drop: () => void (state.token = null), seal: () => void log.push('sealed'), forget: () => void log.push('forgotten'), log: (what) => void said.push(what) }
    return { clock, endings, host }
  }
  // As the app does it.
  const start = async () => {
    const next = run()
    await resume(next.host)
    next.endings.start()
    await settled()
    return next
  }
  // The note cannot be written while something else is in the place of its first
  // half; the note that is there can still be removed.
  const disk = (works: boolean) => (works ? rmSync(`${file}.tmp`, { recursive: true, force: true }) : void mkdirSync(join(`${file}.tmp`, 'x'), { recursive: true }))
  return { file, log, said, jar, state, signIn, run, start, disk }
}

const answers = 'cleared indexdb cachestorage serviceworkers'
const session = (value: string) => ({ cookie: name, value })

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
    assert.equal(first.clock.pending().at(-1), wait)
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

test('the texts stay when the person keeps them, and what else the pages stored does not', async (t) => {
  const { file, log, state, signIn, run } = device(t)
  state.answer = 204
  signIn('one')
  const { host, endings, clock } = run()
  endings.start()
  await signOut(host, true)
  assert.equal(log.includes('storage cleared'), false)
  assert.ok(log.includes(answers) && log.includes('cache cleared'))
  await settled()
  assert.equal(state.told.length, 1)
  // The page says only after the answer that nobody is signed in: a start before
  // that is on the disk ends the sign-out once more.
  assert.deepEqual(run().endings.leaving?.keep, true)
  const before = log.filter((line) => line === 'storage written').length
  clock.advance(endTimes.page)
  assert.equal(log.filter((line) => line === 'storage written').length, before + 1)
  assert.notEqual(run().endings.leaving, undefined)
  clock.advance(endTimes.page)
  assert.equal(run().endings.leaving, undefined)
  assert.equal(existsSync(file), false)
})

// The web keeps each change of a text in a table of the database as well, which
// goes with the last answers: the storage is on its way to the disk before.
test('the texts are put on disk before the databases go', async (t) => {
  const { log, signIn, run } = device(t)
  signIn('one')
  await signOut(run().host, true)
  assert.ok(log.indexOf('storage written') >= 0 && log.indexOf('storage written') < log.indexOf(answers), log.join(', '))
})

test('somebody signs in right after a sign-out: nothing of that sign-out is done again', async (t) => {
  const { log, jar, signIn, run } = device(t)
  signIn('one')
  const { host, endings, clock } = run()
  await signOut(host, false)
  signIn('two')
  endings.signedIn('two')
  log.length = 0
  // Their session may have ended by itself since; what they wrote is still there.
  jar.clear()
  await resume(run().host)
  clock.advance(endTimes.page * 2)
  assert.deepEqual(log, [])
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
  const { state, signIn, run, start } = device(t)
  for (const value of ['one', 'two']) {
    signIn(value)
    await signOut(run().host, false)
  }
  state.answer = 204
  await start()
  assert.deepEqual(state.told.map((e) => e.value), ['one', 'two'])
})

test('the app ends in the middle of a sign-out: the next start ends it, as the person chose', async (t) => {
  for (const keep of [true, false]) {
    const { log, jar, state, signIn, run } = device(t)
    signIn('one')
    // Noted, and no further.
    run().endings.begin(origin, [session('one')], keep)
    const { host, endings } = run()
    assert.equal(endings.leaving?.keep, keep)
    await resume(host)
    assert.equal(jar.size, 0)
    assert.ok(log.includes(keep ? answers : 'storage cleared'))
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

test('storage that cannot be cleared is cleared at the next start, unless somebody has signed in since', async (t) => {
  for (const keep of [true, false]) {
    const { log, jar, state, signIn, run } = device(t)
    const cleared = keep ? answers : 'storage cleared'
    state.answer = 204
    signIn('one')
    state.clear = 2
    const first = run()
    first.endings.start()
    await signOut(first.host, keep)
    await settled()
    assert.deepEqual(state.told.map((e) => e.value), ['one'], 'the server is told all the same')
    first.clock.advance(60_000)
    assert.equal(log.includes(cleared), false)
    await resume(run().host)
    assert.equal(log.filter((line) => line === cleared).length, 1)
    await resume(run().host)
    assert.equal(log.filter((line) => line === cleared).length, 1, 'once')

    signIn('two')
    state.clear = 2
    await signOut(run().host, keep)
    signIn('three')
    log.length = 0
    await resume(run().host)
    await resume(run().host)
    assert.deepEqual(log, [])
    assert.equal(jar.get(name), 'three')
  }
})

test('the cookies cannot be written at the start: the sign-out ends there, and not later with somebody else', async (t) => {
  const { log, jar, state, signIn, run } = device(t)
  signIn('one')
  run().endings.begin(origin, [session('one')], false)
  state.unflushed = 1
  await resume(run().host)
  assert.ok(log.includes('storage cleared'))
  signIn('two')
  log.length = 0
  await resume(run().host)
  assert.equal(jar.get(name), 'two')
  assert.deepEqual(log, [])
})

test('a cookie cannot be removed at the start: still signed in, the server is not told, and nothing is cleared later', async (t) => {
  for (const [stuck, store] of [['flow', 'none'], [name, 'none'], [name, 'open'], [name, 'shut']] as const) {
    const { file, log, jar, state, signIn, run } = device(t)
    state.answer = 204
    state.store = store === 'none' ? 'none' : 'open'
    signIn('one')
    run().endings.begin(origin, [session('one')], false)
    state.stuck = stuck
    state.store = store
    const { host, endings } = run()
    await resume(host)
    endings.start()
    await settled()
    assert.equal(jar.get(name), 'one')
    assert.deepEqual(state.told, [])
    assert.equal(existsSync(file), false)
    state.stuck = ''
    state.store = store === 'none' ? 'none' : 'open'
    const later = run()
    await resume(later.host)
    later.endings.start()
    await settled()
    assert.equal(jar.get(name), 'one')
    assert.deepEqual(state.told, [])
    assert.equal(log.includes('storage cleared'), false)
  }
})

test('a cookie cannot be removed at the start, but the session was gone already: the sign-out ends', async (t) => {
  const { log, jar, state, signIn, run } = device(t)
  state.answer = 204
  signIn('one')
  run().endings.begin(origin, [session('one')], false)
  jar.delete(name)
  state.stuck = 'flow'
  const { host, endings } = run()
  await resume(host)
  endings.start()
  await settled()
  assert.ok(log.includes('storage cleared'))
  assert.deepEqual(state.told.map((e) => e.value), ['one'])
})

test('the note of a sign-out that is over cannot be replaced: it is not carried out against who signs in next', async (t) => {
  const { file, log, jar, signIn, run, disk } = device(t)
  signIn('one')
  const { host, endings, clock } = run()
  endings.start()
  // Written as it begins, and not after that.
  const forget = host.forget
  host.forget = () => (forget(), disk(false))
  await signOut(host, false)
  clock.advance(endTimes.page)
  clock.advance(endTimes.page)
  assert.equal(existsSync(file), false, 'removed, as it could not be replaced')
  // The server is not forgotten: noted again once that can be done.
  disk(true)
  clock.advance(60_000)
  await settled()
  assert.equal(run().endings.any(), true)
  assert.equal(run().endings.leaving, undefined)

  // And a note that stays all the same is for that session alone.
  run().endings.begin(origin, [session('one')], false)
  signIn('two')
  log.length = 0
  await resume(run().host)
  assert.equal(jar.get(name), 'two')
  assert.deepEqual(log, [])
})

test('the note cannot be written: the server is told first, and without it the person stays signed in', async (t) => {
  const { log, jar, state, signIn, run, disk } = device(t)
  signIn('one')
  disk(false)
  for (const answer of [null, 503]) {
    state.answer = answer
    const { host, endings } = run()
    endings.start()
    await assert.rejects(signOut(host, false))
    assert.equal(jar.get(name), 'one')
    assert.deepEqual(log, [])
    assert.equal(endings.any(), false)
  }
  state.told.length = 0
  state.answer = 204
  const { host, endings } = run()
  endings.start()
  await signOut(host, false)
  await settled()
  assert.equal(jar.size, 0)
  assert.deepEqual(state.told.map((e) => e.value), ['one'], 'once')
  assert.ok(log.includes('storage cleared'))
})

test('with a key store the session is not readable in the file, and waits when the store is shut', async (t) => {
  const { file, state, signIn, run, start } = device(t)
  state.store = 'open'
  signIn('session-one')
  await signOut(run().host, false)
  assert.equal(readFileSync(file, 'utf8').includes('session-one'), false)
  state.answer = 204
  state.store = 'shut'
  const shut = await start()
  signIn('session-two')
  await signOut(shut.host, false)
  await settled()
  assert.deepEqual(state.told.map((e) => e.value), ['session-two'])
  state.store = 'open'
  await start()
  assert.deepEqual(state.told.map((e) => e.value), ['session-two', 'session-one'])
  assert.equal(existsSync(file), false)
})

test('a note is forgotten after 90 days, and a file that is none is as nothing', async (t) => {
  const { file, state, said, signIn, run } = device(t)
  signIn('one')
  await signOut(run().host, false)
  await resume(run().host)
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

test('an app sign-in: the token is noted before the session, taken away, and ended at the server', async (t) => {
  const { file, jar, state, signIn, run, start } = device(t)
  state.store = 'open'
  signIn('one')
  state.token = 'pbr_one'
  await signOut(run().host, false)
  assert.equal(state.token, null)
  assert.equal(jar.size, 0)
  assert.equal(/pbr_one|"one"/.test(readFileSync(file, 'utf8')), false)
  state.answer = 200
  await start()
  assert.deepEqual(state.told.map((e) => [e.cookie, e.value]), [[undefined, 'pbr_one'], [name, 'one']])
  assert.equal(existsSync(file), false)
})

test('without a key store the token is never in the file, and is told in this run', async (t) => {
  const { file, state, signIn, run } = device(t)
  signIn('one')
  state.token = 'pbr_one'
  const { host, endings, clock } = run()
  await signOut(host, false)
  assert.equal(readFileSync(file, 'utf8').includes('pbr_one'), false)
  state.answer = 200
  endings.start()
  clock.advance(5_000)
  await settled()
  assert.deepEqual(state.told.map((e) => e.value), ['pbr_one', 'one'])
})

test('a cut-short sign-out is finished whichever of the two is left, and never against somebody who signed in since', async (t) => {
  // Who is there at the next start: the token, the session of the page.
  for (const [token, cookie, ends] of [
    ['pbr_one', 'one', true],
    ['pbr_one', null, true],
    [null, 'one', true],
    [null, null, true],
    // The disk may still have the older session beside the new sign-in.
    ['pbr_two', 'one', false],
    ['pbr_two', 'two', false],
    [null, 'two', false],
  ] as const) {
    const { log, jar, state, signIn, run } = device(t)
    state.store = 'open'
    run().endings.begin(origin, [{ value: 'pbr_one' }, session('one')], false)
    state.token = token
    if (cookie) signIn(cookie)
    await resume(run().host)
    const what = `${token} ${cookie}`
    assert.equal(log.includes('storage cleared'), ends, what)
    assert.equal(state.token, ends ? null : token, what)
    assert.equal(jar.get(name), ends || cookie === 'one' ? undefined : 'two', what)
  }
})

test('a sign-in that another one took the place of is ended at once, and noted until then', async (t) => {
  const { state, run, start } = device(t)
  state.store = 'open'
  const first = run()
  first.endings.start()
  assert.equal(first.endings.add(origin, { value: 'pbr_old' }), true)
  await settled()
  assert.equal(state.told.length, 1)
  state.answer = 200
  await start()
  assert.deepEqual(state.told.map((e) => e.value), ['pbr_old', 'pbr_old'])
  assert.equal(run().endings.any(), false)
})

test('a token that this run never opened is told in this run all the same, and waits when the store is shut', async (t) => {
  for (const store of ['open', 'shut'] as const) {
    const { state, run, start } = device(t)
    state.store = store
    state.answer = 200
    const locked = { locked: Buffer.from('pbr_one').toString('hex'), of: createHash('sha256').update('pbr_one').digest('base64url') }
    const { endings } = run()
    endings.start()
    assert.equal(endings.begin(origin, [locked], false), true)
    endings.done()
    await settled()
    assert.equal(state.told.length, store === 'open' ? 1 : 0, store)
    state.store = 'open'
    await start()
    assert.deepEqual(state.told.map((e) => e.value), ['pbr_one'])
  }
})

test('a note that cannot be read now is not written over: the server hears of all of them later', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const d = device(t)
  d.signIn('first')
  await signOut((await d.start()).host, true)
  chmodSync(d.file, 0)
  let run = await d.start()
  assert.equal(run.endings.any(), false)
  // Nothing to be written, and then something.
  run.endings.signedIn('second')
  assert.equal(existsSync(d.file), true)
  d.signIn('second')
  await signOut(run.host, true)
  chmodSync(`${d.file}.unread`, 0o600)
  d.state.answer = 204
  d.state.told.length = 0
  run = await d.start()
  assert.deepEqual(d.state.told.map((one) => one.value).sort(), ['first', 'second'])
  assert.equal(run.endings.any(), false)
  assert.equal(existsSync(`${d.file}.unread`), false)
  assert.equal(existsSync(d.file), false)
})

test('a sign-out cut short whose note cannot be read at the start clears nothing that is written since', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const d = device(t)
  d.signIn('first')
  // Noted, and then the app is ended.
  ;(await d.start()).endings.begin(origin, [{ cookie: name, value: 'first' }], false)
  chmodSync(d.file, 0)
  await d.start()
  chmodSync(`${d.file}.unread`, 0o600)
  d.log.length = 0
  await d.start()
  // The session is over all the same.
  assert.equal(d.jar.has(name), false)
  assert.equal(d.log.includes('storage cleared'), false)
})
