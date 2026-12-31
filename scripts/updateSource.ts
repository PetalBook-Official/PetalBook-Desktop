// Where a build's updates come from: build/updates.json, or PETALBOOK_UPDATES for
// a trial against this computer (docs/updates.md). No message repeats an address.
import { readFileSync } from 'node:fs'
import { channelOf, publicKey } from '../src/main/updates/list.ts'

export interface UpdateSource {
  address: string
  // Asked only when the first has failed: the releases of the repository on GitHub, and
  // where these may lead to.
  second?: { address: string; origins: string[] } | null
  keys: string[]
  // Of this computer: the build is a trial, which no release may be.
  trial: boolean
}

// What a build of this version has. The address in the file holds a folder for each
// channel; a trial names its own. GitHub has a lasting address only for the newest
// release, not for the newest pre-release, so beta has no second.
export function sourceFor(source: UpdateSource, version: string): UpdateSource {
  const channel = channelOf(version)
  return { ...source, address: source.trial ? source.address : `${source.address}/${channel}`, second: channel === 'stable' ? (source.second ?? null) : null }
}

// Where GitHub keeps the files of releases: the first is in use, the other two are in its
// documentation too (api.github.com/meta, domains; 2026-12).
const githubFiles = ['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com', 'https://github-releases.githubusercontent.com']

const here = ['localhost', '127.0.0.1', '[::1]']

export function updateSource(env: Record<string, string | undefined>, file: URL | string): UpdateSource | null {
  const given = env['PETALBOOK_UPDATES']
  const trial = given !== undefined
  const name = trial ? 'PETALBOOK_UPDATES' : 'build/updates.json'
  let value: { address?: unknown; second?: unknown; keys?: unknown } | null
  try {
    value = JSON.parse(given ?? readFileSync(file, 'utf8'))
  } catch {
    throw new Error(`${name} is not JSON`)
  }
  if (!trial && value?.address === null) return null
  const url = typeof value?.address === 'string' ? URL.parse(value.address) : null
  if (!url || url.username || url.password || url.search || url.hash || url.href.replace(/\/$/, '') !== value?.address)
    throw new Error(`${name} needs an address without a slash at the end`)
  if (trial ? !here.includes(url.hostname) || !['http:', 'https:'].includes(url.protocol) : url.protocol !== 'https:' || here.includes(url.hostname))
    throw new Error(trial ? `${name} may name this computer only` : `${name} needs an https address`)
  const keys = value.keys
  if (!Array.isArray(keys) || keys.length === 0) throw new Error(`${name} has no key`)
  for (const key of keys) publicKey(String(key))
  return { address: value.address as string, second: value.second === undefined || value.second === null ? null : secondSource(value.second, trial, name), keys: keys as string[], trial }
}

function secondSource(second: unknown, trial: boolean, name: string): NonNullable<UpdateSource['second']> {
  const url = typeof second === 'string' ? URL.parse(second) : null
  if (!url || url.href !== second || !/^\/[\w.-]+\/[\w.-]+\/releases$/.test(url.pathname) || url.search || url.hash || url.username || url.password) throw new Error(`${name}: the second is not of the form https://github.com/<owner>/<repository>/releases`)
  if (trial ? !here.includes(url.hostname) || !['http:', 'https:'].includes(url.protocol) : url.origin !== 'https://github.com')
    throw new Error(trial ? `${name}: the second may name this computer only` : `${name}: the second is not on https://github.com`)
  return { address: second as string, origins: [url.origin, ...(trial ? [] : githubFiles)] }
}
