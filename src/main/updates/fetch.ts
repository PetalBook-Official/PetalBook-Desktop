// Fetches the list, and packages with resume. The request itself is given to it.
import { createWriteStream } from 'node:fs'
import { rename, rm, stat, statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { maxList, type Package, Refused } from './list.ts'
import { hashFile, isWhole } from './state.ts'

export interface RequestOptions {
  headers: Record<string, string>
  signal: AbortSignal
  // Never followed: the address is the one that was built in. Only the requests to the
  // second source replace this (service.ts).
  redirect: 'error'
  credentials: 'omit'
  cache: 'no-store'
}
export type Fetch = (url: string, options: RequestOptions) => Promise<Response>

// No answer, or not all of it: nothing is wrong with what is there.
export class Offline extends Error {}

// slow: less than `bytes` in each of so many spells one after the other. 16 KB/s for ten
// minutes is well below what GitHub gives where it is slowest (50 KB/s measured in China).
export const limits = { list: 30_000, silence: 60_000, slow: { every: 60_000, times: 10, bytes: 60 * 16_000 } }

const options = (signal: AbortSignal, headers: Record<string, string> = {}): RequestOptions => ({
  headers: { 'accept-encoding': 'identity', ...headers },
  signal,
  redirect: 'error',
  credentials: 'omit',
  cache: 'no-store',
})

export async function fetchList(fetch: Fetch, url: string, stop: AbortSignal): Promise<string> {
  try {
    const response = await fetch(url, options(AbortSignal.any([stop, AbortSignal.timeout(limits.list)])))
    if (!response.ok || !response.body) throw new Offline(`the list was not served (HTTP ${response.status})`)
    const parts: Uint8Array[] = []
    let size = 0
    for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.length
      if (size > maxList) throw new Refused('the list is too large')
      parts.push(part)
    }
    return Buffer.concat(parts).toString('utf8')
  } catch (error) {
    throw error instanceof Refused || error instanceof Offline ? error : new Offline(said(error))
  }
}

const said = (error: unknown) => (error instanceof Error ? error.message : String(error))
const sizeOf = (file: string) => stat(file).then((s) => s.size, () => 0)

// Brings a package to `file`, where it only ever is whole and with its hash.
// What has arrived stays in <file>.part for the next try, at whatever source.
// elsewhere: it can be had there, so a server that stays very slow is given up.
export async function fetchPackage(fetch: Fetch, url: string, want: Package, file: string, stop: AbortSignal, progress: (part: number) => void, elsewhere = false): Promise<void> {
  if ((await sizeOf(file)) === want.size && (await isWhole({ file, sha512: want.sha512 }))) return
  await rm(file, { force: true })
  const part = `${file}.part`
  let from = await sizeOf(part)
  if (from > want.size) {
    await rm(part)
    from = 0
  }
  const resumed = from > 0
  if (from < want.size) {
    const { bavail, bsize } = await statfs(dirname(file))
    if (bavail * bsize < want.size - from) throw Object.assign(new Error('the disk is full'), { code: 'ENOSPC' })
    await receive(fetch, url, want, part, from, stop, progress, elsewhere)
  }
  if ((await sizeOf(part)) !== want.size) throw new Offline('the download ended early')
  if ((await hashFile(part)) !== want.sha512) {
    await rm(part)
    // What was there before may be what is wrong.
    if (resumed) return fetchPackage(fetch, url, want, file, stop, progress, elsewhere)
    throw new Refused('the package is not the one of the list')
  }
  await rename(part, file)
}

async function receive(fetch: Fetch, url: string, want: Package, part: string, from: number, stop: AbortSignal, progress: (part: number) => void, elsewhere: boolean): Promise<void> {
  const quiet = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const heard = () => {
    clearTimeout(timer)
    timer = setTimeout(() => quiet.abort(new Error('the server went silent')), limits.silence)
  }
  heard()
  const { every, times, bytes } = limits.slow
  let lately = 0
  let slow = 0
  const pace = setInterval(() => {
    slow = lately < bytes ? slow + 1 : 0
    lately = 0
    if (elsewhere && slow >= times) quiet.abort(new Error('the server stayed very slow'))
  }, every)
  try {
    const signal = AbortSignal.any([stop, quiet.signal])
    const response = await fetch(url, options(signal, from > 0 ? { range: `bytes=${from}-` } : {}))
    if (!response.ok || !response.body) {
      // 416: what is there cannot be continued.
      if (from > 0 && response.status === 416) await rm(part, { force: true })
      throw new Offline(`the package was not served (HTTP ${response.status})`)
    }
    // A server that knows no ranges, or answers another one, sends it all again.
    const goesOn = response.status === 206 && (response.headers.get('content-range') ?? '').startsWith(`bytes ${from}-`)
    if (response.status === 206 && !goesOn) throw new Offline('the server answered another range')
    let got = goesOn ? from : 0
    const count = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        heard()
        got += chunk.length
        lately += chunk.length
        if (got > want.size) return done(new Refused('the package is larger than the list says'))
        progress(got / want.size)
        done(null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(response.body as never), count, createWriteStream(part, { flags: goesOn ? 'a' : 'w', mode: 0o600 }), { signal })
  } catch (error) {
    if (error instanceof Refused) await rm(part, { force: true })
    // An error of the file has the call that failed; the rest is the network's.
    const { syscall } = error as NodeJS.ErrnoException
    const own = error instanceof Refused || error instanceof Offline || ['open', 'write', 'close', 'unlink'].includes(syscall ?? '')
    throw own ? error : new Offline(said(error))
  } finally {
    clearTimeout(timer)
    clearInterval(pace)
  }
}
