// The address of the server a build is made for. No message repeats it: build
// logs are read by others.
import { existsSync, readFileSync } from 'node:fs'
import { isCandidate, isVersion } from '../src/main/updates/list.ts'

// A bare origin over https. dev: a development build may use plain http. trial: so
// may a build that takes its updates from this computer, to this computer.
export function checkOrigin(text: unknown, { dev, trial = false }: { dev: boolean; trial?: boolean }): string {
  const url = typeof text === 'string' ? URL.parse(text) : null
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) throw new Error('the server address is not an http or https address')
  if (text !== url.origin && text !== `${url.origin}/`) throw new Error('the server address must be scheme, host and port only')
  if (!dev && url.protocol !== 'https:' && !(trial && url.hostname === '127.0.0.1')) throw new Error('only a development build may use plain http')
  return url.origin
}

function originIn(file: URL | string, name: string): unknown {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { origin?: unknown }).origin
  } catch {
    throw new Error(`${name} is not JSON with an "origin"`)
  }
}

export function devServer(env: Record<string, string | undefined>, file: URL | string): string {
  const given = env['PETALBOOK_DEV_SERVER']
  if (given) return checkOrigin(given, { dev: true })
  if (!existsSync(file))
    throw new Error('a development build needs a server: set PETALBOOK_DEV_SERVER, or write build/dev-server.json as build/dev-server.example.json shows')
  return checkOrigin(originIn(file, 'build/dev-server.json'), { dev: true })
}

// What a build that is no development build is, and its server: a candidate is for
// testers and takes the address it is given, or is not made at all; any other goes to
// the one in build/server.json alone, whatever is still set where it is made.
export function serverFor(version: string, env: Record<string, string | undefined>, file: URL | string, trial = false): { server: string; build: 'test' | 'release' } {
  if (!isVersion(version)) throw new Error('the version in package.json is not of the form 1.2.3 or 1.2.3-rc.1')
  const given = env['PETALBOOK_ORIGIN'] || null
  if (isCandidate(version)) {
    if (!given) throw new Error('a candidate needs the address of its server: set PETALBOOK_ORIGIN')
    return { server: checkOrigin(given, { dev: false, trial }), build: 'test' }
  }
  const server = checkOrigin(originIn(file, 'build/server.json'), { dev: false })
  if (given && checkOrigin(given, { dev: false, trial }) !== server) throw new Error('PETALBOOK_ORIGIN is for candidates (1.2.3-rc.1): any other version goes to the server in build/server.json')
  return { server, build: 'release' }
}
