// Publishing a release: into a folder of this computer, and over ssh to a server
// of this test's own. The keys are made here.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { downloads, expectedFiles, infoFile, publish, type PublishOptions, publishRelease, settings, withdraw } from '../scripts/publish.ts'
import { Folder, Sftp, type Target } from '../scripts/publishTarget.ts'
import { signingFor } from '../scripts/signing.ts'
import { publicHalf, signList } from '../scripts/updateList.ts'
import { attachLists } from '../scripts/attachLists.ts'
import { sourceFor } from '../scripts/updateSource.ts'
import type { Installer } from '../src/main/updates/install.ts'
import { type Channel, type List, maxSerial, readList } from '../src/main/updates/list.ts'
import { Updates } from '../src/main/updates/updates.ts'
import { ManualClock } from './clock.ts'

const pair = () => generateKeyPairSync('ed25519').privateKey
const pem = (key: KeyObject) => key.export({ type: 'pkcs8', format: 'pem' }) as string
const key = pair()
const root = fileURLToPath(new URL('..', import.meta.url))

function folderFor(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'pb-pub-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// The files of a release as the build workflow makes them.
function release(dir: string, version: string, content = version): string {
  const folder = mkdtempSync(join(dir, 'release-'))
  const sums = expectedFiles(version).map((name) => {
    const data = `${name} ${content} ${'x'.repeat(2000)}`
    writeFileSync(join(folder, name), data)
    return `${createHash('sha256').update(data).digest('hex')}  ${name}\n`
  })
  writeFileSync(join(folder, 'SHA256SUMS'), sums.join(''))
  return folder
}

// All that is in a channel's folder when only these versions are.
const whole = (...versions: string[]) => [...versions.flatMap((version) => [...expectedFiles(version), infoFile(version)]), 'desktop.json', 'updates.json'].sort()

// What is in a folder, behind an address, with the fixed addresses as nginx makes them.
async function serve(t: TestContext, folder: string) {
  const seen: string[] = []
  const http = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`)
    const [, channel, what] = /^(.*)\/download\/([a-z-]+)(?:\.json)?$/.exec(request.url!) ?? []
    const link = what && join(folder, channel!, 'desktop.json')
    if (link && what !== 'desktop') {
      const version = existsSync(link) && /^PetalBook-(.+)-desktop\.json$/.exec(readlinkSync(link))?.[1]
      const rest = downloads[what as keyof typeof downloads]
      if (!version || !rest) return response.writeHead(404).end()
      return response.writeHead(302, { location: `${channel}/PetalBook-${version}-${rest}` }).end()
    }
    const file = link || join(folder, request.url!)
    if (!existsSync(file) || !statSync(file).isFile()) return response.writeHead(404).end()
    const data = readFileSync(file)
    response.writeHead(200, { 'content-length': data.length })
    response.end(request.method === 'HEAD' ? undefined : data)
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  t.after(() => (http.closeAllConnections(), http.close()))
  return { seen, address: `http://127.0.0.1:${(http.address() as AddressInfo).port}` }
}

async function place(t: TestContext, channel: Channel = 'stable') {
  const dir = folderFor(t)
  const web = join(dir, 'web')
  const folder = join(web, channel)
  mkdirSync(folder, { recursive: true })
  const served = await serve(t, web)
  const target = new Folder(folder)
  const said: string[] = []
  const put = (version: string, over: Partial<PublishOptions> = {}) =>
    publish({ version, channel, knownTo: () => [publicHalf(key)], prerelease: version.includes('-'), files: release(dir, version), target, key, keys: [publicHalf(key)], address: `${served.address}/${channel}`, macSystem: '13.0', pause: 0, say: (line) => void said.push(line), ...over })
  const list = (): List => readList(readFileSync(join(folder, 'updates.json'), 'utf8'), [publicHalf(key)], 'stable')
  const names = () => readdirSync(folder).sort()
  // Every file with its content, to see that nothing changed.
  const fixed = async (what: string) => (await fetch(`${served.address}/${channel}/download/${what}`, { redirect: 'manual' })).headers.get('location')
  const all = () => Object.fromEntries(names().map((name) => [name, readFileSync(join(folder, name), 'utf8')]))
  return { dir, web, folder, target, put, list, names, all, fixed, said, ...served }
}

// Fails before the nth change of the target.
function failing(target: Target, at: number): Target {
  let changes = 0
  const change = () => {
    if (++changes === at) throw new Error('interrupted')
  }
  return {
    list: () => target.list(),
    get: (name, file) => target.get(name, file),
    put: async (file, name) => (change(), target.put(file, name)),
    remove: async (names) => (change(), target.remove(names)),
    link: async (to, name) => (change(), target.link(to, name)),
  }
}

test('a release goes out: packages, list, and only the version before stays', async (t) => {
  const p = await place(t)
  await p.put('1.0.0')
  assert.deepEqual([p.list().serial, p.list().releases.map((r) => r.version)], [1, ['1.0.0']])
  assert.deepEqual(p.list().releases[0]!.packages.map((x) => `${x.os} ${x.arch} ${x.system}`).sort(), ['linux x64 undefined', 'mac arm64 13.0', 'mac x64 13.0', 'win x64 undefined'])
  assert.deepEqual(p.names(), whole('1.0.0'))
  await p.put('1.1.0')
  const text = await p.put('1.2.0')
  assert.equal(text, readFileSync(join(p.folder, 'updates.json'), 'utf8'))
  assert.deepEqual([p.list().serial, p.list().releases.map((r) => r.version)], [3, ['1.2.0', '1.1.0']])
  assert.deepEqual(p.names(), whole('1.1.0', '1.2.0'))
})

test('interrupted at any point: the list in use names only what is there, and a repeat finishes it', async (t) => {
  // Six packages, the list, the file about the version, the switch, the removal.
  for (let at = 1; at <= 10; at++) {
    const p = await place(t)
    await p.put('1.0.0')
    await p.put('1.1.0')
    const before = readFileSync(join(p.folder, 'updates.json'), 'utf8')
    const files = release(p.dir, '1.2.0')
    await assert.rejects(p.put('1.2.0', { files, target: failing(p.target, at) }), /interrupted/, `change ${at}`)
    if (at <= 7) assert.equal(readFileSync(join(p.folder, 'updates.json'), 'utf8'), before)
    // The fixed addresses change all together, and to files that are there.
    const now = at <= 9 ? '1.1.0' : '1.2.0'
    for (const [what, rest] of Object.entries(downloads)) assert.equal(await p.fixed(what), `/stable/PetalBook-${now}-${rest}`, `change ${at}`)
    assert.equal(JSON.parse(readFileSync(join(p.folder, 'desktop.json'), 'utf8')).version, now)
    for (const rest of Object.values(downloads)) assert.ok(p.names().includes(`PetalBook-${now}-${rest}`))
    for (const x of p.list().releases.flatMap((r) => r.packages)) assert.ok(p.names().includes(x.name), x.name)
    await p.put('1.2.0', { files })
    assert.deepEqual([p.list().serial, p.list().releases.map((r) => r.version)], [3, ['1.2.0', '1.1.0']])
    assert.deepEqual(p.names(), whole('1.1.0', '1.2.0'))
    assert.equal(await p.fixed('mac'), '/stable/PetalBook-1.2.0-mac-universal.dmg')
  }
})

test('the fixed addresses: version and sizes, the files kept, and nothing of another app touched', async (t) => {
  const p = await place(t)
  await p.put('1.0.0')
  const info = async () => (await fetch(`${p.address}/stable/download/desktop.json`)).json()
  const size = (name: string) => statSync(join(p.folder, name)).size
  assert.deepEqual(await info(), {
    version: '1.0.0',
    files: {
      mac: { size: size('PetalBook-1.0.0-mac-universal.dmg') },
      windows: { size: size('PetalBook-1.0.0-win-x64.exe') },
      'linux-appimage': { size: size('PetalBook-1.0.0-linux-x86_64.AppImage') },
      'linux-deb': { size: size('PetalBook-1.0.0-linux-amd64.deb') },
    },
  })
  const others = ['PetalBook-0.1.0-android.apk', 'PetalBook-0.1.0-android.json', 'android.json']
  for (const name of others) writeFileSync(join(p.folder, name), 'of the Android release')
  // Interrupted twice before the switch, by two versions: what they name is still there.
  const beforeSwitch = failing(p.target, 9)
  await assert.rejects(p.put('1.1.0', { target: beforeSwitch }), /interrupted/)
  await assert.rejects(p.put('1.2.0', { target: failing(p.target, 9) }), /interrupted/)
  await assert.rejects(p.put('1.3.0', { target: failing(p.target, 4) }), /interrupted/)
  assert.equal(await p.fixed('windows'), '/stable/PetalBook-1.0.0-win-x64.exe')
  for (const name of expectedFiles('1.0.0')) assert.ok(p.names().includes(name), name)
  await p.put('1.3.0')
  assert.equal((await info()).version, '1.3.0')
  assert.deepEqual(p.names(), [...whole('1.2.0', '1.3.0'), ...others].sort())
})

test('a link to a file that is gone is replaced', async (t) => {
  const p = await place(t)
  const files = release(p.dir, '1.0.0')
  await p.put('1.0.0', { files })
  rmSync(join(p.folder, infoFile('1.0.0')))
  await p.put('1.0.0', { files })
  assert.deepEqual(p.names(), whole('1.0.0'))
})

test('what a broken run of another version left is removed, files of others are not', async (t) => {
  const p = await place(t)
  await p.put('1.0.0')
  await assert.rejects(p.put('1.1.0', { target: failing(p.target, 4) }))
  for (const name of [expectedFiles('1.1.0')[5], 'desktop.json', 'updates.json']) writeFileSync(join(p.folder, `${name}.part`), 'half')
  writeFileSync(join(p.folder, 'index.html'), 'not ours')
  await p.put('1.1.1')
  assert.deepEqual(p.names(), [...whole('1.0.0', '1.1.1'), 'index.html'].sort())
})

test('a repeat changes nothing that is right, and mends what is not', async (t) => {
  const p = await place(t)
  const files = release(p.dir, '1.0.0')
  await p.put('1.0.0', { files })
  const before = p.all()
  const text = await p.put('1.0.0', { files, target: failing(p.target, 1), today: '2030-01-01' })
  assert.equal(text, before['updates.json'])
  assert.deepEqual(p.all(), before)
  // One is gone, one has other content of the same size.
  const [gone, wrong] = expectedFiles('1.0.0')
  rmSync(join(p.folder, gone!))
  writeFileSync(join(p.folder, wrong!), 'y'.repeat(before[wrong!]!.length))
  await p.put('1.0.0', { files })
  assert.deepEqual(p.all(), before)
})

test('a lower version, and the same one with other files, are refused', async (t) => {
  const p = await place(t)
  await p.put('1.2.0')
  const before = p.all()
  await assert.rejects(p.put('1.1.9'), /1\.2\.0/)
  await assert.rejects(p.put('1.2.0', { files: release(p.dir, '1.2.0', 'other') }), /other files/)
  assert.deepEqual(p.all(), before)
})

test('a missing platform, and a file that differs from SHA256SUMS or is not in it, are refused', async (t) => {
  const p = await place(t)
  await p.put('1.0.0')
  const before = p.all()
  const refused = async (change: (folder: string) => void, message: RegExp) => {
    const files = release(p.dir, '1.1.0')
    change(files)
    await assert.rejects(p.put('1.1.0', { files }), message)
    assert.deepEqual(p.all(), before)
  }
  const [name] = expectedFiles('1.1.0')
  const sums = (folder: string, change: (text: string) => string) => writeFileSync(join(folder, 'SHA256SUMS'), change(readFileSync(join(folder, 'SHA256SUMS'), 'utf8')))
  for (const each of expectedFiles('1.1.0')) await refused((f) => rmSync(join(f, each)), new RegExp(`missing.*${each}`))
  await refused((f) => writeFileSync(join(f, name!), 'changed'), /differs from SHA256SUMS/)
  await refused((f) => sums(f, (text) => text.replace(/^.*\n/, '')), /not in SHA256SUMS/)
  await refused((f) => rmSync(join(f, 'SHA256SUMS')), /SHA256SUMS/)
  await refused((f) => writeFileSync(join(f, 'PetalBook-1.1.0-win-arm64.exe'), 'x'), /unknown.*win-arm64/)
})

test('a wrong key, and a list in place that is signed with another, stop before anything is changed', async (t) => {
  const p = await place(t)
  await assert.rejects(p.put('1.0.0', { key: pair() }), /not one of the app's keys/)
  assert.deepEqual(p.names(), [])
  await p.put('1.0.0')
  const before = p.all()
  // The key was replaced: the old list is read only when its key is named.
  const next = pair()
  const changed = { key: next, keys: [publicHalf(next)] }
  await assert.rejects(p.put('1.1.0', changed), /not signed with a key/)
  assert.deepEqual(p.all(), before)
  const text = await p.put('1.1.0', { ...changed, oldKeys: [publicHalf(key)], newKey: true })
  assert.equal(readList(text, [publicHalf(next)], 'stable').serial, 2)
})

test('beta and stable: the version and GitHub must agree, and each has its own list and files', async (t) => {
  const p = await place(t)
  const beta = join(p.web, 'beta')
  mkdirSync(beta)
  const toBeta = { channel: 'beta' as const, target: new Folder(beta), address: `${p.address}/beta` }
  await p.put('1.0.0')
  await assert.rejects(p.put('1.1.0-rc.1', { prerelease: false }), /pre-release/)
  await assert.rejects(p.put('1.1.0', { prerelease: true }), /pre-release/)
  const before = p.all()
  await p.put('1.1.0-rc.1', toBeta)
  await p.put('1.1.0-rc.2', toBeta)
  await p.put('1.1.0-rc.10', toBeta)
  await assert.rejects(p.put('1.1.0-rc.9', toBeta), /1\.1\.0-rc\.10/)
  assert.deepEqual(p.all(), before)
  const list = readList(readFileSync(join(beta, 'updates.json'), 'utf8'), [publicHalf(key)], 'beta')
  assert.deepEqual([list.serial, list.releases.map((r) => r.version)], [3, ['1.1.0-rc.10', '1.1.0-rc.2']])
  const source = { address: 'https://updates.example/desktop', keys: [], trial: false }
  assert.equal(sourceFor(source, '1.1.0-rc.1').address, 'https://updates.example/desktop/beta')
  assert.equal(sourceFor(source, '1.1.0').address, 'https://updates.example/desktop/stable')
  assert.equal(sourceFor({ ...source, trial: true }, '1.1.0').address, source.address)
})

test('the list was lost on the server, or an older one put back: the numbers go on', async (t) => {
  const p = await place(t)
  const first = await p.put('1.0.0')
  const second = await p.put('1.1.0')
  rmSync(join(p.folder, 'updates.json'))
  await p.put('1.2.0', { earlier: [first, second, 'not a list'] })
  assert.deepEqual([p.list().serial, p.list().releases.map((r) => r.version)], [3, ['1.2.0', '1.1.0']])
  const third = readFileSync(join(p.folder, 'updates.json'), 'utf8')
  writeFileSync(join(p.folder, 'updates.json'), first)
  await assert.rejects(p.put('1.1.5', { earlier: [second, third] }), /1\.2\.0/)
  // The files are gone too: the list does not name the version before.
  for (const name of p.names()) rmSync(join(p.folder, name))
  await p.put('1.4.0', { earlier: [third] })
  assert.deepEqual(p.list().releases.map((r) => r.version), ['1.4.0'])
  assert.equal(p.list().serial, readList(third, [publicHalf(key)], 'stable').serial + 1)
})

test('the public address shows something else: the old list stays in use', async (t) => {
  const p = await place(t)
  await p.put('1.0.0')
  const before = readFileSync(join(p.folder, 'updates.json'), 'utf8')
  const wrong: typeof fetch = async (url, options) => (String(url).endsWith('.exe') ? new Response('something else') : fetch(url, options))
  await assert.rejects(p.put('1.1.0', { fetch: wrong }), /public address.*\.exe/)
  assert.equal(readFileSync(join(p.folder, 'updates.json'), 'utf8'), before)
  // A list that a cache still holds: nothing is removed.
  const stale: typeof fetch = async (url, options) => (String(url).endsWith('updates.json') ? new Response(before) : fetch(url, options))
  await p.put('1.1.0')
  await assert.rejects(p.put('1.2.0', { fetch: stale }), /public address.*list/)
  assert.ok(p.names().includes(expectedFiles('1.0.0')[0]!))
})

test('a new signing key must be known to the version before, or be allowed for this one', async (t) => {
  const p = await place(t)
  await p.put('1.0.0')
  const next = pair()
  const asked: string[] = []
  const change = { key: next, keys: [publicHalf(next), publicHalf(key)], knownTo: (version: string) => (asked.push(version), [publicHalf(key)]) }
  await assert.rejects(p.put('1.1.0', change), /1\.0\.0 does not know/)
  assert.deepEqual([asked, p.list().serial], [['1.0.0'], 1])
  // Signed with both, everyone takes it.
  const both = await p.put('1.1.0', { ...change, secondKey: key })
  for (const known of [key, next]) assert.equal(readList(both, [publicHalf(known)], 'stable').serial, 2)
  assert.equal(await p.put('1.1.0', { ...change, secondKey: key, files: release(p.dir, '1.1.0') }), both)
  await p.put('1.2.0', { ...change, newKey: true })
  assert.throws(() => p.list(), /not signed/)
})

test('a list that the app would refuse is not put in place', async (t) => {
  const p = await place(t)
  await p.put('1.0.0')
  const last = signList({ ...p.list(), serial: maxSerial }, key)
  writeFileSync(join(p.folder, 'updates.json'), last)
  await assert.rejects(p.put('1.1.0'), /the app would refuse/)
  assert.equal(readFileSync(join(p.folder, 'updates.json'), 'utf8'), last)
  assert.equal(await p.fixed('mac'), '/stable/PetalBook-1.0.0-mac-universal.dmg')
})

test('a damaged file about the version counts as none, and nothing it may have named is lost', async (t) => {
  for (const damage of ['', '{"version":', '{"version":"../x"}', 'null']) {
    const p = await place(t)
    await p.put('1.0.0')
    await p.put('1.1.0')
    writeFileSync(join(p.folder, infoFile('1.1.0')), damage)
    await assert.rejects(p.put('1.2.0', { target: failing(p.target, 3) }), /interrupted/)
    for (const name of [...expectedFiles('1.0.0'), ...expectedFiles('1.1.0')]) assert.ok(p.names().includes(name))
    await p.put('1.2.0')
    assert.equal(await p.fixed('mac'), '/stable/PetalBook-1.2.0-mac-universal.dmg')
    assert.deepEqual(p.names(), whole('1.1.0', '1.2.0'))
  }
  // The link leads nowhere while another such file is there.
  const p = await place(t)
  await p.put('1.0.0')
  rmSync(join(p.folder, infoFile('1.0.0')))
  writeFileSync(join(p.folder, infoFile('0.9.0')), '{}')
  await p.put('1.1.0')
  assert.equal(await p.fixed('mac'), '/stable/PetalBook-1.1.0-mac-universal.dmg')
})

test('a withdrawal that fails after the list hands on the new list all the same', async (t) => {
  const p = await place(t)
  await p.put('1.0.0')
  await p.put('1.1.0')
  const signed: string[] = []
  const back = (over: object) => withdraw({ version: '1.1.0', channel: 'stable', target: p.target, address: `${p.address}/stable`, key, keys: [publicHalf(key)], knownTo: () => [publicHalf(key)], pause: 0, say: () => {}, signed: (text) => void signed.push(text), ...over })
  // Our server has not changed.
  await assert.rejects(back({ target: failing(p.target, 1) }), /interrupted/)
  assert.deepEqual(signed, [])
  // The public address does not give it; the addresses are not turned.
  await assert.rejects(back({ fetch: async () => new Response('x') }), /as published/)
  await assert.rejects(back({ target: failing(p.target, 1) }), /interrupted/)
  assert.deepEqual(signed.map((text) => readList(text, [publicHalf(key)], 'stable').releases.map((r) => r.version)), [['1.0.0'], ['1.0.0']])
  assert.equal(signed[0], readFileSync(join(p.folder, 'updates.json'), 'utf8'))
})

test('the lists on GitHub: on the newest release too, and never one of a lower number', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-lists-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const other = generateKeyPairSync('ed25519').privateKey
  const list = (serial: number, by = key, channel: 'stable' | 'beta' = 'stable') => signList({ v: 1, channel, serial, releases: [] }, by)
  // What gh does, for the releases here; the last one is the newest.
  const github = (releases: Record<string, Record<string, string>>) => {
    const uploads: string[] = []
    const gh = (...args: string[]): string => {
      const [, what, first] = args
      const tag = first!.startsWith('-') ? Object.keys(releases).at(-1)! : first!
      if (what === 'view') return JSON.stringify({ tagName: tag, assets: Object.keys(releases[tag]!).map((name) => ({ name })) })
      if (what === 'download') {
        const name = args[args.indexOf('--pattern') + 1]!
        writeFileSync(join(args[args.indexOf('--dir') + 1]!, name), releases[tag]![name]!)
        return ''
      }
      assert.deepEqual([what, args[4]], ['upload', '--clobber'])
      const name = args[3]!.split(/[\\/]/).at(-1)!
      releases[tag]![name] = readFileSync(args[3]!, 'utf8')
      uploads.push(`${tag} ${name}`)
      return ''
    }
    return { releases, uploads, gh }
  }
  const attach = (g: ReturnType<typeof github>, tag: string, lists: Record<string, string>) => {
    const folder = mkdtempSync(join(dir, 'lists-'))
    for (const [name, text] of Object.entries(lists)) writeFileSync(join(folder, name), text)
    attachLists({ tag, folder, keys: [publicHalf(key)], gh: g.gh, say: () => {} })
    return g.uploads.splice(0)
  }
  const [stable, beta] = ['updates-stable.json', 'updates-beta.json']
  const g = github({ 'v1.0.0': { [stable]: list(1) }, 'v1.1.0': {} })
  assert.deepEqual(attach(g, 'v1.1.0', { [stable]: list(2), [beta]: list(5, key, 'beta') }), [`v1.1.0 ${beta}`, `v1.1.0 ${stable}`])
  assert.deepEqual(attach(g, 'v1.1.0', { [stable]: list(2) }), [])
  // The job of an old run started again.
  assert.deepEqual(attach(g, 'v1.0.0', { [stable]: list(1) }), [])
  assert.equal(g.releases['v1.1.0']![stable], list(2))
  // The older version withdrawn: the newest first.
  assert.deepEqual(attach(g, 'v1.0.0', { [stable]: list(3) }), [`v1.1.0 ${stable}`, `v1.0.0 ${stable}`])
  assert.deepEqual(attach(g, 'v1.1.0', { [stable]: list(2) }), [])

  // Not believed: what says a lower number is replaced; a higher one may have a later key.
  for (const text of ['damaged', list(1, other)]) assert.deepEqual(attach(github({ 'v1.1.0': { [stable]: text } }), 'v1.1.0', { [stable]: list(2) }), [`v1.1.0 ${stable}`])
  const later = github({ 'v1.1.0': { [stable]: list(3, other) } })
  assert.throws(() => attach(later, 'v1.1.0', { [stable]: list(2) }), /number 3.*not signed/)
  assert.deepEqual(later.uploads, [])
  // Nor is anything put there that no app would take.
  assert.throws(() => attach(github({ 'v1.1.0': {} }), 'v1.1.0', { [stable]: list(2, other) }), /not signed/)
  // One that is there and cannot be read is no reason to replace it.
  const unread = github({ 'v1.1.0': { [stable]: list(3) } })
  const { gh } = unread
  unread.gh = (...args) => { if (args[1] === 'download') throw new Error('no network'); return gh(...args) }
  assert.throws(() => attach(unread, 'v1.1.0', { [stable]: list(2) }), /no network/)
  assert.deepEqual(unread.uploads, [])
})

test('a version is withdrawn: the list, and the fixed addresses back to the one before', async (t) => {
  // The list, the switch, the removal.
  for (let at = 1; at <= 4; at++) {
    const p = await place(t)
    await p.put('1.0.0')
    await p.put('1.1.0')
    const back = (target: Target = p.target) => withdraw({ version: '1.1.0', channel: 'stable', target, address: `${p.address}/stable`, key, keys: [publicHalf(key)], knownTo: () => [publicHalf(key)], pause: 0, say: () => {} })
    if (at <= 3) await assert.rejects(back(failing(p.target, at)), /interrupted/)
    const text = await back()
    assert.equal(text, readFileSync(join(p.folder, 'updates.json'), 'utf8'))
    assert.deepEqual([p.list().serial, p.list().releases.map((r) => r.version)], [3, ['1.0.0']])
    assert.equal(await p.fixed('mac'), '/stable/PetalBook-1.0.0-mac-universal.dmg')
    assert.equal((await (await fetch(`${p.address}/stable/download/desktop.json`)).json()).version, '1.0.0')
    assert.deepEqual(p.names(), whole('1.0.0'))
    const before = p.all()
    await back(failing(p.target, 1))
    assert.deepEqual(p.all(), before)
    // The only one there is stays.
    await assert.rejects(withdraw({ version: '1.0.0', channel: 'stable', target: p.target, address: `${p.address}/stable`, key, keys: [publicHalf(key)], knownTo: () => [], pause: 0, say: () => {} }), /no version before/)
    assert.deepEqual(p.all(), before)
    await p.put('1.1.1')
    assert.equal(p.list().serial, 4)
  }
})

test('the workflows: the build is proved before the key is used, and no name of a tag is pasted into a script', () => {
  const read = (name: string) => readFileSync(join(root, '.github/workflows', name), 'utf8')
  const publishing = read('publish.yml')
  const [verified, signed] = [publishing.indexOf('gh attestation verify'), publishing.indexOf('node scripts/publish.ts --tag')]
  assert.ok(verified > 0 && verified < signed)
  for (const part of ['--repo "$GH_REPO"', '--signer-workflow "$GH_REPO/.github/workflows/build.yml"', '--source-ref "$GITHUB_REF"', '--source-digest "$GITHUB_SHA"']) assert.ok(publishing.includes(part), part)
  // The list comes to the release after the packages are read back, and where the app looks.
  const attach = publishing.slice(publishing.indexOf('\n  attach:'))
  assert.match(attach, /\n    needs: publish\n/)
  assert.ok(attach.includes('node scripts/attachLists.ts'))
  // After a withdrawal whatever fails, once there is a new list; otherwise only after all is well.
  assert.ok(attach.includes("if: ${{ always() && (needs.publish.result == 'success' || (inputs.withdraw == true && needs.publish.outputs.lists != '')) }}"))
  assert.ok(publishing.includes("if: ${{ success() || (always() && env.WITHDRAW == 'true') }}"))
  const build = read('build.yml')
  assert.ok(build.includes('run: npm run test:sources'))
  assert.match(build, /gh release create .*--draft.* PetalBook-\*/)
  assert.ok(build.indexOf('actions/attest') > 0 && build.indexOf('actions/attest') < build.indexOf('gh release create'))
  for (const text of [publishing, build]) {
    let depth = -1
    for (const line of text.split('\n')) {
      const indent = line.search(/\S/)
      if (depth >= 0 && indent >= 0 && indent <= depth) depth = -1
      const run = /^( *(?:- )?)run:/.exec(line)
      if (run) depth = run[1]!.length
      if (depth >= 0) assert.ok(!/\$\{\{ *(github|inputs|steps)\b|github\.ref/.test(line), line)
    }
  }
})

test("the desktop's own updater takes what was published", async (t) => {
  const p = await place(t)
  await p.put('1.0.0')
  await p.put('1.1.0')
  const got: string[] = []
  const installer: Installer = { extension: 'exe', prepare: async (next) => void got.push(readFileSync(next.file, 'utf8')), current: async () => null, install: async () => true, back: async () => true, forget: () => {} }
  const look = async (running: string, address = `${p.address}/stable`) => {
    const updates = new Updates({ folder: folderFor(t), running, target: { os: 'win', arch: 'x64', system: '10.0.26100' }, address, keys: [publicHalf(key)], fetch, installer, metered: async () => false, changed: () => {}, clock: new ManualClock() })
    await updates.check()
    await updates.settled()
    const { step, next, problem } = updates.state()
    return [step, next, problem]
  }
  assert.deepEqual(await look('1.0.0'), ['ready', '1.1.0', null])
  assert.deepEqual(got, [readFileSync(join(p.folder, 'PetalBook-1.1.0-win-x64.exe'), 'utf8')])
  assert.deepEqual(await look('1.1.0'), ['none', null, null])
  // From one candidate to the next, and to the version itself, each app at the
  // address its build has.
  mkdirSync(join(p.web, 'beta'))
  const everywhere = (version: string) => publishRelease({ version, prerelease: version.includes('-'), files: release(p.dir, version), place: (channel) => ({ target: new Folder(join(p.web, channel)), address: `${p.address}/${channel}` }), key, keys: [publicHalf(key)], knownTo: () => [publicHalf(key)], macSystem: '13.0', pause: 0, say: (line) => void p.said.push(line) })
  const own = (version: string) => sourceFor({ address: p.address, keys: [], trial: false }, version).address
  await everywhere('1.2.0-rc.1')
  await everywhere('1.2.0-rc.2')
  assert.deepEqual(await look('1.2.0-rc.1', own('1.2.0-rc.1')), ['ready', '1.2.0-rc.2', null])
  assert.deepEqual(await look('1.1.0', own('1.1.0')), ['none', null, null])
  const signed = await everywhere('1.2.0')
  assert.deepEqual([...signed.keys()], ['stable', 'beta'])
  assert.deepEqual(await look('1.2.0-rc.2', own('1.2.0-rc.2')), ['ready', '1.2.0', null])
  assert.deepEqual(await look('1.1.0', own('1.1.0')), ['ready', '1.2.0', null])
  // A repair of the old version while a later candidate is out: not for testers.
  await everywhere('1.3.0-rc.1')
  assert.deepEqual([...(await everywhere('1.2.1')).keys()], ['stable'])
  assert.deepEqual(await look('1.2.0', own('1.2.0')), ['ready', '1.2.1', null])
  assert.deepEqual(await look('1.2.0-rc.2', own('1.2.0-rc.2')), ['ready', '1.3.0-rc.1', null])
  assert.equal(await p.fixed('mac'), '/stable/PetalBook-1.2.1-mac-universal.dmg')
  // The list of one channel in the place of the other is refused.
  writeFileSync(join(p.folder, 'updates.json'), readFileSync(join(p.web, 'beta/updates.json')))
  assert.deepEqual(await look('1.2.0', own('1.2.0')), ['none', null, 'refused'])
  await assert.rejects(everywhere('1.4.0'), /channel/)
})

test('the command, with a folder in place of the server; the key is in no output and no file', async (t) => {
  const p = await place(t)
  const run = (env: Record<string, string>, ...args: string[]) =>
    new Promise<{ status: number | null; text: string }>((resolve) => {
      const child = spawn(process.execPath, [join(root, 'scripts/publish.ts'), ...args], { env: { ...process.env, TMPDIR: p.dir, TEMP: p.dir, TMP: p.dir, ...env } })
      let text = ''
      child.stdout.on('data', (d) => (text += d))
      child.stderr.on('data', (d) => (text += d))
      child.on('close', (status) => resolve({ status, text }))
    })
  const env = { UPDATES_KEY: pem(key), PETALBOOK_UPDATES: JSON.stringify({ address: p.address, keys: [publicHalf(key)] }) }
  mkdirSync(join(p.web, 'beta'))
  const out = join(p.dir, 'signed')
  const args = ['--tag', 'v1.0.0', '--prerelease', 'false', '--files', release(p.dir, '1.0.0'), '--to', p.web, '--out', out]
  const done = await run(env, ...args)
  assert.equal(done.status, 0, done.text)
  assert.deepEqual(readdirSync(out).sort(), ['updates-beta.json', 'updates-stable.json'])
  for (const channel of ['stable', 'beta']) assert.equal(readFileSync(join(out, `updates-${channel}.json`), 'utf8'), readFileSync(join(p.web, channel, 'updates.json'), 'utf8'))
  const secret = pem(key).split('\n')[1]!
  assert.ok(!done.text.includes(secret))
  for (const entry of readdirSync(p.dir, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) assert.ok(!readFileSync(join(entry.parentPath, entry.name), 'utf8').includes(secret), entry.name)
  const other = await run(env, ...args.with(1, 'main'))
  assert.equal(other.status, 1)
  assert.match(other.text, /v1\.2\.3/)
})

test('what the environment lacks is said by name, and no value is repeated', () => {
  const updates = { address: 'https://updates.example/desktop', keys: [publicHalf(key)], trial: false }
  const ssh = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGhvc3RrZXlob3N0a2V5aG9zdGtleWhvc3RrZXlob3N0a2V5'
  const full = { UPDATES_KEY: pem(key), UPLOAD_HOST: 'host.example', UPLOAD_PORT: '2022', UPLOAD_USER: 'someone', UPLOAD_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----', UPLOAD_HOST_KEY: ssh, TAILSCALE_CLIENT_ID: 'a', TAILSCALE_AUDIENCE: 'b', TAILSCALE_TAG: 'tag:c' }
  assert.deepEqual(settings(full, updates), [])
  const none = settings({ UPLOAD_HOST: '' }, null)
  for (const name of [...Object.keys(full), 'build/updates.json']) assert.ok(none.some((line) => line.startsWith(name)), name)
  const wrong = settings({ ...full, UPDATES_KEY: 'secret-one', UPLOAD_HOST: '-oProxyCommand=secret-two', UPLOAD_HOST_KEY: 'secret-three', UPLOAD_PORT: 'secret-four' }, updates)
  assert.deepEqual(wrong.map((line) => line.split(':')[0]), ['UPDATES_KEY', 'UPLOAD_HOST', 'UPLOAD_HOST_KEY', 'UPLOAD_PORT'])
  assert.ok(!wrong.join().includes('secret-'))
  assert.match(settings({ ...full, UPDATES_KEY: pem(pair()) }, updates).join(), /UPDATES_KEY.*build\/updates\.json/)
})

test('signing: with all secrets, without any, and a stable release for macOS only signed', () => {
  const mac = { CSC_LINK: 'a', CSC_KEY_PASSWORD: 'b', NOTARY_KEY: 'c', NOTARY_KEY_ID: 'd', NOTARY_ISSUER: 'e' }
  assert.equal(signingFor('mac', 'v1.0.0', mac).signed, true)
  assert.throws(() => signingFor('mac', 'v1.0.0', {}), /CSC_LINK/)
  for (const tag of ['v1.0.0-rc.1', null]) {
    const without = signingFor('mac', tag, { CSC_LINK: '' })
    assert.equal(without.signed, false)
    assert.match(without.notice!, /not signed/)
  }
  // Half of them is a mistake, whatever is built.
  assert.throws(() => signingFor('mac', null, { CSC_LINK: 'a' }), /NOTARY_KEY/)
  assert.equal(signingFor('win', 'v1.0.0', {}).signed, false)
  assert.deepEqual(signingFor('linux', 'v1.0.0', {}), { signed: false })
})

// The server's side: the shipped rules on an sshd of this test's own, which runs
// as this user. What needs root, the chroot, is replaced by a starting folder.
const sshd = '/usr/sbin/sshd'
const noSshd = process.platform !== 'linux' || !existsSync(sshd) || !['sftp', 'ssh-keygen'].every((name) => spawnSync('sh', ['-c', `command -v ${name}`]).status === 0)
// A folder with default access rules would leave the key readable, which ssh refuses.
function makeKey(file: string): void {
  assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', file]).status, 0)
  chmodSync(file, 0o600)
}
const rules = () => readFileSync(join(root, 'deploy/updates/sshd.conf'), 'utf8')

test('the rules for sshd as they are shipped: only files, only by key', { skip: noSshd }, (t) => {
  const dir = folderFor(t)
  makeKey(join(dir, 'host'))
  writeFileSync(join(dir, 'conf'), rules().replace(/^HostKey .*$/m, `HostKey ${join(dir, 'host')}`))
  const { stdout, stderr } = spawnSync(sshd, ['-T', '-f', join(dir, 'conf')], { encoding: 'utf8' })
  const lines = ['disableforwarding yes', 'permittty no', 'permituserrc no', 'authenticationmethods publickey', 'passwordauthentication no', 'chrootdirectory /srv/petalbook-updates', 'allowusers petalbook-upload', 'port 2022', 'strictmodes yes']
  for (const line of lines) assert.ok(stdout.includes(`${line}\n`), `${line}: ${stderr}`)
  assert.match(stdout, /^forcecommand internal-sftp .*-p /m)
  // Until the host's address is entered nobody else reaches it.
  assert.deepEqual(stdout.match(/^listenaddress .*$/gm), ['listenaddress 127.0.0.1:2022'])
})

test('over ssh: a release goes out, an interruption leaves the old one, and the key can do nothing else', { skip: noSshd }, async (t) => {
  const p = await place(t)
  const server = join(p.dir, 'server')
  mkdirSync(join(server, 'desktop/stable'), { recursive: true })
  mkdirSync(join(server, 'desktop/beta'))
  const at = (name: string) => join(p.dir, name)
  for (const name of ['host', 'upload', 'other']) makeKey(at(name))
  writeFileSync(at('authorized'), `from="127.0.0.1",restrict ${readFileSync(at('upload.pub'), 'utf8')}`, { mode: 0o600 })
  const user = userInfo().username
  const own = rules()
    .replace('AllowUsers petalbook-upload', `AllowUsers ${user}`)
    .replace(/^ChrootDirectory.*$/m, 'StrictModes no')
    .replace(/^AuthorizedKeysFile .*$/m, `AuthorizedKeysFile ${at('authorized')}`)
    .replace(/^HostKey .*$/m, `HostKey ${at('host')}`)
    .replace('ForceCommand internal-sftp ', `ForceCommand internal-sftp -d ${server} `)
  const free = createServer()
  await new Promise<void>((resolve) => free.listen(0, '127.0.0.1', resolve))
  const { port } = free.address() as AddressInfo
  await new Promise((resolve) => free.close(resolve))
  writeFileSync(at('sshd.conf'), own.replace(/^Port .*$/m, `Port ${port}`))
  const daemon = spawn(sshd, ['-D', '-e', '-f', at('sshd.conf')], { stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  daemon.stderr.on('data', (d) => (log += d))
  t.after(() => daemon.kill())
  for (let i = 0; ; i++) {
    const up = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => (socket.destroy(), resolve(true))).once('error', () => resolve(false))
    })
    if (up) break
    assert.ok(i < 50, log)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const served = await serve(t, server)
  const access = { host: '127.0.0.1', port, user, key: readFileSync(at('upload'), 'utf8'), hostKey: readFileSync(at('host.pub'), 'utf8') }
  const sftp = (over: Partial<typeof access> = {}, folder = 'desktop/stable') => {
    const target = new Sftp({ ...access, ...over }, folder)
    t.after(() => target.close())
    return target
  }
  const to = { target: sftp(), address: `${served.address}/desktop/stable` }
  const there = () => readdirSync(join(server, 'desktop/stable')).sort()
  const list = () => readList(readFileSync(join(server, 'desktop/stable/updates.json'), 'utf8'), [publicHalf(key)], 'stable')
  await p.put('1.0.0', to)
  await p.put('1.1.0', to)
  const files = release(p.dir, '1.2.0')
  for (const name of expectedFiles('1.2.0')) chmodSync(join(files, name), 0o600)
  await assert.rejects(p.put('1.2.0', { ...to, files, target: failing(to.target, 7) }), /interrupted/)
  assert.equal(list().serial, 2)
  await p.put('1.2.0', { ...to, files })
  await p.put('1.2.0', { ...to, files, target: failing(to.target, 1) })
  assert.deepEqual([list().serial, list().releases.map((r) => r.version)], [3, ['1.2.0', '1.1.0']])
  assert.deepEqual(there(), whole('1.1.0', '1.2.0'))
  assert.ok(lstatSync(join(server, 'desktop/stable/desktop.json')).isSymbolicLink())
  assert.equal(readlinkSync(join(server, 'desktop/stable/desktop.json')), infoFile('1.2.0'))
  // The web server is another account.
  for (const name of there()) assert.ok(statSync(join(server, 'desktop/stable', name)).mode & 0o004, name)
  await p.put('1.3.0-rc.1', { channel: 'beta', target: sftp({}, 'desktop/beta'), address: `${served.address}/desktop/beta` })

  // Another host key, another key, a folder that is not there.
  await assert.rejects(sftp({ hostKey: readFileSync(at('other.pub'), 'utf8') }).list(), /host key/i)
  await assert.rejects(sftp({ key: readFileSync(at('other'), 'utf8') }).list(), /denied/i)
  await assert.rejects(sftp({}, 'desktop/none').list(), /not found|no such/i)

  // What else the key could be tried for.
  const options = ['-F', '/dev/null', '-i', at('upload'), '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${at('known')}`, '-o', 'LogLevel=ERROR']
  spawnSync('ssh', [...options, '-p', String(port), `${user}@127.0.0.1`, `touch ${at('ran')}`], { input: '', timeout: 10_000 })
  assert.ok(!existsSync(at('ran')))
  const forward = spawn('ssh', [...options, '-p', String(port), '-W', `127.0.0.1:${new URL(served.address).port}`, `${user}@127.0.0.1`])
  let through = ''
  forward.stdout.on('data', (d) => (through += d))
  forward.stdin.on('error', () => {})
  forward.stdin.write('GET / HTTP/1.0\r\n\r\n')
  await new Promise((resolve) => forward.on('close', resolve))
  assert.equal(through, '')
  const batch = (line: string) => spawnSync('sftp', [...options, '-P', String(port), '-b', '-', `${user}@127.0.0.1`], { input: `${line}\n`, encoding: 'utf8', timeout: 10_000 })
  assert.equal(batch('ls desktop').status, 0)
  for (const line of ['mkdir desktop/more', `ln desktop/stable/updates.json desktop/stable/link`, 'chmod 777 desktop/stable/updates.json', 'rmdir desktop/beta']) assert.notEqual(batch(line).status, 0, line)
})
