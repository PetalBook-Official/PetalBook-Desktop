// Makes and signs the list of releases (docs/updates.md), where the key is kept:
//   node scripts/updateList.ts key --key updates-key.pem
//   node scripts/updateList.ts add --key … --version 1.1.0 --files <folder> [--list <the current one>] --out updates.json
//     [--old-key <public half>]: the current list is signed with the key before
//     [--second-key <the key before, .pem>]: signs with both, for apps that know only that one
//     [--channel stable|beta]: otherwise that of the version
//   node scripts/updateList.ts withdraw --key … --version 1.1.0 --list … --out …
// It makes no key and prints none but the public half.
import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { type Channel, channelOf, compareVersions, isVersion, type List, type Os, type Package, readList, Refused, type Release, signedBytes } from '../src/main/updates/list.ts'

export function publicHalf(key: KeyObject): string {
  return Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x!, 'base64url').toString('base64')
}

// One signature by each key: an app needs to know one of them.
export function signList(list: List, ...keys: KeyObject[]): string {
  if (keys.some((key) => key.asymmetricKeyType !== 'ed25519')) throw new Error('the key is not an Ed25519 key')
  const signed = JSON.stringify(list)
  return `${JSON.stringify({ signed, signatures: keys.map((key) => sign(null, signedBytes(signed), key).toString('base64')) })}\n`
}

const arches: Record<string, string> = { x64: 'x64', x86_64: 'x64', arm64: 'arm64' }
const kinds: Record<Os, string> = { mac: 'zip', win: 'exe', linux: 'AppImage' }

// The packages of one version in a folder, as electron-builder names them.
export function packagesIn(folder: string, version: string, macSystem: string): Package[] {
  const found: Package[] = []
  for (const name of readdirSync(folder)) {
    const parts = /^PetalBook-(.+)-(mac|win|linux)-([a-z0-9_]+)\.([A-Za-z]+)$/.exec(name)
    if (!parts || parts[1] !== version) continue
    const os = parts[2] as Os
    const arch = arches[parts[3]!]
    if (!arch || parts[4] !== kinds[os]) continue
    const data = readFileSync(join(folder, name))
    found.push({ os, arch, name, size: data.length, sha512: createHash('sha512').update(data).digest('hex'), ...(os === 'mac' ? { system: macSystem } : {}) })
  }
  return found
}

export function withRelease(list: List | null, release: Release, channel: Channel): List {
  if (!isVersion(release.version)) throw new Error('a version is three numbers, or 1.2.3-rc.1')
  if (release.packages.length === 0) throw new Error('there are no packages of this version')
  const before = list?.releases ?? []
  if (before.some((r) => r.version === release.version)) throw new Error('this version is in the list already')
  return { v: 1, channel, serial: (list?.serial ?? 0) + 1, releases: [release, ...before].sort((a, b) => compareVersions(b.version, a.version)) }
}

export function withoutRelease(list: List, version: string): List {
  const releases = list.releases.filter((r) => r.version !== version)
  if (releases.length === list.releases.length) throw new Error('this version is not in the list')
  return { ...list, serial: list.serial + 1, releases }
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { key: { type: 'string' }, version: { type: 'string' }, files: { type: 'string' }, list: { type: 'string' }, out: { type: 'string' }, 'old-key': { type: 'string', multiple: true }, 'second-key': { type: 'string' }, channel: { type: 'string' } },
  })
  const need = (name: 'key' | 'version' | 'files' | 'list' | 'out') => {
    const value = values[name]
    if (!value) throw new Error(`--${name} is missing`)
    return value
  }
  const key = createPrivateKey(readFileSync(need('key')))
  const own = publicHalf(key)
  if (positionals[0] === 'key') return console.log(own)
  const second = values['second-key'] ? [createPrivateKey(readFileSync(values['second-key']))] : []
  const channel = values.channel ?? channelOf(need('version'))
  if (channel !== 'stable' && channel !== 'beta') throw new Error('--channel is stable or beta')
  let old: List | null = null
  if (values.list) {
    try {
      old = readList(readFileSync(values.list, 'utf8'), [own, ...second.map(publicHalf), ...(values['old-key'] ?? [])], channel)
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      throw new Error(`${values.list}: ${error.message}. If it is signed with the key before, give the public half of that one with --old-key`)
    }
  }
  let list: List
  if (positionals[0] === 'add') {
    if (!old) console.error('No --list: this begins at number 1 and without earlier releases. An app that has seen another list refuses it.')
    const config = JSON.parse(readFileSync(new URL('../electron-builder.json', import.meta.url), 'utf8')) as { mac: { minimumSystemVersion: string } }
    const packages = packagesIn(need('files'), need('version'), config.mac.minimumSystemVersion)
    list = withRelease(old, { version: need('version'), date: new Date().toISOString().slice(0, 10), packages }, channel)
  } else if (positionals[0] === 'withdraw') list = withoutRelease(old ?? (need('list'), old!), need('version'))
  else throw new Error('say "key", "add" or "withdraw"')
  const text = signList(list, key, ...second)
  readList(text, [own], channel)
  writeFileSync(need('out'), text)
  console.log(`${values.out}: list ${list.serial}, ${list.releases.map((r) => `${r.version} (${r.packages.length})`).join(', ')}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}
