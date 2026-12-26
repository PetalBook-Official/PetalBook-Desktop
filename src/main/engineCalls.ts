// What the shell and the engine of an account say to each other over loopback
// (Core's docs/api.md, "The engine of an account"). Node's own http: it goes
// through no proxy, and it waits as long as a sending takes.
import { type IncomingMessage, request } from 'node:http'
import { Readable } from 'node:stream'
import type { Ready } from './engine.ts'

// Words of the engine's, and two more. `gone`: no engine, or it went without an
// answer. `late`: none came in the time given.
export class Fault extends Error {
  readonly word: string
  constructor(word: string, message = word) {
    super(message)
    this.word = word
  }
}

export interface PageRequest {
  method: string
  // With the query.
  path: string
  headers: Headers
  body: Buffer | null
  signal?: AbortSignal | undefined
}
export interface PageAnswer {
  status: number
  headers: Headers
  body: ReadableStream<Uint8Array> | null
}

type Sent = { method: string; path: string; headers?: Record<string, string>; body?: Buffer | string | null; signal?: AbortSignal | undefined }

function send({ port, secret }: Ready, { method, path, headers = {}, body = null, signal }: Sent): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const asked = request({
      host: '127.0.0.1',
      port,
      method,
      path,
      // One connection for each: none is kept that the engine has closed.
      agent: false,
      headers: { ...headers, authorization: `Bearer ${secret}`, ...(body === null ? {} : { 'content-length': Buffer.byteLength(body) }) },
      ...(signal ? { signal } : {}),
    })
    asked.on('response', resolve)
    asked.on('error', reject)
    asked.end(body ?? undefined)
  })
}

// Rejects with a Fault.
export async function call(ready: Ready, name: string, body: object | null = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
  let status = 0
  let text = ''
  try {
    const answer = await send(ready, {
      method: body ? 'POST' : 'GET',
      path: `/account/${name}`,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      signal,
    })
    status = answer.statusCode ?? 0
    for await (const part of answer.setEncoding('utf8')) text += part as string
  } catch {
    throw new Fault(signal?.aborted ? 'late' : 'gone')
  }
  let said: Record<string, unknown> | null = null
  try {
    said = JSON.parse(text) as Record<string, unknown> | null
  } catch {
    // Handled below.
  }
  if (status === 200 && said) return said
  throw new Fault(typeof said?.['code'] === 'string' ? said['code'] : 'failed', typeof said?.['message'] === 'string' ? said['message'] : `answered ${status}`)
}

// The page's own headers that count; its cookies and what else it says are not
// for the engine.
const passed = ['accept', 'accept-language', 'range', 'if-range', 'content-type', 'petalbook-request']

export async function forPage(ready: Ready, { method, path, headers, body, signal }: PageRequest): Promise<PageAnswer> {
  const given = Object.fromEntries(passed.flatMap((name) => (headers.has(name) ? [[name, headers.get(name)!]] : [])))
  const answer = await send(ready, { method, path, headers: given, body, signal })
  const back = new Headers()
  for (const [name, values] of Object.entries(answer.headersDistinct)) for (const value of values ?? []) back.append(name, value)
  // They are of this connection.
  for (const name of ['connection', 'keep-alive', 'transfer-encoding']) back.delete(name)
  return { status: answer.statusCode ?? 502, headers: back, body: Readable.toWeb(answer) as ReadableStream<Uint8Array> }
}
