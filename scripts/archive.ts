// Downloading and unpacking the pinned archives. Nothing is written before the
// SHA-256 has been checked and every entry has been seen to stay in its folder.
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, posix } from 'node:path'
import { gunzipSync } from 'node:zlib'

export type Fetcher = (url: string) => Promise<Response>

export function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function verify(data: Buffer, expected: string, what: string): void {
  const got = sha256(data)
  if (got !== expected) throw new Error(`${what}: SHA-256 is ${got}, expected ${expected}; refused`)
}

export async function download(url: string, expected: string, cacheDir: string, fetcher: Fetcher = fetch): Promise<Buffer> {
  const name = basename(new URL(url).pathname)
  const cached = join(cacheDir, name)
  if (existsSync(cached)) {
    const data = readFileSync(cached)
    if (sha256(data) === expected) return data
  }
  const res = await fetcher(url)
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  const data = Buffer.from(await res.arrayBuffer())
  verify(data, expected, name)
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(`${cached}.part`, data)
  renameSync(`${cached}.part`, cached)
  return data
}

interface Entry {
  name: string
  type: 'file' | 'dir' | 'symlink' | 'link'
  mode: number
  link: string
  data: Buffer
}

function text(block: Buffer, from: number, length: number): string {
  const field = block.subarray(from, from + length)
  const end = field.indexOf(0)
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8')
}

function paxRecords(data: Buffer): Map<string, string> {
  const out = new Map<string, string>()
  let at = 0
  while (at < data.length) {
    const space = data.indexOf(32, at)
    const length = Number(data.subarray(at, space).toString())
    if (space < 0 || !Number.isInteger(length) || length <= 0) throw new Error('broken pax header')
    const record = data.subarray(space + 1, at + length - 1).toString('utf8')
    const eq = record.indexOf('=')
    out.set(record.slice(0, eq), record.slice(eq + 1))
    at += length
  }
  return out
}

function entries(tar: Buffer): Entry[] {
  const out: Entry[] = []
  let longName: string | undefined
  let longLink: string | undefined
  for (let at = 0; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512)
    if (h[0] === 0) break
    const size = parseInt(text(h, 124, 12).trim() || '0', 8)
    const flag = String.fromCharCode(h[156] ?? 0)
    const data = tar.subarray(at + 512, at + 512 + size)
    if (data.length !== size) throw new Error('truncated archive')
    at += 512 + Math.ceil(size / 512) * 512
    if (flag === 'L') longName = data.toString('utf8').replace(/\0+$/, '')
    else if (flag === 'K') longLink = data.toString('utf8').replace(/\0+$/, '')
    else if (flag === 'x') {
      const pax = paxRecords(data)
      longName = pax.get('path') ?? longName
      longLink = pax.get('linkpath') ?? longLink
    } else if (flag !== 'g') {
      const prefix = text(h, 257, 5) === 'ustar' ? text(h, 345, 155) : ''
      const name = longName ?? (prefix ? `${prefix}/${text(h, 0, 100)}` : text(h, 0, 100))
      const type = flag === '5' ? 'dir' : flag === '2' ? 'symlink' : flag === '1' ? 'link' : flag === '0' || flag === '\0' ? 'file' : null
      if (!type) throw new Error(`${name}: unsupported entry type ${flag}`)
      out.push({ name, type, mode: parseInt(text(h, 100, 8).trim() || '644', 8), link: longLink ?? text(h, 157, 100), data })
      longName = longLink = undefined
    }
  }
  return out
}

// inside returns the normalised relative path, and throws for one that leaves
// the folder on any of the three systems.
function inside(path: string): string {
  const clean = posix.normalize(path).replace(/\/$/, '')
  if (path.startsWith('/') || /^[a-z]:/i.test(path) || path.includes('\\') || clean === '..' || clean.startsWith('../'))
    throw new Error(`${path}: points outside the folder; refused`)
  return clean
}

// throughLink reports whether a parent of the path, inside root, is a link.
function throughLink(root: string, path: string): boolean {
  let at = root
  for (const part of path.split('/').slice(0, -1)) {
    at = join(at, part)
    if (!existsSync(at)) return false
    if (lstatSync(at).isSymbolicLink()) return true
  }
  return false
}

// unpack writes the entries of a .tar.gz that pick keeps, under the names it
// gives them.
export function unpack(archive: Buffer, expected: string, dest: string, pick: (name: string) => string | null): void {
  verify(archive, expected, basename(dest))
  const all = entries(gunzipSync(archive))
  // Every entry is checked, kept or not, before the first write.
  for (const e of all) {
    const name = inside(e.name)
    if (e.type === 'symlink') {
      if (e.link.startsWith('/')) throw new Error(`${e.name}: a link pointing outside the folder; refused`)
      inside(posix.join(posix.dirname(name), e.link))
    }
    if (e.type === 'link') inside(e.link)
  }
  mkdirSync(dest, { recursive: true })
  for (const e of all) {
    const kept = pick(e.name)
    if (kept === null || e.type === 'dir') continue
    const name = inside(kept)
    if (throughLink(dest, name)) throw new Error(`${e.name}: would be written through a link; refused`)
    const path = join(dest, name)
    mkdirSync(dirname(path), { recursive: true })
    if (e.type === 'symlink') symlinkSync(e.link, path)
    else if (e.type === 'link') {
      const target = pick(e.link)
      if (target === null) throw new Error(`${e.name}: links to ${e.link}, which is not kept`)
      linkSync(join(dest, inside(target)), path)
    } else {
      writeFileSync(path, e.data, { flag: 'wx' })
      chmodSync(path, e.mode & 0o111 ? 0o755 : 0o644)
    }
  }
}
