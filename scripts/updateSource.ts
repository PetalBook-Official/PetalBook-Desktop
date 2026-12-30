// Where a build's updates come from: build/updates.json, or PETALBOOK_UPDATES for
// a trial against this computer (docs/updates.md). No message repeats an address.
import { readFileSync } from 'node:fs'
import { isCandidate, publicKey } from '../src/main/updates/list.ts'

export interface UpdateSource {
  address: string
  keys: string[]
  // Of this computer: the build is a development build.
  trial: boolean
}

// The address in the file holds a folder for each channel. A trial names its own.
export const channelAddress = (source: UpdateSource, version: string): string => (source.trial ? source.address : `${source.address}/${isCandidate(version) ? 'beta' : 'stable'}`)

const here = ['localhost', '127.0.0.1', '[::1]']

export function updateSource(env: Record<string, string | undefined>, file: URL | string): UpdateSource | null {
  const given = env['PETALBOOK_UPDATES']
  const trial = given !== undefined
  const name = trial ? 'PETALBOOK_UPDATES' : 'build/updates.json'
  let value: { address?: unknown; keys?: unknown } | null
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
  return { address: value.address as string, keys: keys as string[], trial }
}
