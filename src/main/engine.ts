// The supervisor of the engine process (apps.md §6.3): it starts the engine
// with a new secret on stdin, waits for the ready line, and stops it by closing
// stdin. It knows nothing of Electron; the process, the port and the clock are
// given to it.
import { randomBytes } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'

export interface EngineProcess {
  stdin: Writable | null
  stdout: Readable | null
  stderr: Readable | null
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  kill(signal: 'SIGKILL'): unknown
  pid?: number | undefined
}

export interface Clock {
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(timer: unknown): void
}

export interface Ports {
  current(): number
  renew(): Promise<number>
  free(port: number): Promise<boolean>
}

export interface SupervisorOptions {
  spawn: (port: number) => EngineProcess
  ports: Ports
  clock?: Clock
  onCrash?: (reason: string) => void
}

export type EngineState = 'idle' | 'starting' | 'ready' | 'stopping' | 'stopped' | 'crashed'

export interface Ready {
  address: string
  port: number
  version: string
  secret: string
}

// waited: an engine that took this long to give up has itself waited for the
// data directory (PETALBOOK_LOCK_WAIT), so starting it again would only keep
// the person waiting.
export const times = { ready: 30_000, waited: 10_000, grace: 2_000, stop: 15_000, retryDelay: 1_000, retries: 3 }

const api = 1
const maxReadyLine = 4096
const maxLines = 200
const maxLine = 2000

const realClock: Clock = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
}

interface Child {
  process: EngineProcess
  exited: Promise<string>
}

// Nothing went wrong but the time: this computer may only be slow.
export class TooLate extends Error {}

type Attempt = { ready: Ready } | { failed: string; exited: boolean; waited?: boolean; late?: boolean }

export class Supervisor {
  state: EngineState = 'idle'
  private readonly options: SupervisorOptions
  private readonly clock: Clock
  private readonly lines: string[] = []
  private child: Child | undefined
  private current: Ready | undefined
  private starting: Promise<Ready> | undefined
  private stopping: Promise<void> | undefined
  private stopAsked = false
  private wake: (() => void) | undefined

  constructor(options: SupervisorOptions) {
    this.options = options
    this.clock = options.clock ?? realClock
  }

  // The running engine, or undefined when there is none.
  get ready(): Ready | undefined {
    return this.state === 'ready' ? this.current : undefined
  }

  // Where the engine listens, or listened last: the origin of the pages shown.
  get address(): string | undefined {
    return this.current?.address
  }

  // The last lines the engine wrote to stderr, without query strings.
  tail(): string[] {
    return [...this.lines]
  }

  start(): Promise<Ready> {
    if (this.state === 'ready' && this.current) return Promise.resolve(this.current)
    if (this.state === 'starting' && this.starting) return this.starting
    if (this.state === 'stopping') return Promise.reject(new Error('the engine is being stopped'))
    this.state = 'starting'
    this.stopAsked = false
    this.stopping = undefined
    this.starting = this.run().catch((error: unknown) => {
      // Also when no process or port could be had, so that Restart tries again.
      if (this.state === 'starting') this.state = 'crashed'
      throw error
    })
    return this.starting
  }

  // Ends the engine's stdin, waits, and kills it after the timeout. Called
  // again while it runs, it returns the same promise.
  stop(timeout = times.stop): Promise<void> {
    if (this.stopping) return this.stopping
    this.stopAsked = true
    this.state = 'stopping'
    this.wake?.()
    const child = this.child
    this.stopping = (child ? this.end(child, timeout) : Promise.resolve()).then(() => {
      this.state = 'stopped'
    })
    return this.stopping
  }

  private async run(): Promise<Ready> {
    let port = this.options.ports.current()
    let renewed = false
    let exits = 0
    for (;;) {
      const result = await this.attempt(port)
      if (this.stopAsked) throw new Error('the engine was stopped while starting')
      if ('ready' in result) {
        this.state = 'ready'
        return result.ready
      }
      if (result.exited) {
        if (!result.waited && exits++ < times.retries) {
          await this.delay(times.retryDelay)
          if (this.stopAsked) throw new Error('the engine was stopped while starting')
          continue
        }
        if (!renewed && !(await this.options.ports.free(port))) {
          port = await this.options.ports.renew()
          this.log(`the port was taken; now using ${port}`)
          renewed = true
          exits = 0
          continue
        }
      }
      this.state = 'crashed'
      throw result.late ? new TooLate(result.failed) : new Error(result.failed)
    }
  }

  private async attempt(port: number): Promise<Attempt> {
    const secret = randomBytes(32).toString('base64url')
    const process = this.options.spawn(port)
    const exited = new Promise<string>((resolve) => {
      process.once('exit', (code, signal) => resolve(signal ? `signal ${signal}` : `exit code ${code}`))
      process.on('error', (error) => {
        this.log(error.message)
        // Without a process there is no exit to wait for.
        if (process.pid === undefined) resolve(error.message)
      })
    })
    const child: Child = { process, exited }
    this.child = child
    void exited.then(() => {
      if (this.child === child) this.child = undefined
    })
    this.collect(process.stderr)
    process.stdin?.on('error', () => {})
    process.stdin?.write(`${secret}\n`)

    let waited = false
    const waiting = this.clock.setTimeout(() => (waited = true), times.waited)
    let timer: unknown
    const line = await Promise.race([
      firstLine(process.stdout),
      exited.then(() => ({ exit: true }) as const),
      new Promise<{ late: true }>((resolve) => {
        timer = this.clock.setTimeout(() => resolve({ late: true }), times.ready)
      }),
    ])
    this.clock.clearTimeout(timer)
    this.clock.clearTimeout(waiting)

    let failed: string
    // No line, because it exited or its output ended on the way there.
    if (line === null || (typeof line === 'object' && 'exit' in line)) {
      await this.end(child, times.grace)
      return { failed: 'the engine stopped before it was ready', exited: true, waited }
    }
    if (typeof line === 'object') failed = 'the engine did not become ready in time'
    else {
      const answer = readReady(line, `127.0.0.1:${port}`)
      if (typeof answer === 'string') failed = answer
      else {
        const ready = { address: `127.0.0.1:${port}`, port, version: answer.version, secret }
        this.current = ready
        process.stdout?.resume()
        void exited.then((how) => {
          if (this.stopAsked || this.current !== ready) return
          this.state = 'crashed'
          this.log(`the engine stopped: ${how}`)
          this.options.onCrash?.(how)
        })
        return { ready }
      }
    }
    await this.end(child, times.grace)
    return { failed, exited: false, late: typeof line === 'object' }
  }

  private async end(child: Child, timeout: number): Promise<void> {
    child.process.stdin?.end()
    const timer = this.clock.setTimeout(() => child.process.kill('SIGKILL'), timeout)
    await child.exited
    this.clock.clearTimeout(timer)
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.wake = undefined
        this.clock.clearTimeout(timer)
        resolve()
      }
      const timer = this.clock.setTimeout(done, ms)
      this.wake = done
    })
  }

  private log(line: string): void {
    this.lines.push(stripQueries(line.slice(0, maxLine)))
    if (this.lines.length > maxLines) this.lines.shift()
  }

  private collect(stream: Readable | null): void {
    let rest = ''
    stream?.setEncoding('utf8')
    stream?.on('data', (chunk: string) => {
      const parts = (rest + chunk).split('\n')
      rest = parts.pop() ?? ''
      if (rest.length > maxLine) {
        parts.push(rest)
        rest = ''
      }
      for (const part of parts) this.log(part.replace(/\r$/, ''))
    })
    stream?.on('end', () => {
      if (rest) this.log(rest)
      rest = ''
    })
  }
}

export function stripQueries(line: string): string {
  return line.replace(/(\S)\?[^\s"']+/g, '$1?…')
}

// firstLine reads up to the first line end, or gives up after maxReadyLine
// bytes (returned as they are, and refused); null when the stream ends first.
function firstLine(stream: Readable | null): Promise<string | null> {
  return new Promise((resolve) => {
    if (!stream) return resolve(null)
    let text = ''
    const done = (value: string | null) => {
      stream.off('data', data)
      stream.off('end', end)
      resolve(value)
    }
    const data = (chunk: Buffer | string) => {
      text += chunk.toString()
      const at = text.indexOf('\n')
      if (at >= 0) done(text.slice(0, at))
      else if (text.length > maxReadyLine) done(text)
    }
    const end = () => done(null)
    stream.on('data', data)
    stream.on('end', end)
  })
}

// readReady returns the version told, or why the line is refused.
function readReady(line: string, address: string): { version: string } | string {
  let value: unknown
  try {
    value = line.length <= maxReadyLine ? JSON.parse(line) : undefined
  } catch {
    value = undefined
  }
  if (typeof value !== 'object' || value === null) return "the engine's first line was not a ready line"
  const { ready, version, api: told } = value as Record<string, unknown>
  if (told !== api) return `the engine speaks another version of the launch protocol (${String(told).slice(0, 20)})`
  if (ready !== address) return 'the engine listens on another address than the one asked for'
  return { version: typeof version === 'string' ? version.slice(0, 100) : '' }
}
