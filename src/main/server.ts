// The app's own requests to the server: in a session of their own, in memory, so
// that neither the page's cookies are sent nor any of an answer's is kept.
import { app, net, session } from 'electron'
import type { Server } from './appSignIn.ts'

// How long an answer may take.
const patience = 20_000

export function serverAt(origin: string, os: string): Server {
  return {
    origin,
    async ask(method, path, { headers = {}, json, form, signal }) {
      const limit = AbortSignal.any([signal, AbortSignal.timeout(patience)])
      limit.throwIfAborted()
      const body = json ? JSON.stringify(json) : form ? new URLSearchParams(form).toString() : null
      // Not fetch(), whose answer does not say what cookies it sets.
      const request = net.request({ method, url: `${origin}${path}`, session: session.fromPartition('app-sign-in'), redirect: 'error', credentials: 'omit' })
      const all = { 'petalbook-client': `desktop/${app.getVersion()} (os ${os})`, ...(body === null ? {} : { 'content-type': json ? 'application/json' : 'application/x-www-form-urlencoded' }), ...headers }
      for (const [name, value] of Object.entries(all)) request.setHeader(name, value)
      const abort = () => request.abort()
      limit.addEventListener('abort', abort)
      try {
        return await new Promise((resolve, reject) => {
          request.on('error', reject)
          request.on('abort', () => reject(new Error('no answer in time')))
          request.on('response', (response) => {
            const parts: Buffer[] = []
            response.on('data', (part: Buffer) => parts.push(part))
            response.on('error', reject)
            response.on('aborted', () => reject(new Error('the answer was cut off')))
            response.on('end', () => {
              let said: unknown = null
              try {
                said = JSON.parse(Buffer.concat(parts).toString('utf8'))
              } catch {
                // None of the server's.
              }
              resolve({ status: response.statusCode, json: typeof said === 'object' ? (said as Record<string, unknown> | null) : null, cookies: [response.headers['set-cookie'] ?? []].flat() })
            })
          })
          if (body === null) request.end()
          else request.end(body)
        })
      } finally {
        limit.removeEventListener('abort', abort)
      }
    },
  }
}
