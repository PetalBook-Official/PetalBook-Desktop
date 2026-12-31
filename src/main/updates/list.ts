// The signed list of releases (docs/updates.md): what is believed, and which
// release is taken from it.
import { createPublicKey, verify } from 'node:crypto'

export type Os = 'mac' | 'win' | 'linux'

export interface Package {
  os: Os
  arch: string
  name: string
  size: number
  // Lower-case hex.
  sha512: string
  // The oldest system it runs on.
  system?: string
}

export interface Release {
  version: string
  date: string
  packages: Package[]
}

// Candidates and those who try them, and everyone else.
export type Channel = 'stable' | 'beta'

export interface List {
  v: 1
  channel: Channel
  serial: number
  releases: Release[]
}

export interface Target {
  os: Os
  arch: string
  // The version of the running system.
  system: string
}

export const maxList = 1024 * 1024
const maxPackage = 1024 ** 3
// A list with a higher number would be the last one an app ever takes.
export const maxSerial = 1_000_000
const domain = 'petalbook-desktop-updates-v1\n'
export const signedBytes = (text: string): Buffer => Buffer.from(domain + text, 'utf8')

// Not to be believed: the signature, the form or the serial is wrong.
export class Refused extends Error {}

const numbers = (version: string) => version.split('.').map(Number)
// Three numbers, or a candidate for them: 1.2.0-rc.1.
export const isVersion = (v: unknown): v is string => typeof v === 'string' && /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}(-rc\.[1-9]\d{0,8})?$/.test(v)
export const isCandidate = (version: string): boolean => version.includes('-rc.')
// Where a version looks for the next one.
export const channelOf = (version: string): Channel => (isCandidate(version) ? 'beta' : 'stable')

// Above 0 when a is the later one. A part left out counts as 0; a candidate comes
// before its version.
export function compareVersions(a: string, b: string): number {
  const [[p = '', c = Infinity], [q = '', d = Infinity]] = [a.split('-rc.'), b.split('-rc.')]
  const [x, y] = [numbers(p), numbers(q)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  return c === d ? 0 : Number(c) - Number(d)
}

// key: the 32 bytes of an Ed25519 public key, base64.
export function publicKey(key: string) {
  const raw = Buffer.from(key, 'base64')
  if (raw.length !== 32) throw new Error('a key must be the 32 bytes of an Ed25519 public key, in base64')
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' })
}

function readPackage(value: unknown): Package {
  const { os, arch, name, size, sha512, system } = (value ?? {}) as Record<string, unknown>
  if (os !== 'mac' && os !== 'win' && os !== 'linux') throw new Refused('a package has no system')
  if (typeof arch !== 'string') throw new Refused('a package has no architecture')
  if (typeof name !== 'string' || name.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Refused('a package has no usable name')
  if (!Number.isInteger(size) || (size as number) < 1 || (size as number) > maxPackage) throw new Refused('a package has no usable size')
  if (typeof sha512 !== 'string' || !/^[0-9a-f]{128}$/.test(sha512)) throw new Refused('a package has no hash')
  if (system !== undefined && (typeof system !== 'string' || !/^\d+(\.\d+)*$/.test(system))) throw new Refused('a package has no usable system version')
  return { os, arch, name, size: size as number, sha512, ...(system === undefined ? {} : { system }) }
}

// Reads a list of this channel signed with one of the keys; throws Refused for any
// other. The channel is signed, so a list is of no use in another place.
export function readList(text: string, keys: string[], channel: Channel): List {
  let signed: unknown
  let signatures: unknown
  try {
    ;({ signed, signatures } = JSON.parse(text) as Record<string, unknown>)
  } catch {
    throw new Refused('the list is not JSON')
  }
  if (typeof signed !== 'string' || !Array.isArray(signatures)) throw new Refused('the list has the wrong form')
  const bytes = signedBytes(signed)
  const good = signatures.slice(0, 10).some((s) => typeof s === 'string' && keys.some((key) => verify(null, bytes, publicKey(key), Buffer.from(s, 'base64'))))
  if (!good) throw new Refused('the list is not signed with a key of this app')
  let list: Partial<List> | null
  try {
    list = JSON.parse(signed) as Partial<List> | null
  } catch {
    throw new Refused('the signed list is not JSON')
  }
  if (list?.v !== 1) throw new Refused('the list is of another kind')
  if (list.channel !== channel) throw new Refused('the list is of another channel')
  if (!Number.isSafeInteger(list.serial) || list.serial! < 1 || list.serial! > maxSerial || !Array.isArray(list.releases)) throw new Refused('the list has the wrong form')
  const releases = list.releases.map((release): Release => {
    const { version, date, packages } = (release ?? {}) as unknown as Record<string, unknown>
    if (!isVersion(version) || typeof date !== 'string' || !Array.isArray(packages)) throw new Refused('a release has the wrong form')
    if (channel === 'stable' && isCandidate(version)) throw new Refused('a candidate is in the list of the stable channel')
    return { version, date, packages: packages.map(readPackage) }
  })
  return { v: 1, channel, serial: list.serial!, releases }
}

// Which package suits this computer. On a Mac the app for both chips, and one for Intel
// that Apple silicon translates, become the app for the chip. Windows translates too,
// but there is no package for its ARM computers.
export const archHere = (os: Os, runs: string, translated: boolean): string => (os === 'mac' && translated ? 'arm64' : runs)

export function packageOf(release: Release | undefined, target: Target): Package | undefined {
  return release?.packages.find((p) => p.os === target.os && p.arch === target.arch && (p.system === undefined || compareVersions(target.system, p.system) >= 0))
}

export interface Offer {
  version: string
  package: Package
}

// The newest release above the running version that suits this computer.
export function choose(list: List, running: string, target: Target, left: string[] = []): Offer | null {
  let best: Offer | null = null
  for (const release of list.releases) {
    if (compareVersions(release.version, best?.version ?? running) <= 0 || left.includes(release.version)) continue
    const found = packageOf(release, target)
    if (found) best = { version: release.version, package: found }
  }
  return best
}
