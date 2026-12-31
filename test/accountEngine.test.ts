import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { AccountEngine, accountTimes, Refusal } from '../src/main/accountEngine.ts'
import type { EngineToken } from '../src/main/appSignIn.ts'
import { Credential } from '../src/main/credential.ts'
import type { EngineProcess } from '../src/main/engine.ts'
import type { PageAnswer } from '../src/main/engineCalls.ts'
import { ManualClock } from './clock.ts'

// The engine as docs/api.md has it, as far as the shell can see: what is on the disk
// outlives the process.
class Disk {
  // Of each person how much is unsent; what cannot be deleted now has `held`. other: it
  // is not what the person was shown. damaged: it never opens again.
  people = new Map<string, { unsent: number; held?: boolean; other?: boolean; damaged?: boolean }>()
  calls: [name: string, body: Record<string, unknown>][] = []
  // Words by which calls are refused, by their names.
  refuses: Record<string, string[]> = {}
  // It does not start, or ends right after.
  broken = false
  starts = 0
  // Holds the answer of a call back.
  holds: Record<string, Promise<unknown>> = {}
  // Does what it is asked for, and its answer never comes.
  silent: string[] = []
  names = () => this.calls.map(([name, { event, how, person }]) => [name, event ?? how, person].filter((v) => v !== undefined && v !== '').join(' '))
}

class Fake extends EventEmitter implements EngineProcess {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid = 1
  opened: string | null = null
  answers: Record<string, unknown>[] = []
  private secret = ''
  private readonly disk: Disk
  private readonly server = createServer((request, response) => {
    let text = ''
    request.setEncoding('utf8').on('data', (part) => (text += part))
    request.on('end', () => void this.answer(request.url!, request.headers, text, response))
  })

  constructor(disk: Disk) {
    super()
    this.disk = disk
    disk.starts++
    this.stdin.setEncoding('utf8').once('data', (text: string) => {
      this.secret = text.trim()
      if (disk.broken) return this.die()
      this.server.listen(0, '127.0.0.1', () => this.say({ ready: `127.0.0.1:${(this.server.address() as AddressInfo).port}`, version: 'v0', api: 1 }))
    })
    this.stdin.on('end', () => this.die())
  }
  say(line: object): void {
    this.stdout.write(`${JSON.stringify(line)}\n`)
  }
  die(): void {
    this.server.close()
    this.server.closeAllConnections()
    this.stdout.end()
    setImmediate(() => this.emit('exit', 1, null))
  }
  kill(): void {
    this.die()
  }

  private async answer(url: string, headers: Record<string, unknown>, text: string, response: ServerResponse): Promise<void> {
    const give = (status: number, body: object, more = {}) => response.writeHead(status, { 'content-type': 'application/json', ...more }).end(JSON.stringify(body))
    if (headers['authorization'] !== `Bearer ${this.secret}`) return void give(403, {})
    if (url.startsWith('/device/api/')) return void give(200, { url, headers: Object.keys(headers), text, of: this.opened }, { 'petalbook-api': '1' })
    const name = url.replace('/account/', '')
    const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>
    if (name === 'token') this.answers.push(body)
    else if (name !== 'state') this.disk.calls.push([name, body])
    await this.disk.holds[name]
    const word = this.disk.refuses[name]?.shift() ?? this.act(name, body)
    if (this.disk.silent.includes(name)) return
    if (typeof word === 'string') return void give(409, { code: word, message: '/home/somebody/x', server: '' })
    give(200, word)
  }

  private act(name: string, { person, how }: Record<string, unknown>): string | object {
    const { people } = this.disk
    const leave = (one: string): string | object => {
      const has = people.get(one)
      if (has?.damaged && how !== 'everything') return 'unsent'
      if (has?.unsent && !has.damaged && (how === 'discard' || how === 'everything' ? has.other : how !== 'export' && how !== 'send')) return 'unsent'
      if (!has?.held) people.delete(one)
      if (this.opened === one) this.opened = null
      return has?.held ? 'left' : {}
    }
    if (name === 'open') {
      if (this.opened) return 'open'
      if (people.get(person as string)?.damaged) return 'failed'
      this.opened = person as string
      if (!people.has(this.opened)) people.set(this.opened, { unsent: 0 })
    }
    if (name === 'close') this.opened = null
    if (name === 'signOut') return this.opened ? leave(this.opened) : 'closed'
    if (name === 'forget') return this.opened === person ? 'open' : leave(person as string)
    if (name === 'state') return this.opened ? { copies: [{ space: 's1', name: 'Secret', state: 'ready', unsent: people.get(this.opened)!.unsent, files: 1 }] } : 'closed'
    return {}
  }
}

const turns = async (n = 1) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setTimeout(resolve, 5))
}
async function until(is: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !is(); i++) await turns()
  assert.ok(is(), `not reached: ${is}`)
}

function device(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pb-ae-'))
  const disk = new Disk()
  const news: { space?: string; state?: string }[] = []
  const said: string[] = []
  const state = { now: 1_000_000, token: { token: 'T1' } as EngineToken, asked: [] as [string, string | undefined][], proxy: 'direct', metered: false, away: null as Promise<never> | null }
  const all: AccountEngine[] = []
  t.after(async () => {
    await Promise.all(all.map((one) => one.stop()))
    rmSync(dir, { recursive: true, force: true })
  })
  const run = () => {
    const clock = new ManualClock()
    const processes: Fake[] = []
    const log = (what: string, error: unknown) => said.push(`${what}: ${String(error)}`)
    const credential = new Credential({ file: join(dir, 'account.json'), keys: { lock: (v) => v, unlock: (v) => v }, log })
    const engine = new AccountEngine({
      origin: 'https://server.example',
      device: 'PC',
      version: '1.0.0',
      bridge: 1,
      spawn: () => (processes.push(new Fake(disk)), processes.at(-1)!),
      credential,
      token: async (person, refused) => (state.asked.push([person, refused]), state.token),
      proxy: async () => state.away ?? state.proxy,
      metered: async () => state.away ?? state.metered,
      changed: (one) => news.push(one),
      log,
      clock,
      now: () => state.now,
    })
    all.push(engine)
    const signedIn = (user: string | null, refresh: string | null = 'R') => credential.change({ user, refresh: refresh === null ? null : { value: refresh } })
    const page = async (path = '/device/api/spaces') => engine.forPage({ method: 'GET', path, headers: new Headers({ accept: 'a/b', cookie: 'c=1', authorization: 'x', 'x-other': '1' }), body: null })
    return { engine, credential, clock, processes, signedIn, page }
  }
  return { disk, news, said, state, run, file: () => readFileSync(join(dir, 'account.json'), 'utf8') }
}
const json = async (answer: PageAnswer | string) => (await new Response((answer as PageAnswer).body).json()) as { url: string; headers: string[]; of: string }
const refused = (code: string) => (error: unknown) => error instanceof Refusal && error.code === code
const nowhere = async () => assert.fail('no folder is asked for')

test('nobody is signed in: no process, and no answer', async (t) => {
  const { disk, run } = device(t)
  const { engine, page } = run()
  engine.follow()
  assert.equal(await page(), 'closed')
  assert.equal(disk.starts, 0)
})

test('the account of who is signed in is opened, also without a token, and a page has its answers with nothing of its own', async (t) => {
  const { disk, news, run } = device(t)
  const { engine, credential, signedIn, page } = run()
  // The sign-in is over; what is kept can still be read.
  signedIn('u1', null)
  engine.follow()
  const answer = (await page('/device/api/spaces/s1?a=%2F')) as PageAnswer
  assert.equal(answer.headers.get('petalbook-api'), '1')
  const { url, headers, of } = await json(answer)
  assert.deepEqual([url, of], ['/device/api/spaces/s1?a=%2F', 'u1'])
  assert.deepEqual(headers.filter((h) => ['accept', 'cookie', 'x-other'].includes(h)), ['accept'])
  assert.deepEqual(disk.calls[0], ['open', { origin: 'https://server.example', person: 'u1', name: '', device: 'PC', version: '1.0.0', bridge: 1, writes: true, proxy: 'direct', metered: false }])
  assert.deepEqual(credential.held.copies, ['u1'])
  assert.deepEqual(news, [{ space: 's1', state: 'ready' }])
  assert.deepEqual(await engine.list(), [{ space: 's1', state: 'ready', unsent: 0 }])
})

test('it ends: started again without a word after growing waits, then it stays stopped until the person asks', async (t) => {
  const { disk, news, state, run } = device(t)
  const { engine, clock, processes, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  news.length = 0
  processes[0]!.die()
  await until(() => clock.pending().length === 1)
  assert.deepEqual(clock.pending(), [accountTimes.first])
  // Not held until then.
  assert.equal(await page(), 'closed')
  assert.deepEqual(news, [])
  clock.advance(accountTimes.first)
  await until(() => news.length === 1)
  assert.equal((await json(await page())).of, 'u1')

  // It went well for a while: the count begins anew.
  state.now += accountTimes.well
  disk.broken = true
  news.length = 0
  processes[1]!.die()
  for (const wait of [1_000, 2_000, 4_000, 8_000]) {
    await until(() => clock.pending().length === 1 && clock.pending()[0] === wait)
    clock.advance(wait)
  }
  await until(() => engine.state === 'stopped')
  assert.deepEqual(clock.pending(), [])
  assert.deepEqual(news, [{}])
  assert.equal(await page(), 'stopped')
  // Nothing of itself.
  const { starts } = disk
  engine.follow()
  await turns(3)
  assert.equal(disk.starts, starts)
  await assert.rejects(engine.restart(), refused('failed'))
  assert.deepEqual([disk.starts, clock.pending(), await page()], [starts + 1, [], 'stopped'])
  disk.broken = false
  await engine.restart()
  assert.equal((await json(await page())).of, 'u1')
  assert.deepEqual(news.at(-1), { space: 's1', state: 'ready' })
})

test('an account that does not open is tried again, and once a minute after that', async (t) => {
  const { disk, news, run } = device(t)
  const { engine, clock, signedIn, page } = run()
  signedIn('u1')
  disk.refuses['open'] = Array(5).fill('disk_full')
  engine.follow()
  for (const wait of [1_000, 2_000, 4_000, 8_000]) {
    await until(() => clock.pending()[0] === wait)
    clock.advance(wait)
  }
  await until(() => clock.pending()[0] === accountTimes.again)
  assert.equal(await page(), 'stopped')
  assert.deepEqual([disk.starts, news], [1, [{}]])
  clock.advance(accountTimes.again)
  await until(() => news.length > 1)
  assert.equal(engine.state, 'open')
  assert.deepEqual(news.at(-1), { space: 's1', state: 'ready' })
})

test('a token is asked for the person whose account is open, with the refused one, also while the app ends', async (t) => {
  const { state, run } = device(t)
  const { engine, processes, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  const [process] = processes
  process!.say({ type: 'token', ask: 1, fresh: false })
  await until(() => process!.answers.length === 1)
  state.token = { ended: { code: 'device_wipe', message: '', copies: 'remove', remove: ['s1'] } }
  process!.say({ type: 'token', ask: 2, fresh: true })
  await until(() => process!.answers.length === 2)
  assert.deepEqual(state.asked, [['u1', undefined], ['u1', 'T1']])
  assert.deepEqual(process!.answers, [{ ask: 1, token: 'T1' }, { ask: 2, ended: { code: 'device_wipe', message: '', copies: 'remove', remove: ['s1'] } }])
  // The process takes its time to end.
  process!.die = () => {}
  const end = Fake.prototype.die
  const stopped = engine.stop()
  state.token = { notNow: true }
  process!.say({ type: 'token', ask: 3, fresh: false })
  await until(() => process!.answers.length === 3)
  assert.deepEqual(process!.answers[2], { ask: 3, notNow: true })
  end.call(process!)
  await stopped
})

test('somebody else signs in: what the server has of the first goes, what it lacks stays unseen', async (t) => {
  const { disk, run } = device(t)
  const { engine, credential, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  signedIn('u2')
  // Before the engine has heard of it nobody gets the pages of the first.
  const [first] = await Promise.all([page(), engine.follow()])
  assert.notEqual(typeof first === 'string' ? first : (await json(first)).of, 'u1')
  // u2 first: u1 is gone from the disk while the app still believes that it is open.
  await until(() => disk.people.has('u2') && engine.state === 'open' && !disk.people.has('u1'))
  assert.deepEqual([...disk.people.keys()], ['u2'])

  disk.people.get('u2')!.unsent = 3
  disk.calls.length = 0
  signedIn('u3')
  engine.follow()
  assert.equal((await json(await page())).of, 'u3')
  await until(() => disk.names().includes('forget u2'))
  assert.deepEqual(disk.names(), ['signOut', 'close', 'open u3', 'forget u2'])
  assert.deepEqual([...disk.people.keys()].sort(), ['u2', 'u3'])
  assert.deepEqual(credential.held.copies.toSorted(), ['u2', 'u3'])

  // The person of the texts is back.
  signedIn('u2')
  engine.follow()
  assert.equal((await json(await page())).of, 'u2')
  assert.equal(disk.people.get('u2')!.unsent, 3)
})

test('the same person signs in anew: the engine is told, and nothing is opened again', async (t) => {
  const { disk, run } = device(t)
  const { engine, signedIn, page } = run()
  signedIn('u1')
  engine.follow(true)
  await page()
  engine.follow(true)
  await until(() => disk.names().includes('event signedInAgain'))
  assert.deepEqual(disk.names(), ['open u1', 'event signedInAgain'])
})

test('who is signed in is not known yet, or cannot be read: nothing is deleted', async (t) => {
  const { disk, run } = device(t)
  const { engine, credential, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  signedIn(null, 'R2')
  engine.follow()
  await turns(4)
  assert.deepEqual(disk.names(), ['open u1'])
  assert.equal(await page(), 'closed')
  // Nobody any more: what the server has goes, and with it the process.
  credential.drop()
  engine.follow()
  await until(() => credential.held.copies.length === 0 && engine.state === 'stopped' || engine.state === 'idle')
  assert.deepEqual([...disk.people.keys()], [])
})

test('signing out: unsent text is told and nothing goes; each choice does as it says', async (t) => {
  const { disk, run } = device(t)
  const { engine, credential, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  disk.people.get('u1')!.unsent = 2
  // Cannot be sent without a network.
  disk.refuses['signOut'] = ['offline']
  await assert.rejects(engine.leave(false, 'send', nowhere), refused('unsent'))
  assert.equal(credential.held.leaving, null)
  assert.equal((await json(await page())).of, 'u1')
  // The person closes the window for the folder.
  await assert.rejects(engine.leave(false, 'export', async () => null), refused('canceled'))
  // No room at first.
  disk.refuses['signOut'] = ['disk_full']
  const asked: boolean[] = []
  await engine.leave(false, 'export', async (isFull) => (asked.push(isFull), isFull ? '/b/new' : '/a/new'))
  assert.deepEqual(asked, [false, true])
  assert.deepEqual(disk.calls.at(-1), ['signOut', { how: 'export', exportTo: '/b/new' }])
  assert.deepEqual(credential.held, { ...credential.held, copies: [], leaving: { keep: false, discard: false } })
  // The sign-in is still there: nothing is opened until it is gone too.
  engine.follow()
  assert.equal(await page(), 'closed')
  credential.drop()
  engine.left()
  await until(() => engine.state === 'stopped')
  assert.equal(disk.names().filter((name) => name.startsWith('open')).length, 1)
})

test('nothing is unsent and there is no network: signed out all the same', async (t) => {
  const { disk, run } = device(t)
  const { engine, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  disk.refuses['signOut'] = ['offline']
  await engine.leave(true, 'send', nowhere)
  assert.deepEqual([...disk.people.keys()], [])
})

test('a sending that stands still is ended by the person, who stays signed in', async (t) => {
  const { disk, run } = device(t)
  const { engine, clock, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  let go = () => {}
  disk.holds['signOut'] = new Promise<void>((resolve) => (go = resolve))
  disk.refuses['signOut'] = ['canceled']
  const stop = new AbortController()
  const leaving = engine.leave(false, 'send', nowhere, { stop: stop.signal })
  await until(() => disk.names().includes('signOut send'))
  stop.abort()
  // Again, as the engine may not have begun with the sign-out when it hears of it.
  const cancels = (n: number) => until(() => disk.names().filter((name) => name === 'cancel').length === n && clock.pending().length === 1)
  await cancels(1)
  clock.advance(accountTimes.cancel)
  await cancels(2)
  go()
  await assert.rejects(leaving, refused('canceled'))
  assert.deepEqual(clock.pending(), [])
  assert.equal((await json(await page())).of, 'u1')
})

test('ended by the person before the engine is asked, or between two calls: nothing more is asked of it', async (t) => {
  const { disk, run } = device(t)
  const { engine, signedIn, page } = run()
  signedIn('u1')
  let go = () => {}
  disk.holds['open'] = new Promise<void>((resolve) => (go = resolve))
  engine.follow()
  await until(() => disk.names().includes('open u1'))
  let stop = new AbortController()
  // It waits for the account to be open.
  const early = engine.leave(false, 'discard', nowhere, { stop: stop.signal })
  stop.abort()
  await assert.rejects(early, refused('canceled'))
  go()
  await page()
  assert.deepEqual(disk.names(), ['open u1'])

  // Nothing is unsent: the second call would sign the person out.
  stop = new AbortController()
  disk.holds['signOut'] = new Promise<void>((resolve) => (go = resolve))
  disk.refuses['signOut'] = ['offline']
  const late = engine.leave(false, 'send', nowhere, { stop: stop.signal })
  await until(() => disk.names().includes('signOut send'))
  stop.abort()
  go()
  await assert.rejects(late, refused('canceled'))
  assert.deepEqual(disk.names().filter((name) => name !== 'cancel'), ['open u1', 'signOut send'])
  assert.equal((await json(await page())).of, 'u1')
})

test('a deletion that is ended before it began deletes nothing', async (t) => {
  const { disk, run } = device(t)
  const { engine, credential, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  disk.people.get('u1')!.unsent = 2
  let go = () => {}
  disk.holds['signOut'] = new Promise<void>((resolve) => (go = resolve))
  disk.refuses['signOut'] = ['canceled']
  const stop = new AbortController()
  const leaving = engine.leave(false, 'discard', nowhere, { stop: stop.signal })
  await until(() => disk.names().includes('signOut discard'))
  stop.abort()
  go()
  await assert.rejects(leaving, refused('canceled'))
  assert.equal((await json(await page())).of, 'u1')
  assert.deepEqual([disk.people.get('u1'), credential.held.givenUp], [{ unsent: 2 }, []])
})

test('a broken engine: signing out fails, but not for who gives everything up, and that is done later', async (t) => {
  const { disk, run } = device(t)
  const one = run()
  one.signedIn('u1')
  one.engine.follow()
  await one.page()
  disk.people.get('u1')!.unsent = 1
  disk.broken = true
  one.processes[0]!.die()
  await until(() => one.clock.pending().length === 1)
  await assert.rejects(one.engine.leave(false, 'send', nowhere), refused('failed'))
  assert.equal(one.credential.held.user, 'u1')
  await one.engine.leave(false, 'discard', nowhere)
  one.credential.drop()
  one.engine.left()
  assert.deepEqual([one.credential.held.copies, one.credential.held.givenUp], [['u1'], ['u1']])

  await one.engine.stop()

  // At the next start it is deleted, before the same person sees anything of it.
  disk.broken = false
  const next = run()
  next.signedIn('u1')
  disk.calls.length = 0
  next.engine.follow()
  assert.equal((await json(await next.page())).of, 'u1')
  assert.deepEqual(disk.names(), ['forget discard u1', 'open u1'])
  assert.deepEqual([disk.people.get('u1'), next.credential.held.givenUp], [{ unsent: 0 }, []])
})

test('what the person was not shown is not deleted: they stay signed in, nothing is given up, and they can be asked again', async (t) => {
  for (const how of ['discard', 'everything'] as const) {
    const { disk, run } = device(t)
    const { engine, credential, processes, signedIn, page } = run()
    signedIn('u1')
    engine.follow()
    await page()
    Object.assign(disk.people.get('u1')!, { unsent: 2, other: true })
    await assert.rejects(engine.leave(false, how, nowhere), refused('unsent'))
    assert.equal(engine.state, 'open')
    assert.equal((await json(await page())).of, 'u1')
    // The engine was asked once, and stayed as it was.
    assert.deepEqual([disk.names(), processes.length], [['open u1', `signOut ${how}`], 1])
    assert.deepEqual([credential.held.user, credential.held.givenUp, credential.held.leaving], ['u1', [], null])
    assert.equal(disk.people.get('u1')!.unsent, 2)
    // They were shown it now.
    disk.people.get('u1')!.other = false
    await engine.leave(false, how, nowhere)
    assert.deepEqual([[...disk.people.keys()], credential.held.copies, credential.held.givenUp], [[], [], []])
  }
})

test('the engine fails at first and then says that it is not what the person was shown: they stay too', async (t) => {
  const { disk, run } = device(t)
  const { engine, credential, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  Object.assign(disk.people.get('u1')!, { unsent: 2, other: true })
  disk.refuses['signOut'] = ['failed']
  await assert.rejects(engine.leave(false, 'discard', nowhere), refused('unsent'))
  assert.deepEqual([credential.held.user, credential.held.givenUp, credential.held.leaving], ['u1', [], null])
  assert.equal((await json(await page())).of, 'u1')
  assert.equal(disk.people.get('u1')!.unsent, 2)
})

test('ended by the person before the second try of a deletion: nothing is deleted, and they stay', async (t) => {
  const { disk, run } = device(t)
  const { engine, credential, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  disk.people.get('u1')!.unsent = 2
  disk.refuses['signOut'] = ['failed']
  let go = () => {}
  disk.holds['close'] = new Promise<void>((resolve) => (go = resolve))
  const stop = new AbortController()
  const leaving = engine.leave(false, 'discard', nowhere, { stop: stop.signal })
  await until(() => disk.names().includes('close'))
  stop.abort()
  go()
  await assert.rejects(leaving, refused('canceled'))
  assert.equal((await json(await page())).of, 'u1')
  assert.deepEqual([disk.people.get('u1'), credential.held.givenUp], [{ unsent: 2 }, []])
})

test('a damaged account goes only with everything, which is never on the disk', async (t) => {
  const { disk, run, file } = device(t)
  disk.people.set('u1', { unsent: 1, damaged: true })
  const { engine, credential, signedIn } = run()
  signedIn('u1')
  await assert.rejects(engine.leave(false, 'discard', nowhere), refused('unsent'))
  assert.deepEqual([disk.people.has('u1'), credential.held.user, credential.held.givenUp, credential.held.leaving], [true, 'u1', [], null])
  let go = () => {}
  disk.holds['forget'] = new Promise<void>((resolve) => (go = resolve))
  const leaving = engine.leave(true, 'everything', nowhere)
  await until(() => disk.names().includes('forget everything u1'))
  assert.deepEqual((JSON.parse(file()) as { leaving: unknown }).leaving, { keep: true, discard: true })
  assert.doesNotMatch(file(), /everything/)
  go()
  await leaving
  assert.deepEqual([[...disk.people.keys()], credential.held.copies], [[], []])
})

test('everything holds for its one call: what is left is only discarded later, and not what the person was not shown', async (t) => {
  const { disk, run, file } = device(t)
  const one = run()
  one.signedIn('u1')
  one.engine.follow()
  await one.page()
  Object.assign(disk.people.get('u1')!, { unsent: 1, other: true })
  // Both calls of the sign-out come to nothing.
  disk.refuses = { signOut: ['failed'], forget: ['failed'] }
  await one.engine.leave(false, 'everything', nowhere)
  assert.deepEqual(disk.names().slice(1), ['signOut everything', 'close', 'forget everything u1'])
  assert.deepEqual(one.credential.held.givenUp, ['u1'])
  assert.doesNotMatch(file(), /everything/)
  one.credential.drop()
  one.engine.left()
  await until(() => disk.names().includes('forget discard u1'))
  await one.engine.stop()

  // The same person is here again, and has it.
  const next = run()
  next.signedIn('u1')
  disk.calls.length = 0
  next.engine.follow()
  assert.equal((await json(await next.page())).of, 'u1')
  assert.deepEqual(disk.names(), ['forget discard u1', 'open u1'])
  assert.deepEqual([disk.people.get('u1')!.unsent, next.credential.held.givenUp], [1, []])
})

test('files that cannot be deleted now do not hold up a sign-out, and go later', async (t) => {
  const { disk, run } = device(t)
  const { engine, credential, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  disk.people.get('u1')!.held = true
  await engine.leave(false, 'send', nowhere)
  credential.drop()
  engine.left()
  await until(() => disk.names().includes('forget u1'))
  assert.deepEqual(credential.held.copies, ['u1'])
  delete disk.people.get('u1')!.held
  engine.follow()
  await until(() => credential.held.copies.length === 0)
})

test('the app ends in the middle of a sign-out: the next start ends it, but never over unsent text', async (t) => {
  const { disk, run } = device(t)
  for (const [unsent, discard, ends, other] of [[0, false, true], [2, false, false], [2, true, true], [2, true, false, true]] as const) {
    disk.people = new Map([['u1', { unsent, other: other ?? false }]])
    const { engine, credential, signedIn, page } = run()
    signedIn('u1')
    credential.change({ copies: ['u1'], leaving: { keep: true, discard } })
    assert.deepEqual(await engine.unfinished(), ends ? { keep: true } : null)
    if (ends) credential.drop()
    engine.left()
    assert.equal(credential.held.leaving, null)
    assert.equal(disk.people.has('u1'), !ends)
    if (!ends) {
      assert.equal((await json(await page())).of, 'u1')
      assert.deepEqual([credential.held.user, credential.held.givenUp], ['u1', []])
      // And the page can ask again.
      await assert.rejects(engine.leave(false, undefined, nowhere), refused('unsent'))
    }
    await engine.stop()
    credential.change({ user: null, refresh: null, copies: [], givenUp: [] })
  }
})

test('the engine does not answer when a sign-out is finished at the start: the start goes on, and with a new process so does the account', async (t) => {
  const { disk, run } = device(t)
  const { unfinished } = accountTimes
  accountTimes.unfinished = 200
  t.after(() => (accountTimes.unfinished = unfinished))
  for (const [discard, silent] of [[false, ['signOut']], [true, ['signOut', 'close', 'forget']], [true, ['open', 'forget']]] as const) {
    disk.people = new Map([['u1', { unsent: 0 }]])
    disk.silent = [...silent]
    const { engine, credential, processes, signedIn, page } = run()
    signedIn('u1')
    credential.change({ copies: ['u1'], leaving: { keep: true, discard } })
    const began = Date.now()
    assert.deepEqual(await engine.unfinished(), discard ? { keep: true } : null)
    assert.ok(Date.now() - began < 1_500)
    disk.silent = []
    if (discard) credential.drop()
    engine.left()
    if (discard) await until(() => credential.held.copies.length === 0)
    else assert.equal((await json(await page())).of, 'u1')
    assert.equal(processes.length, 2)
    assert.equal(disk.people.has('u1'), !discard)
    await engine.stop()
    credential.change({ user: null, refresh: null, copies: [], givenUp: [] })
  }
})

test('the system does not say how the network is: the account opens all the same, and hears of it later', async (t) => {
  const { disk, state, run } = device(t)
  let answer = (_: never) => {}
  state.away = new Promise<never>((resolve) => (answer = resolve))
  const { engine, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  assert.equal((await json(await page())).of, 'u1')
  // It goes past no proxy, and takes nothing large, before that is known.
  const [, { proxy, metered }] = disk.calls[0]!
  assert.deepEqual([proxy, metered], ['unknown', true])
  assert.deepEqual(disk.names(), ['open u1'])
  answer('http://proxy.example:1' as never)
  await until(() => disk.names().includes('event networkBack'))
  assert.deepEqual(disk.calls[1], ['event', { event: 'proxy', proxy: 'http://proxy.example:1' }])
})

test('proxy, metered and the network that is back are told once, in this order', async (t) => {
  const { disk, state, run } = device(t)
  const { engine, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  disk.calls.length = 0
  await engine.look(false)
  assert.equal(disk.calls.length, 0)
  state.proxy = 'http://proxy.example:1'
  state.metered = true
  await engine.look(true)
  engine.inFront()
  await until(() => disk.calls.length === 4)
  assert.deepEqual(disk.calls.map(([, body]) => body), [{ event: 'proxy', proxy: 'http://proxy.example:1' }, { event: 'metered', on: true }, { event: 'networkBack' }, { event: 'inFront' }])
})

test('keeping, removing and saving a space; refusals have no more than their word', async (t) => {
  const { disk, news, run } = device(t)
  const { engine, processes, signedIn, page } = run()
  signedIn('u1')
  engine.follow()
  await page()
  await engine.set('s2', true, false)
  disk.refuses['drop'] = ['unsent']
  await assert.rejects(engine.set('s1', false, false), (error) => refused('unsent')(error) && !String(error).includes('somebody'))
  // No room for a copy: the page says so (server-spaces-offline.md §7). Any other word is no more than failed.
  disk.refuses['keep'] = ['disk_full', 'offline']
  await assert.rejects(engine.set('s3', true, false), (error) => refused('disk_full')(error) && !String(error).includes('somebody'))
  await assert.rejects(engine.set('s3', true, false), refused('failed'))
  disk.calls.splice(-2)
  await engine.set('s1', false, true)
  assert.deepEqual(disk.calls.slice(-3), [['keep', { space: 's2' }], ['drop', { space: 's1', sure: false }], ['drop', { space: 's1', sure: true }]])
  await assert.rejects(engine.export('s1', async () => null), refused('canceled'))
  await engine.export('s1', async () => '/a/new')
  assert.deepEqual(disk.calls.at(-1), ['export', { space: 's1', dir: '/a/new' }])
  news.length = 0
  processes[0]!.say({ type: 'changed' })
  await until(() => news.length === 1)
})
