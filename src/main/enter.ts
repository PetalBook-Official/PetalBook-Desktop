// How the window gets in: a ticket, asked for with the secret, traded at
// /app/enter for the cookie (Core's docs/api.md, --app-launch).
import { request } from 'node:http'
import type { Ready } from './engine.ts'

export const originOf = (ready: Ready): string => `http://${ready.address}`

// Asked for with node:http and not with fetch, which in Electron's main process
// has failed to load ("reading 'markResourceTiming'") with the engine ready. An
// agent of its own takes no proxy from the environment, and no redirect is
// followed: the secret goes to the engine's address alone.
function post(url: string, secret: string, signal: AbortSignal): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', agent: false, signal, headers: { authorization: `Bearer ${secret}` } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (part: string) => (body += part))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

export async function enterUrl(ready: Ready, limit = 10_000): Promise<string> {
  const { status, body } = await post(`${originOf(ready)}/app/ticket`, ready.secret, AbortSignal.timeout(limit))
  if (status < 200 || status >= 300) throw new Error(`the engine refused a ticket (HTTP ${status})`)
  const { ticket } = JSON.parse(body) as { ticket: string }
  return `${originOf(ready)}/app/enter?ticket=${encodeURIComponent(ticket)}`
}
