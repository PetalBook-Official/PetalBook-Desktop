import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { download, unpack } from '../scripts/archive.ts'
import { engineAsset, gitAsset, keepEngine, keepGit, parseTarget, readPins, webAsset } from '../scripts/pins.ts'
import { tarGz } from './tar.ts'

const temps: string[] = []
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'pb-fetch-'))
  temps.push(d)
  return d
}
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })))

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const all = (name: string) => name

test('a wrong hash is refused and nothing is unpacked', () => {
  const archive = tarGz([{ name: 'a/file', data: 'x' }])
  const dest = join(temp(), 'out')
  assert.throws(() => unpack(archive, '0'.repeat(64), dest, all), /SHA-256/)
  assert.equal(existsSync(dest), false)
})

test('a good archive is unpacked, with links and only what is kept', () => {
  const archive = tarGz([
    { name: './d/', type: '5' },
    { name: './d/keep', data: 'hello', mode: 0o755 },
    { name: './d/link', type: '2', link: 'keep' },
    { name: './d/drop', data: 'no' },
  ])
  const dest = join(temp(), 'out')
  unpack(archive, sha(archive), dest, (n) => (n.endsWith('drop') ? null : n))
  assert.equal(readFileSync(join(dest, 'd/keep'), 'utf8'), 'hello')
  assert.equal(readlinkSync(join(dest, 'd/link')), 'keep')
  assert.deepEqual(readdirSync(join(dest, 'd')).sort(), ['keep', 'link'])
})

for (const [what, entry] of [
  ['an entry with ..', { name: 'a/../../evil', data: 'x' }],
  ['an absolute entry', { name: '/etc/evil', data: 'x' }],
  ['a drive letter', { name: 'C:/evil', data: 'x' }],
  ['a backslash', { name: 'a\\..\\evil', data: 'x' }],
  ['a link out of the folder', { name: 'a/l', type: '2', link: '../../x' }],
  ['an absolute link', { name: 'a/l', type: '2', link: '/etc/passwd' }],
  ['a hard link out of the folder', { name: 'a/l', type: '1', link: '../x' }],
] as const) {
  test(`${what} is refused and nothing is unpacked`, () => {
    const archive = tarGz([{ name: 'first', data: 'ok' }, entry])
    const dest = join(temp(), 'out')
    assert.throws(() => unpack(archive, sha(archive), dest, all), /outside/)
    assert.equal(existsSync(dest), false)
  })
}

test('an entry cannot be written through a link made by an earlier entry', () => {
  const archive = tarGz([
    { name: 'a/', type: '5' },
    { name: 'a/l', type: '2', link: '.' },
    { name: 'a/l/x', data: 'x' },
  ])
  assert.throws(() => unpack(archive, sha(archive), join(temp(), 'out'), all), /outside|link/)
})

test('download: a mismatch is refused and not cached; a cached good file is not fetched again', async () => {
  const cache = temp()
  const body = Buffer.from('archive')
  let calls = 0
  const fetcher = async () => {
    calls++
    return new Response(body)
  }
  await assert.rejects(download('https://example.invalid/a.tar.gz', '0'.repeat(64), cache, fetcher), /SHA-256/)
  assert.deepEqual(readdirSync(cache), [])
  assert.deepEqual(await download('https://example.invalid/a.tar.gz', sha(body), cache, fetcher), body)
  assert.deepEqual(await download('https://example.invalid/a.tar.gz', sha(body), cache, fetcher), body)
  assert.equal(calls, 2)
})

test('file names follow core.json when its version changes', () => {
  const next = {
    core: 'v9.8.7',
    titleBar: true, accountEngine: false,
    release: 'https://github.com/PetalBook-Official/PetalBook-Core/releases/tag/v9.8.7',
    sha256: { 'petalbook-engine-v9.8.7-darwin-arm64.tar.gz': 'a'.repeat(64) },
  }
  const asset = engineAsset(next, parseTarget('mac', 'arm64'))
  assert.equal(asset.name, 'petalbook-engine-v9.8.7-darwin-arm64.tar.gz')
  assert.equal(
    asset.url,
    'https://github.com/PetalBook-Official/PetalBook-Core/releases/download/v9.8.7/petalbook-engine-v9.8.7-darwin-arm64.tar.gz',
  )
  assert.throws(() => engineAsset(next, parseTarget('linux', 'x64')), /no SHA-256/)
})

test('the current pins name an engine for every target and git for macOS and Windows', () => {
  const { core, git } = readPins()
  for (const os of ['mac', 'win', 'linux'])
    for (const arch of ['x64', 'arm64']) {
      const t = parseTarget(os, arch)
      assert.match(engineAsset(core, t).sha256, /^[0-9a-f]{64}$/)
      assert.equal(gitAsset(git, t) === null, os === 'linux')
    }
})

test('the current pins take the interface with the official defaults, and say what that Core can do', () => {
  const { core } = readPins()
  assert.equal(webAsset(core).name, `petalbook-web-official-${core.core}.tar.gz`)
  // Core v0.4.0 draws the window's title row, and its engine keeps spaces of a server.
  assert.deepEqual([core.titleBar, core.accountEngine], [true, true])
})

test('what is kept of the engine and of git', () => {
  const mac = parseTarget('mac', 'arm64')
  const win = parseTarget('win', 'x64')
  assert.equal(keepEngine('petalbook-engine-v1-darwin-arm64/petalbook-engine'), 'petalbook-engine')
  assert.equal(keepEngine('petalbook-engine-v1-darwin-arm64/LICENSE'), 'LICENSE')
  assert.equal(keepEngine('petalbook-engine-v1-darwin-arm64/'), null)
  assert.equal(keepGit('./libexec/git-core/git', mac), 'libexec/git-core/git')
  assert.equal(keepGit('./libexec/git-core/git-remote-https', mac), 'libexec/git-core/git-remote-https')
  assert.equal(keepGit('./libexec/git-core/git-fetch', mac), null)
  assert.equal(keepGit('./bin/git', mac), null)
  for (const kept of ['ucrt64/bin/git.exe', 'ucrt64/bin/libcurl-4.dll', 'usr/bin/ssh.exe', 'ucrt64/etc/ssl/certs/ca-bundle.crt', 'ucrt64/share/licenses/curl/COPYING'])
    assert.equal(keepGit(`./${kept}`, win), kept)
  for (const dropped of [
    'ucrt64/bin/git-credential-manager.exe',
    'ucrt64/bin/gcmcore.dll',
    'ucrt64/bin/Avalonia.Base.dll',
    'ucrt64/bin/System.Memory.dll',
    'ucrt64/bin/msalruntime.dll',
    'ucrt64/libexec/git-core/git-lfs.exe',
    'ucrt64/bin/scalar.exe',
    'cmd/scalar.exe',
    'ucrt64/doc/git-credential-manager/README.md',
  ])
    assert.equal(keepGit(`./${dropped}`, win), null, dropped)
})
