// Publishes the files of a release to the address the app looks at (docs/updates.md):
//   node scripts/publish.ts settings
//     says what the environment lacks
//   node scripts/publish.ts --tag v1.2.0 --prerelease false --files <folder> --to sftp|<folder>
//     [--earlier <folder of lists>] [--out <folder for the signed lists>]
//   node scripts/publish.ts --withdraw --tag v1.2.0 --to …
// The folder holds stable and beta, as the server does; a trial's address in
// PETALBOOK_UPDATES is that of this folder.
// The keys come from the environment and are never printed; the signing key is
// never written to a file. A repeat changes nothing that is right already.
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, type KeyObject } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { type Fetch, fetchList, fetchPackage } from '../src/main/updates/fetch.ts'
import { type Channel, compareVersions, isCandidate, isVersion, type List, type Package, readList, Refused, type Release } from '../src/main/updates/list.ts'
import { type Access, Folder, hostKeyOf, isHost, isUser, Sftp, type Target } from './publishTarget.ts'
import { packagesIn, publicHalf, signList, withoutRelease, withRelease } from './updateList.ts'
import { type UpdateSource, updateSource } from './updateSource.ts'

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

interface PlaceOptions {
  channel: Channel
  target: Target
  // Where the target is read by everyone.
  address: string
  key: KeyObject
  // Signs too, while a key is replaced: for apps that know only the one before.
  secondKey?: KeyObject | undefined
  // The public keys that this version of the app believes.
  keys: string[]
  // Public keys of before, for reading the list in place only.
  oldKeys?: string[]
  // The public keys that an earlier version believes.
  knownTo: (version: string) => string[]
  // Go on although the version before knows none of the signing keys.
  newKey?: boolean
  // Lists signed before, as kept with the releases: the numbers go on from the
  // highest also when the server has lost its list.
  earlier?: string[]
  say?: (line: string) => void
  // The new list is in place; what comes after may still fail.
  signed?: (text: string) => void
  fetch?: Fetch
  // Between two tries at the public address, in ms.
  pause?: number
}

export interface PublishOptions extends PlaceOptions {
  version: string
  // What GitHub says; it must agree with the version.
  prerelease: boolean
  files: string
  macSystem: string
  today?: string
}

interface Signed {
  text: string
  list: List
}

const newestFirst = (a: Release, b: Release) => compareVersions(b.version, a.version)

// One channel: the folder and what everyone sees of it.
class Place {
  readonly say: (line: string) => void
  readonly work = mkdtempSync(join(tmpdir(), 'pb-publish-'))
  private readonly o: PlaceOptions
  private readonly signers: KeyObject[]
  private readonly request: Fetch
  private readonly never = new AbortController().signal

  constructor(o: PlaceOptions) {
    this.o = o
    this.say = o.say ?? console.log
    this.signers = [o.key, ...(o.secondKey ? [o.secondKey] : [])]
    this.request = o.fetch ?? fetch
  }

  end(): void {
    rmSync(this.work, { recursive: true, force: true })
  }

  private believed(text: string): Signed {
    const { keys, oldKeys = [], channel } = this.o
    return { text, list: readList(text, [...keys, ...oldKeys, ...this.signers.map(publicHalf)], channel) }
  }

  async inPlace(): Promise<Signed | null> {
    const { target } = this.o
    if (!(await target.list()).has(listName)) return null
    const file = join(this.work, 'listed')
    await target.get(listName, file)
    return this.believed(readFileSync(file, 'utf8'))
  }

  // The one the numbers go on from: in place, or a later one that was kept.
  latest(used: Signed | null): Signed | null {
    let base = used
    for (const text of this.o.earlier ?? []) {
      try {
        const kept = this.believed(text)
        if (kept.list.serial > (base?.list.serial ?? 0)) base = kept
      } catch (error) {
        if (!(error instanceof Refused)) throw error
        this.say(`a list kept with an earlier release is left out: ${error.message}`)
      }
    }
    if (base !== used) this.say(`the list in place is missing or older than one published before; going on from number ${base!.list.serial}`)
    return base
  }

  // What the fixed addresses lead to. A damaged file, or none, counts as no link;
  // `versions` then has every version they may have led to.
  async linked(): Promise<{ info: string | null; versions: string[] }> {
    const { target } = this.o
    const there = await target.list()
    if (!there.has(inUseName)) return { info: null, versions: [] }
    try {
      const info = await this.info(inUseName)
      return { info, versions: [versionIn(info)] }
    } catch (error) {
      if (!(error instanceof Damaged)) throw error
      this.say(`${inUseName} is damaged or leads nowhere, and is made anew`)
      return { info: null, versions: [...there.keys()].flatMap((name) => (name.endsWith('-desktop.json') ? (versionOf(name) ?? []) : [])) }
    }
  }

  async info(name: string): Promise<string> {
    const file = join(this.work, 'info')
    try {
      await this.o.target.get(name, file)
    } catch (error) {
      if (/ENOENT|not found|no such file/i.test((error as Error).message)) throw new Damaged(`${name} leads nowhere`)
      throw error
    }
    const info = readFileSync(file, 'utf8')
    versionIn(info)
    return info
  }

  // The apps out there must know one of the keys, or they stay behind for good.
  checkKeys(previous: Release | undefined): void {
    if (!previous || this.o.newKey) return
    const known = this.o.knownTo(previous.version)
    if (!this.signers.some((key) => known.includes(publicHalf(key)))) throw new Error(`${previous.version} does not know the signing key (its build/updates.json): its apps would refuse the list. Sign with the key before as well, or allow it for this version (docs/updates.md)`)
  }

  // Our files of other versions, and what a broken upload left.
  async tidy(lists: (List | undefined)[], ...versions: string[]): Promise<void> {
    const releases = lists.flatMap((list) => list?.releases ?? [])
    const named = releases.flatMap((r) => r.packages.map((p) => p.name))
    const kept = [...versions, ...releases.map((r) => r.version)]
    const old = [...(await this.o.target.list()).keys()].filter((name) => {
      if (name === `${listName}.part` || name === `${inUseName}.part`) return true
      const of = versionOf(name)
      return of !== undefined && !named.includes(name) && (name.endsWith('.part') || !kept.includes(of))
    })
    if (old.length === 0) return
    await this.o.target.remove(old)
    this.say(`removed: ${old.join(', ')}`)
  }

  private async readBack(what: string, read: () => Promise<void>): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        return await read()
      } catch (error) {
        if (tries === 3) throw new Error(`the public address does not give ${what} as published: ${(error as Error).message}`)
        await sleep(this.o.pause ?? 10_000)
      }
    }
  }

  private head(path: string, redirect: 'error' | 'manual'): Promise<Response> {
    const options = { method: 'HEAD', headers: { 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(30_000), redirect, credentials: 'omit', cache: 'no-store' }
    return this.request(`${this.o.address}/${path}`, options as unknown as Parameters<Fetch>[1])
  }

  // With the app's own code, which checks size and hash.
  async readPackages(packages: Package[]): Promise<void> {
    const file = join(this.work, 'read')
    for (const p of packages) {
      await this.readBack(p.name, () => fetchPackage(this.request, `${this.o.address}/${p.name}`, p, file, this.never, () => {}))
      rmSync(file)
    }
    this.say('packages: read back through the public address')
  }

  // Puts the list in place, unless that one says the same already.
  async use(list: List, base: Signed | null, used: Signed | null): Promise<Signed> {
    const { target, address, channel, keys } = this.o
    const signedByAll = (text: string) =>
      this.signers.every((key) => {
        try {
          return readList(text, [publicHalf(key)], channel) !== null
        } catch {
          return false
        }
      })
    const text = base && isDeepStrictEqual(base.list.releases, list.releases) && signedByAll(base.text) ? base.text : signList(list, ...this.signers)
    try {
      readList(text, keys, channel)
    } catch (error) {
      throw new Error(`the app would refuse the new list: ${(error as Error).message}`)
    }
    if (used?.text === text) this.say('list: there already')
    else {
      const file = join(this.work, 'list')
      writeFileSync(file, text)
      await target.put(file, listName)
      this.say(`list: number ${this.believed(text).list.serial} is in use`)
    }
    this.o.signed?.(text)
    await this.readBack('the list', async () => {
      if ((await fetchList(this.request, `${address}/${listName}`, this.never)) !== text) throw new Error('it is another one')
    })
    const now = await this.inPlace()
    if (now?.text !== text) throw new Error('the list on the server was replaced meanwhile')
    return now
  }

  // Turns the fixed addresses to the version `info` is about, in one step.
  async turn(info: string, before: string | null): Promise<void> {
    const { target, address } = this.o
    const version = versionIn(info)
    if (before === info) this.say('download addresses: there already')
    else {
      const file = join(this.work, 'info')
      writeFileSync(file, info)
      await target.put(file, infoFile(version))
      await target.link(infoFile(version), inUseName)
      this.say(`download addresses: ${version}`)
    }
    await this.readBack('download/desktop.json', async () => {
      if ((await fetchList(this.request, `${address}/download/${inUseName}`, this.never)) !== info) throw new Error('it is another one')
    })
    for (const [what, rest] of Object.entries(downloads))
      await this.readBack(`download/${what}`, async () => {
        const response = await this.head(`download/${what}`, 'manual')
        const to = URL.parse(response.headers.get('location') ?? '', `${address}/download/${what}`)?.href
        if (response.status !== 302 || to !== `${address}/PetalBook-${version}-${rest}`) throw new Error(`HTTP ${response.status}, or it leads elsewhere`)
      })
  }

  async finish({ list }: Signed): Promise<void> {
    await this.tidy([list])
    for (const p of list.releases.flatMap((r) => r.packages))
      await this.readBack(p.name, async () => {
        const response = await this.head(p.name, 'error')
        if (!response.ok || Number(response.headers.get('content-length')) !== p.size) throw new Error(`HTTP ${response.status}, or another size`)
      })
    this.say(`${this.o.channel}: ${list.releases.map((r) => r.version).join(', ')}`)
  }
}

class Damaged extends Error {}

function versionIn(info: string): string {
  let version: unknown
  try {
    version = (JSON.parse(info) as { version?: unknown } | null)?.version
  } catch {
    // Said below.
  }
  if (!isVersion(version)) throw new Damaged('the file about the version is damaged')
  return version
}

const infoOf = (version: string, sizes: (name: string) => number | undefined): string =>
  `${JSON.stringify({ version, files: Object.fromEntries(Object.entries(downloads).map(([what, rest]) => [what, { size: sizes(`PetalBook-${version}-${rest}`) }])) })}\n`

// Answers with the signed list that is in use then.
export async function publish(o: PublishOptions): Promise<string> {
  const { version, target, channel } = o
  if (!isVersion(version)) throw new Error('the version is not of the form 1.2.3 or 1.2.3-rc.1')
  if (isCandidate(version) !== o.prerelease)
    throw new Error(`${version} is marked as a ${o.prerelease ? 'pre-release' : 'release'} on GitHub: a version with -rc is a pre-release, and no other is`)
  if (isCandidate(version) && channel === 'stable') throw new Error(`${version} is a candidate and goes to the channel beta only`)
  if (!o.keys.includes(publicHalf(o.key))) throw new Error("the signing key is not one of the app's keys in build/updates.json: no app would take the list")
  await checkFiles(o.files, version)
  const place = new Place(o)
  const { say } = place
  try {
    say('files: complete, and as SHA256SUMS says')
    const used = await place.inPlace()
    const linked = await place.linked()
    const base = place.latest(used)

    const packages = packagesIn(o.files, version, o.macSystem)
    const before = base?.list.releases ?? []
    const higher = before.find((r) => compareVersions(r.version, version) > 0)
    if (higher) throw new Higher(`${higher.version} is published already, and ${version} is lower`)
    const again = before.find((r) => r.version === version)
    const byName = (all: Package[]) => all.toSorted((a, b) => (a.name < b.name ? -1 : 1))
    if (again && !isDeepStrictEqual(byName(again.packages), byName(packages))) throw new Error(`${version} is published already, with other files: a change needs a new version`)
    const previous = before.filter((r) => r.version !== version).sort(newestFirst)[0]
    place.checkKeys(previous)

    // With what the fixed addresses lead to, which a broken run can leave behind the list.
    await place.tidy([used?.list, base?.list], version, ...linked.versions)
    const already = await target.list()

    const own: Package[] = []
    const scratch = join(place.work, 'file')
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
    await place.readPackages(own)

    const kept = previous?.packages.every(whole) ? [previous] : []
    if (previous && kept.length === 0) say(`${previous.version} is not whole on the server and leaves the list`)
    const date = again?.date ?? o.today ?? new Date().toISOString().slice(0, 10)
    const list = withRelease(base && { ...base.list, releases: kept }, { version, date, packages: again?.packages ?? packages }, channel)
    const now = await place.use(list, base, used)
    await place.turn(infoOf(version, (name) => there.get(name)), linked.info)
    await place.finish(now)
    return now.text
  } finally {
    place.end()
  }
}

class Higher extends Error {}
class NothingBefore extends Error {}

type Everywhere<T extends PlaceOptions> = Omit<T, 'channel' | 'target' | 'address' | 'earlier'> & {
  place: (channel: Channel) => Pick<PlaceOptions, 'target' | 'address' | 'earlier'>
}

// A candidate goes to the channel beta. A version goes to both, so that those who
// had its candidates get it too, unless beta is ahead of it already.
export async function publishRelease(o: Everywhere<PublishOptions>): Promise<Map<Channel, string>> {
  const signed = new Map<Channel, string>()
  if (!isCandidate(o.version)) signed.set('stable', await publish({ ...o, ...o.place('stable'), channel: 'stable' }))
  try {
    signed.set('beta', await publish({ ...o, ...o.place('beta'), channel: 'beta' }))
  } catch (error) {
    if (!(error instanceof Higher) || isCandidate(o.version)) throw error
    ;(o.say ?? console.log)(`beta stays as it is: ${error.message}`)
  }
  return signed
}

// Takes a version out of the list and turns the fixed addresses back to the one
// before. Apps that have it already keep it. Answers with the list in use, null
// when the channel has none.
export async function withdraw(o: PlaceOptions & { version: string }): Promise<string | null> {
  const { version, target } = o
  const place = new Place(o)
  try {
    const used = await place.inPlace()
    const linked = await place.linked()
    const base = place.latest(used)
    if (!base) return null
    const newest = base.list.releases.filter((r) => r.version !== version).sort(newestFirst)[0]
    if (!newest) throw new NothingBefore(`there is no version before ${version} to go back to: publish a higher one`)
    const there = await target.list()
    const files = [...newest.packages.map((p) => p.name), ...Object.values(downloads).map((rest) => `PetalBook-${newest.version}-${rest}`)]
    if (!files.every((name) => there.has(name)) || !newest.packages.every((p) => there.get(p.name) === p.size)) throw new Error(`${newest.version} is not whole on the server: publish a higher version`)
    place.checkKeys(newest)
    const has = base.list.releases.some((r) => r.version === version)
    const now = await place.use(has ? withoutRelease(base.list, version) : base.list, base, used)
    await place.turn(infoOf(newest.version, (name) => there.get(name)), linked.info)
    await place.finish(now)
    return now.text
  } finally {
    place.end()
  }
}

type Env = Record<string, string | undefined>

const needed: Record<string, string> = {
  UPDATES_KEY: 'the private key that signs the list (PEM)',
  UPLOAD_HOST: 'the name of the server in the private network',
  UPLOAD_PORT: "the port of the updates' own sshd",
  UPLOAD_USER: 'the upload account',
  UPLOAD_KEY: 'the private ssh key of the upload account',
  UPLOAD_HOST_KEY: "the server's public host key (its ssh_host_ed25519_key.pub)",
  TAILSCALE_CLIENT_ID: 'the client ID of the federated identity',
  TAILSCALE_AUDIENCE: 'the audience of the federated identity',
  TAILSCALE_TAG: 'the tag of the runner in the private network',
}

const signingKey = (env: Env): KeyObject => createPrivateKey(env['UPDATES_KEY'] ?? '')

const isKey = (value: string): boolean => {
  try {
    return createPrivateKey(value).asymmetricKeyType === 'ed25519'
  } catch {
    return false
  }
}

// What is missing or has the wrong form, a line each; never a value.
export function settings(env: Env, source: UpdateSource | null): string[] {
  const wrong = Object.entries(needed).flatMap(([name, what]) => (env[name]?.trim() ? [] : [`${name}: missing. It is ${what}`]))
  const check = (name: string, right: (value: string) => boolean, message: string) => {
    const value = env[name]
    if (value?.trim() && !right(value)) wrong.push(`${name}: ${message}`)
  }
  for (const name of ['UPDATES_KEY', 'UPDATES_SECOND_KEY']) check(name, isKey, 'not an Ed25519 private key in PEM')
  if (!source) wrong.push('build/updates.json: it has no address')
  else if (isKey(env['UPDATES_KEY'] ?? '') && !source.keys.includes(publicHalf(signingKey(env)))) wrong.push('UPDATES_KEY: its public half is not in build/updates.json')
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
  const { values } = parseArgs({ options: { tag: { type: 'string' }, prerelease: { type: 'string' }, files: { type: 'string' }, to: { type: 'string' }, earlier: { type: 'string' }, out: { type: 'string' }, withdraw: { type: 'boolean' } } })
  const need = (name: 'tag' | 'prerelease' | 'files' | 'to') => {
    const value = values[name]
    if (!value) throw new Error(`--${name} is missing`)
    return value
  }
  const version = need('tag').replace(/^v/, '')
  if (!need('tag').startsWith('v') || !isVersion(version)) throw new Error('--tag is not of the form v1.2.3 or v1.2.3-rc.1')
  if (!source) throw new Error('build/updates.json has no address')
  const config = JSON.parse(readFileSync(join(root, 'electron-builder.json'), 'utf8')) as { mac: { minimumSystemVersion: string } }
  const { env } = process
  const open: Sftp[] = []
  const target = (channel: Channel): Target => {
    if (need('to') !== 'sftp') return new Folder(join(need('to'), channel))
    const access: Access = { host: env['UPLOAD_HOST'] ?? '', port: Number(env['UPLOAD_PORT']), user: env['UPLOAD_USER'] ?? '', key: env['UPLOAD_KEY'] ?? '', hostKey: env['UPLOAD_HOST_KEY'] ?? '' }
    const sftp = new Sftp(access, `desktop/${channel}`)
    open.push(sftp)
    return sftp
  }
  // Kept with the releases as updates-<channel>.json.
  const earlier = (channel: Channel) => (values.earlier ? readdirSync(values.earlier).filter((name) => name.endsWith(`updates-${channel}.json`)).map((name) => readFileSync(join(values.earlier!, name), 'utf8')) : [])
  const common = {
    version,
    place: (channel: Channel) => ({ target: target(channel), address: `${source.address}/${channel}`, earlier: earlier(channel) }),
    key: signingKey(env),
    secondKey: env['UPDATES_SECOND_KEY'] ? createPrivateKey(env['UPDATES_SECOND_KEY']) : undefined,
    keys: source.keys,
    oldKeys: env['UPDATES_OLD_KEY'] ? [env['UPDATES_OLD_KEY'].trim()] : [],
    knownTo: (before: string) => (JSON.parse(execFileSync('git', ['show', `v${before}:build/updates.json`], { cwd: root, encoding: 'utf8', env: { PATH: env['PATH'] } })) as { keys: string[] }).keys,
    newKey: env['UPDATES_NEW_KEY_FOR'] === version,
  }
  const keep = (channel: Channel, text: string) => {
    if (!values.out) return
    mkdirSync(values.out, { recursive: true })
    writeFileSync(join(values.out, `updates-${channel}.json`), text)
  }
  try {
    if (values.withdraw) {
      let done = false
      for (const channel of ['stable', 'beta'] as const) {
        if (channel === 'stable' && isCandidate(version)) continue
        try {
          // Kept at once: GitHub is to stop offering it too, whatever fails afterwards.
          if (await withdraw({ ...common, ...common.place(channel), channel, signed: (text) => keep(channel, text) })) done = true
        } catch (error) {
          // Taken out of the other channel all the same; a candidate had only this one.
          if (!(error instanceof NothingBefore) || !done) throw error
          console.log(`::warning::${channel} still offers it: ${error.message}`)
        }
      }
    } else {
      if (!['true', 'false'].includes(need('prerelease'))) throw new Error('--prerelease is true or false')
      const signed = await publishRelease({ ...common, prerelease: values.prerelease === 'true', files: need('files'), macSystem: config.mac.minimumSystemVersion })
      for (const [channel, text] of signed) keep(channel, text)
    }
  } finally {
    for (const sftp of open) sftp.close()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: Error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
