import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { clean, markAgain, mayOpenFile, moveInto, quarantine, readEnds, roomLeft, stagedPath, stampOf, unchanged } from '../src/main/downloadFiles.ts'
import { zipOf } from './zip.ts'

const base = mkdtempSync(join(tmpdir(), 'pb-downloads-'))
after(() => rmSync(base, { recursive: true, force: true }))
const folder = () => mkdtempSync(join(base, 'f-'))
const fail = (code: string) => async () => {
  throw Object.assign(new Error(code), { code })
}
const posix = process.platform !== 'win32'

// A staged file and a folder to put it in.
function pair(text = 'new') {
  const staged = stagedPath(folder())
  writeFileSync(staged, text)
  const to = folder()
  return { staged, to, target: join(to, 'a.pdf') }
}

test('staged names are the app’s own and not twice', () => {
  const [a, b] = [stagedPath(base), stagedPath(base)]
  assert.match(basename(a), /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}\.part$/)
  assert.notEqual(a, b)
})

test('cleaning makes the folder, the person’s alone', async () => {
  const dir = join(folder(), 'root', 'downloads')
  assert.equal(await clean(dir), true)
  if (posix) assert.equal(lstatSync(dir).mode & 0o777, 0o700)
  if (posix) chmodSync(dir, 0o755)
  assert.equal(await clean(dir), true)
  if (posix) assert.equal(lstatSync(dir).mode & 0o777, 0o700)
})

test('cleaning deletes staged files and nothing else', async () => {
  const dir = folder()
  const outside = join(folder(), 'kept')
  writeFileSync(outside, 'kept')
  const old = stagedPath(dir)
  writeFileSync(old, 'old')
  const others = ['a.part', 'notes.txt', `${basename(old)}.bak`, `x${basename(old)}`]
  for (const name of others) writeFileSync(join(dir, name), 'x')
  const sub = stagedPath(dir)
  mkdirSync(sub)
  writeFileSync(join(sub, basename(old)), 'deep')
  const link = stagedPath(dir)
  if (posix) symlinkSync(outside, link)
  assert.equal(await clean(dir), true)
  assert.deepEqual(readdirSync(dir).sort(), [...others, basename(sub), ...(posix ? [basename(link)] : [])].sort())
  assert.equal(readFileSync(outside, 'utf8'), 'kept')
  assert.equal(existsSync(join(sub, basename(old))), true)
})

test('a folder that is a link or a file is left alone', { skip: !posix }, async () => {
  const real = folder()
  const staged = stagedPath(real)
  writeFileSync(staged, 'x')
  const link = join(folder(), 'downloads')
  symlinkSync(real, link)
  assert.equal(await clean(link), false)
  assert.equal(existsSync(staged), true)
  assert.equal(await clean(staged), false)
  assert.equal(readFileSync(staged, 'utf8'), 'x')
})

test('on the same disk the file is moved', async () => {
  const { staged, target } = pair()
  assert.equal(await moveInto(staged, target, null), target)
  assert.equal(readFileSync(target, 'utf8'), 'new')
  assert.equal(existsSync(staged), false)
})

test('a file is replaced only when the person agreed', async () => {
  const agreed = pair()
  writeFileSync(agreed.target, 'old')
  assert.equal(await moveInto(agreed.staged, agreed.target, (await stampOf(agreed.target))!), agreed.target)
  assert.equal(readFileSync(agreed.target, 'utf8'), 'new')
  assert.deepEqual(readdirSync(agreed.to), ['a.pdf'])
})

// Every way of putting a file at its place.
const ways = {
  'same disk': {},
  'no links': { link: fail('ENOTSUP') },
  'another disk': { link: 'across' },
  'another disk without links': { link: 'across-none' },
} as const

for (const [way, how] of Object.entries(ways)) {
  test(`what appeared meanwhile is never overwritten: ${way}`, async () => {
    const { link: realLink, rename: realRename } = await import('node:fs/promises')
    // Links and renames out of the staging folder fail as across disks.
    const across = (from: string, otherwise: (a: string, b: string) => Promise<void>) => async (a: string, b: string) =>
      a === from ? fail('EXDEV')() : otherwise(a, b)
    const { staged, to, target } = pair()
    const ops =
      how && 'link' in how && typeof how.link === 'string'
        ? { rename: across(staged, realRename), link: across(staged, how.link === 'across' ? realLink : fail('EPERM')) }
        : (how as { link?: () => Promise<never> })
    writeFileSync(target, 'old')
    writeFileSync(join(to, 'a (2).pdf'), 'older')
    assert.equal(await moveInto(staged, target, null, ops), join(to, 'a (3).pdf'))
    assert.equal(readFileSync(target, 'utf8'), 'old')
    assert.equal(readFileSync(join(to, 'a (3).pdf'), 'utf8'), 'new')
    assert.deepEqual(readdirSync(to).sort(), ['a (2).pdf', 'a (3).pdf', 'a.pdf'])
    assert.equal(existsSync(staged), false)
  })
}

test('a name without an extension is numbered at its end', async () => {
  const { staged, to } = pair()
  writeFileSync(join(to, '.env'), 'old')
  assert.equal(await moveInto(staged, join(to, '.env'), null), join(to, '.env (2)'))
})

test('to another disk: copied beside the place, then renamed', async () => {
  const { rename } = await import('node:fs/promises')
  const { staged, to, target } = pair('x'.repeat(300_000))
  writeFileSync(target, 'old')
  const seen: string[] = []
  const ops = {
    rename: async (a: string, b: string) => {
      seen.push(basename(a))
      if (a === staged) await fail('EXDEV')()
      await rename(a, b)
    },
  }
  assert.equal(await moveInto(staged, target, (await stampOf(target))!, ops), target)
  assert.match(seen[1]!, /^\.[0-9a-f-]{36}\.petalbook-part$/)
  assert.equal(readFileSync(target, 'utf8'), 'x'.repeat(300_000))
  assert.deepEqual(readdirSync(to), ['a.pdf'])
  assert.equal(existsSync(staged), false)
})

test('a copy that fails or is stopped leaves nothing behind, and the staged file stays', async () => {
  const failing = pair()
  writeFileSync(failing.target, 'old')
  await assert.rejects(moveInto(failing.staged, failing.target, (await stampOf(failing.target))!, { rename: fail('EXDEV') }), { code: 'EXDEV' })
  assert.deepEqual(readdirSync(failing.to), ['a.pdf'])
  assert.equal(readFileSync(failing.target, 'utf8'), 'old')
  assert.equal(readFileSync(failing.staged, 'utf8'), 'new')

  const stopped = pair()
  const stop = new AbortController()
  const across = async () => {
    stop.abort()
    await fail('EXDEV')()
  }
  await assert.rejects(moveInto(stopped.staged, stopped.target, null, { link: across, signal: stop.signal }), { name: 'AbortError' })
  assert.deepEqual(readdirSync(stopped.to), [])
  assert.equal(existsSync(stopped.staged), true)
  await assert.rejects(moveInto(stopped.staged, stopped.target, null, { signal: stop.signal }), { name: 'AbortError' })
})

test('a place that cannot be written to is an error', async () => {
  const { staged, to } = pair()
  await assert.rejects(moveInto(staged, join(to, 'none', 'a.pdf'), null), { code: 'ENOENT' })
  mkdirSync(join(to, 'dir'))
  const dir = lstatSync(join(to, 'dir'))
  await assert.rejects(moveInto(staged, join(to, 'dir'), { size: dir.size, mtimeMs: dir.mtimeMs, ino: dir.ino }))
  assert.equal(existsSync(staged), true)
})

test('room left is a number of bytes, or unknown', async () => {
  assert.ok((await roomLeft(base))! > 0)
  assert.equal(await roomLeft(join(base, 'none')), null)
})

test('unchanged: with the size, the time and the file it was looked at as', async () => {
  const file = join(folder(), 'a.txt')
  writeFileSync(file, 'abc')
  const stamp = (await stampOf(file))!
  assert.equal(await unchanged(file, stamp), true)
  utimesSync(file, new Date(), new Date(stamp.mtimeMs + 5_000))
  assert.equal(await unchanged(file, stamp), false)
  writeFileSync(file, 'abcd')
  utimesSync(file, new Date(), new Date(stamp.mtimeMs))
  assert.equal(await unchanged(file, stamp), false)
  assert.equal(await unchanged(file, { ...(await stampOf(file))!, ino: stamp.ino + 1 }), false)
  if (posix) {
    const link = join(folder(), 'a.txt')
    symlinkSync(file, link)
    assert.equal(await stampOf(link), null)
    assert.equal(await unchanged(link, (await stampOf(file))!), false)
  }
  rmSync(file)
  assert.equal(await unchanged(file, stamp), false)
  assert.equal(await stampOf(base), null)
})

test('the ends that are read decide what opens', async () => {
  const dir = folder()
  const write = (name: string, content: Buffer | string) => {
    writeFileSync(join(dir, name), content)
    return join(dir, name)
  }
  const ends = await readEnds(write('long.txt', 'a'.repeat(100_000)))
  assert.deepEqual([ends.head.length, ends.tail.length], [4096, 0])
  // A directory far longer than any fixed tail, with the macros at its start.
  const many = Array.from({ length: 4_000 }, (_, i) => `word/media/a-picture-with-a-long-name-${i}.png`)
  assert.equal(await mayOpenFile(write('big.docx', zipOf(many))), true)
  assert.equal(await mayOpenFile(write('macro.docx', zipOf(['word/vbaProject.bin', ...many]))), false)
  // The end record does not point at what stands before it.
  const moved = Buffer.concat([Buffer.from('PK\x03\x04'), zipOf(['a.xml'])])
  assert.equal(await mayOpenFile(write('moved.docx', moved)), false)
  assert.equal(await mayOpenFile(write('a.pdf', '%PDF-1.7')), true)
  assert.equal(await mayOpenFile(write('b.pdf', '#!/bin/sh')), false)
  assert.equal(await mayOpenFile(join(dir, 'none.pdf')), false)
  if (posix) {
    symlinkSync(join(dir, 'a.pdf'), join(dir, 'link.pdf'))
    assert.equal(await mayOpenFile(join(dir, 'link.pdf')), false)
  }
})

// Links fail as on a disk that has none; from a staged file, as to another disk.
const noLinks = fail('ENOTSUP')
const acrossNone = (staged: string) => async (a: string) => fail(a === staged ? 'EXDEV' : 'ENOTSUP')()

test('only the file the person agreed to replace is replaced', async () => {
  for (const how of ['rewritten', 'another of the same size and time'] as const) {
    const { staged, to, target } = pair()
    writeFileSync(target, 'old')
    const agreed = (await stampOf(target))!
    if (how === 'rewritten') writeFileSync(target, 'somebody else’s')
    else {
      writeFileSync(join(to, 'b'), 'eh?')
      utimesSync(join(to, 'b'), new Date(), new Date(agreed.mtimeMs))
      renameSync(join(to, 'b'), target)
    }
    const now = readFileSync(target, 'utf8')
    assert.equal(await moveInto(staged, target, agreed), join(to, 'a (2).pdf'), how)
    assert.equal(readFileSync(target, 'utf8'), now)
  }
  // Gone by now: the name is free.
  const { staged, target } = pair()
  writeFileSync(target, 'old')
  const agreed = (await stampOf(target))!
  rmSync(target)
  assert.equal(await moveInto(staged, target, agreed), target)
})

test('without links the file is renamed over its reserved name, never copied a second time', async () => {
  const same = pair()
  const ino = lstatSync(same.staged).ino
  assert.equal(await moveInto(same.staged, same.target, null, { link: noLinks }), same.target)
  assert.equal(lstatSync(same.target).ino, ino)

  const { rename } = await import('node:fs/promises')
  const across = pair()
  const renamed: [string, string][] = []
  const record = async (a: string, b: string) => void (renamed.push([basename(a), b]), await rename(a, b))
  await moveInto(across.staged, across.target, null, { link: acrossNone(across.staged), rename: record })
  assert.match(renamed.at(-1)![0], /\.petalbook-part$/)
  assert.equal(renamed.at(-1)![1], across.target)
  assert.deepEqual(readdirSync(across.to), ['a.pdf'])
})

test('without links: a rename that fails leaves no empty file, and a stop before it places nothing', async () => {
  const failing = pair()
  await assert.rejects(moveInto(failing.staged, failing.target, null, { link: noLinks, rename: fail('EACCES') }), { code: 'EACCES' })
  assert.deepEqual(readdirSync(failing.to), [])
  assert.equal(readFileSync(failing.staged, 'utf8'), 'new')

  const stopped = pair()
  const stop = new AbortController()
  const link = async (a: string) => {
    if (a === stopped.staged) return fail('EXDEV')()
    stop.abort()
    return fail('ENOTSUP')()
  }
  await assert.rejects(moveInto(stopped.staged, stopped.target, null, { link, signal: stop.signal }), { name: 'AbortError' })
  assert.deepEqual(readdirSync(stopped.to), [])
  assert.equal(existsSync(stopped.staged), true)
})

test('a stop that comes too late: the path of the file that is there is returned', async () => {
  const { rename } = await import('node:fs/promises')
  const { staged, target } = pair()
  writeFileSync(target, 'old')
  const stop = new AbortController()
  const late = async (a: string, b: string) => void (await rename(a, b), stop.abort())
  assert.equal(await moveInto(staged, target, (await stampOf(target))!, { rename: late, signal: stop.signal }), target)
  assert.equal(readFileSync(target, 'utf8'), 'new')
})

test('a copy on another disk is on record while it is there', async () => {
  const { rename } = await import('node:fs/promises')
  const { staged, target } = pair()
  const own = dirname(staged)
  const told: (string | null)[] = []
  let recorded = ''
  const look = async (a: string, b: string) => {
    const [name] = readdirSync(own).filter((n) => n.endsWith('.outside'))
    recorded = readFileSync(join(own, name!), 'utf8')
    assert.equal(recorded, a)
    await rename(a, b)
  }
  await moveInto(staged, target, null, { link: acrossNone(staged), rename: look, outside: (path) => told.push(path) })
  assert.deepEqual(told, [recorded, null])
  assert.deepEqual(readdirSync(own), [])
})

test('cleaning deletes the copies on record, and only what such a copy can be', async () => {
  const dir = folder()
  const away = folder()
  const id = (n: number) => `${n}1111111-2222-3333-4444-555555555555`
  const record = (n: number, path: string) => writeFileSync(join(dir, `${id(n)}.outside`), path)
  const part = (n: number) => join(away, `.${id(n)}.petalbook-part`)
  writeFileSync(part(1), 'half')
  record(1, part(1))
  writeFileSync(join(away, 'mine.txt'), 'mine')
  record(2, join(away, 'mine.txt'))
  if (posix) symlinkSync(join(away, 'mine.txt'), part(3))
  record(3, part(3))
  // Its disk is not there: kept for a later start.
  record(4, join(away, 'unplugged', `.${id(4)}.petalbook-part`))
  assert.equal(await clean(dir), true)
  assert.deepEqual(readdirSync(away).sort(), [...(posix ? [basename(part(3))] : []), 'mine.txt'])
  assert.deepEqual(readdirSync(dir), [`${id(4)}.outside`])
})

test('the file is marked before it gets its name, on the same disk and on another', async () => {
  const marked: string[] = []
  const mark = async (file: string) => void marked.push(basename(file))
  const same = pair()
  await moveInto(same.staged, same.target, null, { mark })
  assert.deepEqual(marked.splice(0), [basename(same.staged)])
  const across = pair()
  await moveInto(across.staged, across.target, null, { link: acrossNone(across.staged), mark })
  assert.match(marked.at(-1)!, /\.petalbook-part$/)
})

test('macOS: the saved file carries the mark of a download', { skip: process.platform !== 'darwin' }, async () => {
  const value = (file: string) => execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', file], { encoding: 'utf8' }).trim()
  const form = /^0081;[0-9a-f]+;PetalBook;[0-9A-F-]{36}$/
  for (const link of [undefined, noLinks, 'across'] as const) {
    const { staged, target } = pair()
    const how = link === 'across' ? acrossNone(staged) : link
    await moveInto(staged, target, null, { mark: quarantine, ...(how ? { link: how } : {}) })
    assert.match(value(target), form)
  }
  assert.equal(await quarantine(join(folder(), 'none')), false)
})

// Elsewhere a stream is a file of that name, which shows the same: a folder in
// its place is a write that fails, and '::$DATA' says whether there are streams.
test('Windows: a file is marked again; one whose disk keeps no streams needs no mark, any other failure counts', async () => {
  const file = join(folder(), 'notes.txt')
  writeFileSync(file, 'x')
  assert.equal(await markAgain(file, 'win32'), true)
  assert.equal(readFileSync(`${file}:Zone.Identifier`, 'utf8'), '[ZoneTransfer]\r\nZoneId=3\r\n')
  // Streams, and a write that fails.
  const closed = join(folder(), 'closed.txt')
  writeFileSync(closed, 'x')
  if (posix) {
    writeFileSync(`${closed}::$DATA`, 'x')
    mkdirSync(`${closed}:Zone.Identifier`)
  } else chmodSync(closed, 0o444)
  assert.equal(await markAgain(closed, 'win32'), false)
  // No streams.
  if (!posix) return chmodSync(closed, 0o666)
  const plain = join(folder(), 'plain.txt')
  writeFileSync(plain, 'x')
  mkdirSync(`${plain}:Zone.Identifier`)
  assert.equal(await markAgain(plain, 'win32'), true)
  // Not there at all: that tells nothing of the disk.
  assert.equal(await markAgain(join(folder(), 'none', 'gone.txt'), 'win32'), false)
})

// PB_TEST_PLAIN_DISK: a folder on a FAT32 or exFAT disk.
const plainDisk = process.env.PB_TEST_PLAIN_DISK
test('Windows: on a disk without streams a file needs no mark', { skip: posix || !plainDisk }, async () => {
  const file = join(plainDisk!, `${basename(folder())}.txt`)
  writeFileSync(file, 'x')
  try {
    assert.throws(() => writeFileSync(`${file}:Zone.Identifier`, 'x'))
    assert.equal(await markAgain(file), true)
  } finally {
    rmSync(file)
  }
})
