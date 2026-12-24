import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Supervisor, TooLate, type SupervisorOptions } from '../src/main/engine.ts'
import { ManualClock } from './clock.ts'

const fake = fileURLToPath(new URL('./fake-engine.ts', import.meta.url))
const children: ChildProcess[] = []
const dirs: string[] = []
afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup(mode: string, over: Partial<SupervisorOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pb-engine-'))
  dirs.push(dir)
  const clock = new ManualClock()
  const crashes: string[] = []
  let port = 20001
  const supervisor = new Supervisor({
    spawn: (p) => {
      const c = spawn(process.execPath, [fake, mode, String(p), dir], { stdio: 'pipe' })
      children.push(c)
      return c
    },
    ports: {
      current: () => port,
      renew: async () => (port = 20002),
      free: async (p) => !(mode === 'port-taken' && p === 20001),
    },
    clock,
    onCrash: (reason) => crashes.push(reason),
    ...over,
  })
  const record = (n: number) => JSON.parse(readFileSync(join(dir, `started-${n}.json`), 'utf8'))
  const starts = () => readdirSync(dir).filter((f) => f.startsWith('started-')).length
  return { supervisor, clock, crashes, dir, record, starts }
}

// until waits for something the child does, in real time.
async function until(what: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (what()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail(`never happened: ${message}`)
}
const allGone = () => children.every((c) => c.exitCode !== null || c.signalCode !== null)

test('ready: the secret is the first line of stdin, 43 characters, and nowhere else', async () => {
  const s = setup('ready')
  const ready = await s.supervisor.start()
  assert.equal(s.supervisor.state, 'ready')
  assert.deepEqual([ready.address, ready.version, ready.port], ['127.0.0.1:20001', 'v0.0.0-fake', 20001])
  const got = s.record(1)
  assert.equal(got.secret, ready.secret)
  assert.match(got.secret, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(JSON.stringify([got.argv, got.env]).includes(got.secret), false)
  await until(() => s.supervisor.tail().length > 0, 'a log line')
  assert.equal(s.supervisor.tail().join('\n').includes('SECRETTICKET'), false)
  await s.supervisor.stop()
  assert.equal(s.supervisor.state, 'stopped')
})

test('slow: not ready within 30 s ends the start and leaves no child', async () => {
  const s = setup('silent')
  const started = s.supervisor.start()
  const failed = assert.rejects(started, (error: Error) => error instanceof TooLate && /did not become ready/.test(error.message))
  await until(() => s.starts() === 1, 'the secret')
  s.clock.advance(29_999)
  assert.equal(s.supervisor.state, 'starting')
  s.clock.advance(1)
  // It ignores the end of its input, so it is killed after the grace time.
  await until(() => s.clock.pending().includes(2000), 'the grace time')
  s.clock.advance(2000)
  await failed
  assert.equal(s.supervisor.state, 'crashed')
  assert.equal(allGone(), true)
  assert.equal(s.starts(), 1)
})

for (const [mode, why] of [
  ['garbage', /first line/],
  ['endless', /first line/],
  ['api2', /version/],
  ['other-address', /address/],
] as const) {
  test(`a wrong ready line (${mode}) is refused`, async () => {
    const s = setup(mode)
    await assert.rejects(s.supervisor.start(), why)
    assert.equal(s.supervisor.state, 'crashed')
    assert.equal(allGone(), true)
  })
}

test('early exit: tried again three times, a second apart, then given up', async () => {
  const s = setup('exit')
  const failed = assert.rejects(s.supervisor.start(), /stopped before it was ready/)
  for (let n = 1; n <= 3; n++) {
    await until(() => s.starts() === n && s.clock.pending().includes(1000), `retry ${n}`)
    s.clock.advance(1000)
  }
  await failed
  assert.equal(s.starts(), 4)
  assert.equal(s.supervisor.state, 'crashed')
  assert.match(s.supervisor.tail().join('\n'), /something is wrong/)
})

test('a locked data directory succeeds on a retry, on the same port', async () => {
  const s = setup('locked-twice')
  const started = s.supervisor.start()
  for (let n = 1; n <= 2; n++) {
    await until(() => s.starts() === n && s.clock.pending().includes(1000), `retry ${n}`)
    s.clock.advance(1000)
  }
  assert.equal((await started).port, 20001)
  await s.supervisor.stop()
})

test('an engine that waited for the data directory itself is not started again', async () => {
  const children: ReturnType<typeof spawn>[] = []
  const s = setup('ready', {
    spawn: () => {
      const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: 'pipe' })
      children.push(child)
      return child
    },
  })
  const failed = assert.rejects(s.supervisor.start(), /stopped before it was ready/)
  await until(() => children.length === 1 && s.clock.pending().includes(10_000), 'the wait')
  s.clock.advance(10_000)
  children[0]!.kill('SIGKILL')
  await failed
  assert.equal(children.length, 1)
  assert.equal(s.supervisor.state, 'crashed')
})

test('a port still taken after the retries leads to a new one', async () => {
  const s = setup('port-taken')
  const started = s.supervisor.start()
  for (let n = 1; n <= 3; n++) {
    await until(() => s.starts() === n && s.clock.pending().includes(1000), `retry ${n}`)
    s.clock.advance(1000)
  }
  assert.equal((await started).port, 20002)
  await s.supervisor.stop()
})

test('stop ends stdin and waits for the engine; two stops at once are one', async () => {
  const s = setup('ready')
  await s.supervisor.start()
  const a = s.supervisor.stop()
  const b = s.supervisor.stop()
  assert.equal(a, b)
  assert.equal(s.supervisor.state, 'stopping')
  await a
  assert.equal(existsSync(join(s.dir, 'ended-1')), true)
  assert.equal(s.supervisor.state, 'stopped')
  assert.deepEqual(s.crashes, [])
})

test('an engine that ignores the end of stdin is killed at 15 s', async () => {
  const s = setup('ignore-stdin')
  await s.supervisor.start()
  const stopped = s.supervisor.stop()
  s.clock.advance(14_999)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(allGone(), false)
  s.clock.advance(1)
  await stopped
  assert.equal(children[0]?.signalCode, 'SIGKILL')
  assert.deepEqual(s.crashes, [])
})

test('stop while starting ends the start without a retry', async () => {
  const s = setup('silent')
  const failed = assert.rejects(s.supervisor.start(), /stopped/)
  await until(() => s.starts() === 1, 'the secret')
  const stopped = s.supervisor.stop()
  s.clock.advance(15_000)
  await Promise.all([stopped, failed])
  assert.equal(s.supervisor.state, 'stopped')
  assert.equal(s.starts(), 1)
  assert.equal(allGone(), true)
})

test('an exit after ready is a crash, and a restart uses a new secret', async () => {
  const s = setup('crash-later')
  const first = await s.supervisor.start()
  await until(() => s.crashes.length === 1, 'the crash')
  assert.equal(s.supervisor.state, 'crashed')
  const second = await s.supervisor.start()
  assert.notEqual(first.secret, second.secret)
  await s.supervisor.stop()
})

test('a program that cannot be started is reported like an early exit', async () => {
  const clock = new ManualClock()
  const s = setup('ready', { clock, spawn: () => spawn('/nonexistent/petalbook-engine', [], { stdio: 'pipe' }) })
  const failed = assert.rejects(s.supervisor.start(), /stopped before it was ready/)
  for (let n = 1; n <= 3; n++) {
    await until(() => clock.pending().includes(1000), `retry ${n}`)
    clock.advance(1000)
  }
  await failed
  assert.match(s.supervisor.tail().join('\n'), /ENOENT/)
})

test('no port to be had: the start fails, and can be tried again', async () => {
  const s = setup('ready', { spawn: () => { throw new Error('no process') } })
  await assert.rejects(s.supervisor.start(), /no process/)
  assert.equal(s.supervisor.state, 'crashed')
  await assert.rejects(s.supervisor.start(), /no process/)
})
