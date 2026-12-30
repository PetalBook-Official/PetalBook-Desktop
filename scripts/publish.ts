// Publishes the files of a release to the address the app looks at (docs/updates.md):
//   node scripts/publish.ts settings
//     says what the environment lacks
//   node scripts/publish.ts --tag v1.2.0 --prerelease false --files <folder> --to sftp|<folder>
//     [--earlier <folder of lists>] [--out <the signed list>]
// The keys come from the environment and are never printed; the signing key is
// never written to a file. A repeat changes nothing that is right already.
import { createHash, createPrivateKey, type KeyObject } from 'node:crypto'
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { type Fetch, fetchList, fetchPackage } from '../src/main/updates/fetch.ts'
import { compareVersions, isCandidate, isVersion, type List, type Package, readList, Refused } from '../src/main/updates/list.ts'
import { type Access, Folder, hostKeyOf, isHost, isUser, Sftp, type Target } from './publishTarget.ts'
import { packagesIn, publicHalf, signList, withRelease } from './updateList.ts'
import { channelAddress, type UpdateSource, updateSource } from './updateSource.ts'

const listName = 'updates.json'

// Every file of a release. The list names those that the app installs by itself;
// the others are for the first download.
export const expectedFiles = (version: string): string[] =>
  ['mac-universal.dmg', 'mac-arm64.zip', 'mac-x64.zip', 'win-x64.exe', 'linux-x86_64.AppImage', 'linux-amd64.deb'].map((rest) => `PetalBook-${version}-${rest}`)

// What the website links to, at <address>/download/<name>: the server redirects to
// the file of the version in use (deploy/updates/nginx-http.conf has the same names).
export const downloads = { mac: 'mac-universal.dmg', windows: 'win-x64.exe', 'linux-appimage': 'linux-x86_64.AppImage', 'linux-deb': 'linux-amd64.deb' }
// A link to the file about that version. Replacing it changes all addresses at once.
const inUseName = 'desktop.json'
export const infoFile = (version: string): string => `PetalBook-${version}-desktop.json`

const versionOf = (name: string): string | undefined => /^PetalBook-(\d+\.\d+\.\d+(?:-rc\.\d+)?)-(?:(?:mac|win|linux)-|desktop\.json)/.exec(name)?.[1]

async function hash(file: string, kind: 'sha256' | 'sha512'): Promise<string> {
  const sum = createHash(kind)
  await pipeline(createReadStream(file), sum)
  return sum.digest('hex')
}

async function checkFiles(folder: string, version: string): Promise<void> {
  const file = join(folder, 'SHA256SUMS')
  if (!existsSync(file)) throw new Error('the release has no SHA256SUMS')
  const sums = new Map(readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    const parts = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line)
    return parts ? [[parts[2]!, parts[1]!] as const] : []
  }))
  const expected = expectedFiles(version)
  const there = readdirSync(folder).filter((name) => name.startsWith('PetalBook-'))
  const missing = expected.filter((name) => !there.includes(name))
  if (missing.length > 0) throw new Error(`missing in the release: ${missing.join(', ')}`)
  const unknown = [...new Set([...there, ...sums.keys()])].filter((name) => !expected.includes(name))
  if (unknown.length > 0) throw new Error(`unknown files in the release: ${unknown.join(', ')}`)
  for (const name of expected) {
    if (!sums.has(name)) throw new Error(`${name} is not in SHA256SUMS`)
    if ((await hash(join(folder, name), 'sha256')) !== sums.get(name)) throw new Error(`${name} differs from SHA256SUMS`)
  }
}

export interface PublishOptions {
  version: string
  // What GitHub says; it must agree with the version.
  prerelease: boolean
  files: string
  target: Target
  key: KeyObject
  // The public keys that this version of the app believes.
  keys: string[]
  // Public keys of before, for reading the list in place only.
  oldKeys?: string[]
  // Where the target is read by everyone.
  address: string
  macSystem: string
  // Lists signed before, as kept with the releases: the numbers go on from the
  // highest also when the server has lost its list.
  earlier?: string[]
  say?: (line: string) => void
  fetch?: Fetch
  today?: string
  // Between two tries at the public address, in ms.
  pause?: number
}

// Answers with the signed list that is in use then.
export async function publish(o: PublishOptions): Promise<string> {
  const { version, target, address } = o
  const say = o.say ?? console.log
  const request = o.fetch ?? fetch
  if (!isVersion(version)) throw new Error('the version is not of the form 1.2.3 or 1.2.3-rc.1')
  if (isCandidate(version) !== o.prerelease)
    throw new Error(`${version} is marked as a ${o.prerelease ? 'pre-release' : 'release'} on GitHub: a version with -rc is a pre-release, and no other is`)
  if (!o.keys.includes(publicHalf(o.key))) throw new Error("the signing key is not one of the app's keys in build/updates.json: no app would take the list")
  await checkFiles(o.files, version)
  say('files: complete, and as SHA256SUMS says')

  const work = mkdtempSync(join(tmpdir(), 'pb-publish-'))
  const scratch = join(work, 'file')
  try {
    const believed = (text: string) => ({ text, list: readList(text, [...o.keys, ...(o.oldKeys ?? [])]) })
    const inPlace = async () => {
      if (!(await target.list()).has(listName)) return null
      await target.get(listName, scratch)
      return believed(readFileSync(scratch, 'utf8'))
    }
    const linked = async () => {
      const there = await target.list()
      if (!there.has(inUseName)) return null
      try {
        await target.get(inUseName, scratch)
      } catch (error) {
        // Its file is gone; with one there it is another trouble.
        if ([...there.keys()].some((name) => name.endsWith('-desktop.json') && versionOf(name))) throw error
        return null
      }
      return readFileSync(scratch, 'utf8')
    }
    const used = await inPlace()
    const linkedBefore = await linked()
    let base = used
    for (const text of o.earlier ?? []) {
      try {
        const kept = believed(text)
        if (kept.list.serial > (base?.list.serial ?? 0)) base = kept
      } catch (error) {
        if (!(error instanceof Refused)) throw error
        say(`a list kept with an earlier release is left out: ${error.message}`)
      }
    }
    if (base !== used) say(`the list in place is missing or older than one published before; going on from number ${base!.list.serial}`)

    const packages = packagesIn(o.files, version, o.macSystem)
    const before = base?.list.releases ?? []
    const higher = before.find((r) => compareVersions(r.version, version) > 0)
    if (higher) throw new Error(`${higher.version} is published already, and ${version} is lower`)
    const again = before.find((r) => r.version === version)
    const byName = (all: Package[]) => all.toSorted((a, b) => (a.name < b.name ? -1 : 1))
    if (again && !isDeepStrictEqual(byName(again.packages), byName(packages))) throw new Error(`${version} is published already, with other files: a change needs a new version`)

    // Our files of other versions, and what a broken upload left.
    const tidy = async (lists: (List | undefined)[], ...versions: string[]) => {
      const releases = lists.flatMap((list) => list?.releases ?? [])
      const named = releases.flatMap((r) => r.packages.map((p) => p.name))
      const kept = [...versions, ...releases.map((r) => r.version)]
      const old = [...(await target.list()).keys()].filter((name) => {
        if (name === `${listName}.part` || name === `${inUseName}.part`) return true
        const of = versionOf(name)
        return of !== undefined && !named.includes(name) && (name.endsWith('.part') || !kept.includes(of))
      })
      if (old.length === 0) return
      await target.remove(old)
      say(`removed: ${old.join(', ')}`)
    }
    // With what the fixed addresses lead to, which a broken run can leave behind the list.
    const linkedVersion = linkedBefore === null ? [] : [String((JSON.parse(linkedBefore) as { version?: unknown }).version)]
    await tidy([used?.list, base?.list], version, ...linkedVersion)
    const already = await target.list()

    const own: Package[] = []
    for (const name of expectedFiles(version)) {
      const file = join(o.files, name)
      const size = statSync(file).size
      const sha512 = await hash(file, 'sha512')
      own.push({ os: 'linux', arch: '', name, size, sha512 })
      if (already.get(name) === size) {
        await target.get(name, scratch)
        if ((await hash(scratch, 'sha512')) === sha512) {
          say(`${name}: there already`)
          continue
        }
      }
      await target.put(file, name)
      say(`${name}: uploaded`)
    }
    const there = await target.list()
    const whole = (p: Package) => there.get(p.name) === p.size
    if (!own.every(whole)) throw new Error('a package has another size on the server')

    // Before the list: while the address does not give them, no app is told of them.
    const never = new AbortController().signal
    const readBack = async (what: string, read: () => Promise<void>) => {
      for (let tries = 1; ; tries++) {
        try {
          return await read()
        } catch (error) {
          if (tries === 3) throw new Error(`the public address does not give ${what} as published: ${(error as Error).message}`)
          await sleep(o.pause ?? 10_000)
        }
      }
    }
    // With the app's own code, which checks size and hash.
    for (const p of own) {
      const file = join(work, 'read')
      await readBack(p.name, () => fetchPackage(request, `${address}/${p.name}`, p, file, never, () => {}))
      rmSync(file)
    }
    say('packages: read back through the public address')

    const previous = before.filter((r) => compareVersions(r.version, version) < 0).sort((a, b) => compareVersions(b.version, a.version))[0]
    const kept = previous?.packages.every(whole) ? [previous] : []
    if (previous && kept.length === 0) say(`${previous.version} is not whole on the server and leaves the list`)
    const date = again?.date ?? o.today ?? new Date().toISOString().slice(0, 10)
    const list = withRelease(base && { ...base.list, releases: kept }, { version, date, packages: again?.packages ?? packages })
    const signedNow = (text: string) => {
      try {
        return readList(text, o.keys)
      } catch {
        return null
      }
    }
    const text = base && isDeepStrictEqual(signedNow(base.text)?.releases, list.releases) ? base.text : signList(list, o.key)
    if (used?.text === text) say('list: there already')
    else {
      const file = join(work, 'list')
      writeFileSync(file, text)
      await target.put(file, listName)
      say(`list: number ${signedNow(text)!.serial} is in use`)
    }

    await readBack('the list', async () => {
      if ((await fetchList(request, `${address}/${listName}`, never)) !== text) throw new Error('it is another one')
    })
    const now = await inPlace()
    if (now?.text !== text) throw new Error('the list on the server was replaced meanwhile')

    const sizes = Object.entries(downloads).map(([what, rest]) => [what, { size: statSync(join(o.files, `PetalBook-${version}-${rest}`)).size }])
    const info = `${JSON.stringify({ version, files: Object.fromEntries(sizes) })}\n`
    if (linkedBefore === info) say('download addresses: there already')
    else {
      const file = join(work, 'info')
      writeFileSync(file, info)
      await target.put(file, infoFile(version))
      await target.link(infoFile(version), inUseName)
      say(`download addresses: ${version}`)
    }
    await readBack('download/desktop.json', async () => {
      if ((await fetchList(request, `${address}/download/${inUseName}`, never)) !== info) throw new Error('it is another one')
    })
    for (const [what, rest] of Object.entries(downloads))
      await readBack(`download/${what}`, async () => {
        const response = await request(`${address}/download/${what}`, { method: 'HEAD', headers: {}, signal: AbortSignal.timeout(30_000), redirect: 'manual', credentials: 'omit', cache: 'no-store' } as unknown as Parameters<Fetch>[1])
        const to = URL.parse(response.headers.get('location') ?? '', `${address}/download/${what}`)?.href
        if (response.status !== 302 || to !== `${address}/PetalBook-${version}-${rest}`) throw new Error(`HTTP ${response.status}, or it leads elsewhere`)
      })

    await tidy([now.list])
    for (const p of now.list.releases.flatMap((r) => r.packages))
      await readBack(p.name, async () => {
        const response = await request(`${address}/${p.name}`, { method: 'HEAD', headers: { 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(30_000), redirect: 'error', credentials: 'omit', cache: 'no-store' } as Parameters<Fetch>[1])
        if (!response.ok || Number(response.headers.get('content-length')) !== p.size) throw new Error(`HTTP ${response.status}, or another size`)
      })
    say(`published: ${now.list.releases.map((r) => r.version).join(', ')}`)
    return text
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

type Env = Record<string, string | undefined>

const needed: Record<string, string> = {
  UPDATES_KEY: 'the private key that signs the list (PEM)',
  UPLOAD_HOST: 'the name of the server in the private network',
  UPLOAD_USER: 'the upload account',
  UPLOAD_KEY: 'the private ssh key of the upload account',
  UPLOAD_HOST_KEY: "the server's public host key (its ssh_host_ed25519_key.pub)",
  TAILSCALE_CLIENT_ID: 'the client ID of the federated identity',
  TAILSCALE_AUDIENCE: 'the audience of the federated identity',
  TAILSCALE_TAG: 'the tag of the runner in the private network',
}

const signingKey = (env: Env): KeyObject => createPrivateKey(env['UPDATES_KEY'] ?? '')

// What is missing or has the wrong form, a line each; never a value.
export function settings(env: Env, source: UpdateSource | null): string[] {
  const wrong = Object.entries(needed).flatMap(([name, what]) => (env[name]?.trim() ? [] : [`${name}: missing. It is ${what}`]))
  const check = (name: string, right: (value: string) => boolean, message: string) => {
    const value = env[name]
    if (value?.trim() && !right(value)) wrong.push(`${name}: ${message}`)
  }
  let half: string | null = null
  check('UPDATES_KEY', () => {
    try {
      const key = signingKey(env)
      if (key.asymmetricKeyType !== 'ed25519') return false
      half = publicHalf(key)
      return true
    } catch {
      return false
    }
  }, 'not an Ed25519 private key in PEM')
  if (!source) wrong.push('build/updates.json: it has no address')
  else if (half && !source.keys.includes(half)) wrong.push('UPDATES_KEY: its public half is not in build/updates.json')
  check('UPLOAD_HOST', isHost, 'not a host name or an IPv4 address')
  check('UPLOAD_USER', isUser, 'not a user name')
  check('UPLOAD_KEY', (value) => value.includes('PRIVATE KEY-----'), 'not a private ssh key')
  check('UPLOAD_HOST_KEY', (value) => hostKeyOf(value) !== null, 'not a public host key')
  check('UPLOAD_PORT', (value) => /^\d{1,5}$/.test(value), 'not a port')
  return wrong
}

async function main(): Promise<void> {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const source = updateSource(process.env, join(root, 'build', 'updates.json'))
  if (process.argv[2] === 'settings') {
    const wrong = settings(process.env, source)
    if (wrong.length > 0) throw new Error(`The environment "release" is not complete (docs/updates.md):\n${wrong.join('\n')}`)
    return console.log('settings: complete')
  }
  const { values } = parseArgs({ options: { tag: { type: 'string' }, prerelease: { type: 'string' }, files: { type: 'string' }, to: { type: 'string' }, earlier: { type: 'string' }, out: { type: 'string' } } })
  const need = (name: 'tag' | 'prerelease' | 'files' | 'to') => {
    const value = values[name]
    if (!value) throw new Error(`--${name} is missing`)
    return value
  }
  const version = need('tag').replace(/^v/, '')
  if (!need('tag').startsWith('v') || !isVersion(version)) throw new Error('--tag is not of the form v1.2.3 or v1.2.3-rc.1')
  if (!['true', 'false'].includes(need('prerelease'))) throw new Error('--prerelease is true or false')
  if (!source) throw new Error('build/updates.json has no address')
  const config = JSON.parse(readFileSync(join(root, 'electron-builder.json'), 'utf8')) as { mac: { minimumSystemVersion: string } }
  const { env } = process
  let sftp: Sftp | undefined
  if (need('to') === 'sftp') {
    const access: Access = { host: env['UPLOAD_HOST'] ?? '', port: Number(env['UPLOAD_PORT'] || 22), user: env['UPLOAD_USER'] ?? '', key: env['UPLOAD_KEY'] ?? '', hostKey: env['UPLOAD_HOST_KEY'] ?? '' }
    sftp = new Sftp(access, `desktop/${isCandidate(version) ? 'beta' : 'stable'}`)
  }
  try {
    const text = await publish({
      version,
      prerelease: values.prerelease === 'true',
      files: need('files'),
      target: sftp ?? new Folder(need('to')),
      key: signingKey(env),
      keys: source.keys,
      oldKeys: env['UPDATES_OLD_KEY'] ? [env['UPDATES_OLD_KEY'].trim()] : [],
      address: channelAddress(source, version),
      macSystem: config.mac.minimumSystemVersion,
      earlier: values.earlier ? readdirSync(values.earlier).map((name) => readFileSync(join(values.earlier!, name), 'utf8')) : [],
    })
    if (values.out) writeFileSync(values.out, text)
  } finally {
    sftp?.close()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: Error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
