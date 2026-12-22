// The address of the server a build is made for. No message repeats it: build
// logs are read by others.
import { existsSync, readFileSync } from 'node:fs'

// A bare origin, over http or https; plain http for a development build alone.
export function checkOrigin(text: unknown, { dev }: { dev: boolean }): string {
  const url = typeof text === 'string' ? URL.parse(text) : null
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) throw new Error('the server address is not an http or https address')
  if (text !== url.origin && text !== `${url.origin}/`) throw new Error('the server address must be scheme, host and port only')
  if (!dev && url.protocol !== 'https:') throw new Error('only a development build may use plain http')
  return url.origin
}

export function devServer(env: Record<string, string | undefined>, file: URL | string): string {
  const given = env['PETALBOOK_DEV_SERVER']
  if (given) return checkOrigin(given, { dev: true })
  if (!existsSync(file))
    throw new Error('a development build needs a server: set PETALBOOK_DEV_SERVER, or write build/dev-server.json as build/dev-server.example.json shows')
  let origin: unknown
  try {
    origin = (JSON.parse(readFileSync(file, 'utf8')) as { origin?: unknown }).origin
  } catch {
    throw new Error('build/dev-server.json is not JSON with an "origin"')
  }
  return checkOrigin(origin, { dev: true })
}
