// The files of downloads. One is first written into a folder of the app's own,
// under a name that cannot be taken for a finished file, and moved to the
// chosen place when it is whole.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, lstatSync } from 'node:fs'
import { chmod, link, lstat, mkdir, open, readdir, readFile, rename, statfs, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { mayOpen, zipEnd } from './downloadRules.ts'

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const staged = new RegExp(`^${uuid}\\.part$`)
// A record of a copy under way on another disk, and the name such a copy has.
const record = new RegExp(`^${uuid}\\.outside$`)
const outsidePart = new RegExp(`^\\.${uuid}\\.petalbook-part$`)

// Where to write the next one. Synchronous: will-download cannot wait.
export function stagedPath(folder: string): string {
  return join(folder, `${randomUUID()}.part`)
}

// At start: makes the folder and deletes what an earlier run left in it, or
// recorded there as left elsewhere. false
// when it cannot be used: a link or a file in its place is not touched, since
// deleting through it would delete elsewhere.
export async function clean(folder: string): Promise<boolean> {
  try {
    await mkdir(dirname(folder), { recursive: true })
    await mkdir(folder, { mode: 0o700 }).catch(ignore('EEXIST'))
    if (!(await lstat(folder)).isDirectory()) return false
    await chmod(folder, 0o700)
    for (const name of await readdir(folder)) {
      if (!staged.test(name) && !record.test(name)) continue
      const file = join(folder, name)
      // One that cannot be deleted does not make the folder unusable.
      if (!(await lstat(file)).isFile()) continue
      if (staged.test(name)) await unlink(file).catch(() => {})
      else await dropOutside(file, await readFile(file, 'utf8').catch(() => ''))
    }
    return true
  } catch {
    return false
  }
}

function ignore(...codes: string[]) {
  return (error: NodeJS.ErrnoException) => {
    if (!codes.includes(error.code ?? '')) throw error
  }
}
const code = (error: unknown) => (error as NodeJS.ErrnoException).code

// Deletes a copy left beside a chosen place, then its record. Both stay while
// the disk is away or does not let go, for a later start.
async function dropOutside(recorded: string, outside: string): Promise<void> {
  try {
    if (isAbsolute(outside) && outsidePart.test(basename(outside))) {
      await lstat(dirname(outside))
      const found = await lstat(outside).catch(ignore('ENOENT'))
      if (found?.isFile()) await unlink(outside)
    }
    await unlink(recorded)
  } catch {
    // Tried again.
  }
}

export interface MoveOptions {
  // Stops before the file has its name.
  signal?: AbortSignal
  // Marks the very file that is about to get the name.
  mark?: (file: string) => Promise<unknown>
  // Told the path of the copy beside the place while there may be one.
  outside?: (path: string | null) => void
  // For the tests.
  rename?: (from: string, to: string) => Promise<void>
  link?: (from: string, to: string) => Promise<void>
}

// Moves a finished file to the chosen place and returns where it is now.
// agreed: the file that was there when the person agreed to replace it, or null.
// Nothing else is overwritten: what has appeared or changed since keeps its
// name, and this one gets a number. Once the file has a name this does not
// throw, so a stop that comes too late still returns where the file is.
export async function moveInto(from: string, destination: string, agreed: Stamp | null, options: MoveOptions = {}): Promise<string> {
  const { signal, mark, outside } = options
  const move = options.rename ?? rename
  const hardLink = options.link ?? link
  signal?.throwIfAborted()
  // Gives a whole file on the same disk its name.
  const place = async (source: string) => {
    await mark?.(source)
    const replace = agreed !== null && (await unchanged(destination, agreed))
    signal?.throwIfAborted()
    if (replace) {
      await move(source, destination)
      return destination
    }
    const placed = await placeNew(source, destination, hardLink, move, signal)
    // Gone already after a rename.
    await unlink(source).catch(() => {})
    return placed
  }
  try {
    return await place(from)
  } catch (error) {
    if (code(error) !== 'EXDEV') throw error
  }
  // Another disk: whole beside the place first, so that the name it ends up
  // with never holds half a file. On record, so that a copy cut off by a crash
  // is deleted at the next start.
  const id = randomUUID()
  const beside = join(dirname(destination), `.${id}.petalbook-part`)
  const recorded = join(dirname(from), `${id}.outside`)
  await writeFile(recorded, beside, { flush: true })
  outside?.(beside)
  try {
    await pipeline(createReadStream(from), createWriteStream(beside, { flags: 'wx', flush: true }), signal ? { signal } : {})
    if (process.platform === 'win32') await carryZone(from, beside)
    signal?.throwIfAborted()
    const placed = await place(beside)
    await unlink(from).catch(() => {})
    return placed
  } finally {
    await dropOutside(recorded, beside)
    outside?.(null)
  }
}

// Windows keeps the mark of a downloaded file in a stream of its own, which a
// copy of the bytes leaves behind.
async function carryZone(from: string, to: string): Promise<void> {
  try {
    await writeFile(`${to}:Zone.Identifier`, await readFile(`${from}:Zone.Identifier`))
  } catch {
    // There is none, or the disk keeps no streams.
  }
}

// macOS: marks the file as one from elsewhere, so that the system looks at it
// before it is run. false when that failed. LSFileQuarantineEnabled must not be
// set to do this: it would also mark everything that the engine and git write
// as child processes, the person's pages and attachments among them.
export function quarantine(file: string): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(true)
  const value = `0081;${Math.floor(Date.now() / 1000).toString(16)};PetalBook;${randomUUID().toUpperCase()}`
  return new Promise((resolve) => execFile('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, file], (error) => resolve(!error)))
}

// Marks a saved file again, after another has taken its name: false when that
// failed. Windows' mark is the one of a file from the internet; a disk that
// keeps no streams (FAT32, exFAT) cannot hold it, and is no failure, as when the
// file was saved.
export async function markAgain(file: string, system: NodeJS.Platform = process.platform): Promise<boolean> {
  if (system !== 'win32') return quarantine(file)
  try {
    await writeFile(`${file}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n')
    return true
  } catch {
    return !(await keepsStreams(file))
  }
}

// Whether the disk of a file keeps streams. Every file has its bytes in one of
// this name; without streams the name itself is not valid, which Node tells as
// a file that is not there. Any other error does not tell, and counts as yes.
async function keepsStreams(file: string): Promise<boolean> {
  try {
    await (await open(`${file}::$DATA`, 'r')).close()
    return true
  } catch (error) {
    return code(error) !== 'ENOENT' || (await stampOf(file)) === null
  }
}

// Gives the file the first free name of destination, 'name (2).ext' and so on,
// without ever taking one that exists. from stays when it could be linked.
async function placeNew(from: string, destination: string, hardLink: NonNullable<MoveOptions['link']>, move: NonNullable<MoveOptions['rename']>, signal?: AbortSignal): Promise<string> {
  const ext = extname(destination)
  const stem = basename(destination, ext)
  for (let n = 1; ; n++) {
    const to = n === 1 ? destination : join(dirname(destination), `${stem} (${n})${ext}`)
    signal?.throwIfAborted()
    try {
      await hardLink(from, to)
      return to
    } catch (error) {
      if (code(error) === 'EEXIST') continue
      // Another disk, or no file at all: nothing else would help.
      if (code(error) === 'EXDEV' || code(error) === 'ENOENT') throw error
    }
    // A file system without links, as on many sticks and network folders: the
    // name is taken with an empty file, which the whole one then replaces.
    try {
      await (await open(to, 'wx')).close()
    } catch (error) {
      if (code(error) === 'EEXIST') continue
      throw error
    }
    try {
      signal?.throwIfAborted()
      await move(from, to)
    } catch (error) {
      await unlink(to).catch(() => {})
      throw error
    }
    return to
  }
}

// Bytes free on the disk of the folder; null when it cannot be told.
export async function roomLeft(folder: string): Promise<number | null> {
  try {
    const { bavail, bsize } = await statfs(folder)
    return bavail * bsize
  } catch {
    return null
  }
}

export interface Stamp {
  size: number
  mtimeMs: number
  ino: number
}

// Of a regular file, not of what a link points to; null for anything else.
export async function stampOf(file: string): Promise<Stamp | null> {
  try {
    const found = await lstat(file)
    return found.isFile() ? { size: found.size, mtimeMs: found.mtimeMs, ino: found.ino } : null
  } catch {
    return null
  }
}

// Of whatever is at the chosen path when the person chooses it, a link too;
// null when there is nothing, or it cannot be looked at.
export function agreedStamp(path: string): Stamp | null {
  try {
    const found = lstatSync(path, { throwIfNoEntry: false })
    return found ? { size: found.size, mtimeMs: found.mtimeMs, ino: found.ino } : null
  } catch {
    return null
  }
}

// Whether what is at the path is still what was looked at then.
export async function unchanged(path: string, agreed: Stamp): Promise<boolean> {
  const now = await lstat(path).catch(() => null)
  return now !== null && now.size === agreed.size && now.mtimeMs === agreed.mtimeMs && now.ino === agreed.ino
}

const headBytes = 4096
// Far more than a document's directory; a longer one is not looked into.
const directoryLimit = 8 * 1024 * 1024

// What mayOpen needs. The tail is a zip's directory to the end of the file, and
// empty unless the end record points exactly at what stands before it.
export async function readEnds(file: string): Promise<{ head: Buffer; tail: Buffer }> {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const read = async (from: number, length: number) => {
      const buffer = Buffer.alloc(length)
      let got = 0
      while (got < length) {
        const { bytesRead } = await handle.read(buffer, got, length - got, from + got)
        if (bytesRead === 0) break
        got += bytesRead
      }
      return buffer.subarray(0, got)
    }
    const head = await read(0, Math.min(size, headBytes))
    let tail: Buffer = Buffer.alloc(0)
    if (head.toString('latin1', 0, 2) === 'PK') {
      // The longest end record there is.
      const last = await read(Math.max(0, size - 22 - 0xffff), Math.min(size, 22 + 0xffff))
      const end = zipEnd(last)
      const endsAt = end ? size - last.length + end.at : 0
      if (end && end.size <= directoryLimit && end.offset + end.size === endsAt) tail = await read(end.offset, size - end.offset)
    }
    return { head, tail }
  } finally {
    await handle.close()
  }
}

// Decided at the moment of asking, by the name the file has now.
export async function mayOpenFile(file: string): Promise<boolean> {
  // Nothing but a regular file is read: not through a link, and not a pipe.
  if (!(await stampOf(file))) return false
  try {
    const { head, tail } = await readEnds(file)
    return mayOpen(basename(file), head, tail)
  } catch {
    return false
  }
}
