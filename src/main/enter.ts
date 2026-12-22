// How the window gets in: a ticket, asked for with the secret, traded at
// /app/enter for the cookie (Core's docs/api.md, --app-launch).
import type { Ready } from './engine.ts'

export const originOf = (ready: Ready): string => `http://${ready.address}`

export async function enterUrl(ready: Ready): Promise<string> {
  const res = await fetch(`${originOf(ready)}/app/ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ready.secret}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`the engine refused a ticket (HTTP ${res.status})`)
  const { ticket } = (await res.json()) as { ticket: string }
  return `${originOf(ready)}/app/enter?ticket=${encodeURIComponent(ticket)}`
}
