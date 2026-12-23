// Which downloads the app opens itself. A list of what may be, not of what may
// not: everything else is only shown in its folder. The name says the kind, and
// the content has to agree, so that a program does not pass under another name.

type Fits = (head: Buffer, tail: Buffer) => boolean

const at = (head: Buffer, offset: number, text: string) => head.toString('latin1', offset, offset + text.length) === text
const starts =
  (...texts: string[]): Fits =>
  (head) =>
    texts.some((text) => at(head, 0, text))
const riff =
  (kind: string): Fits =>
  (head) =>
    at(head, 0, 'RIFF') && at(head, 8, kind)
const boxes =
  (...kinds: string[]): Fits =>
  (head) =>
    kinds.some((kind) => at(head, 4, kind))
const plain: Fits = (head) => !head.includes(0)

// An ID3 tag, or the header of an MPEG audio frame with no reserved value in it.
const mp3: Fits = (head) => {
  if (at(head, 0, 'ID3')) return true
  const [a = 0, b = 0, c = 0] = head
  return a === 0xff && (b & 0xe0) === 0xe0 && (b & 0x18) !== 0x08 && (b & 0x06) !== 0 && c >> 4 !== 0x0f && (c & 0x0c) !== 0x0c
}

// A zip with a directory that can be read whole and names none of these.
const zip =
  (refused: RegExp): Fits =>
  (head, tail) => {
    if (!at(head, 0, 'PK\x03\x04')) return false
    const names = zipNames(tail)
    return names !== null && !names.some((name) => refused.test(name.replaceAll('\\', '/')))
  }
// Macros: the part Office keeps them in, and the folders of OpenDocument's.
const office = zip(/(^|\/)vbaProject\.bin$/i)
const openDocument = zip(/(^|\/)vbaProject\.bin$|^(Basic|Scripts)\//i)

const jpeg = starts('\xff\xd8\xff')
const tiff = starts('II*\0', 'MM\0*')

const kinds: Record<string, Fits> = {
  pdf: (head) => head.subarray(0, 1024 + 5).includes('%PDF-'),
  txt: plain,
  md: plain,
  png: starts('\x89PNG\r\n\x1a\n'),
  jpg: jpeg,
  jpeg,
  gif: starts('GIF87a', 'GIF89a'),
  webp: riff('WEBP'),
  heic: boxes('ftyp'),
  bmp: starts('BM'),
  tif: tiff,
  tiff,
  mp3,
  m4a: boxes('ftyp'),
  wav: riff('WAVE'),
  flac: starts('fLaC'),
  ogg: starts('OggS'),
  mp4: boxes('ftyp'),
  mov: boxes('ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'),
  webm: starts('\x1a\x45\xdf\xa3'),
  docx: office,
  xlsx: office,
  pptx: office,
  odt: openDocument,
  ods: openDocument,
  odp: openDocument,
  epub: office,
}

// Programs of Windows, Linux and macOS, and scripts.
const programs = ['MZ', '\x7fELF', '#!', '\xfe\xed\xfa\xce', '\xfe\xed\xfa\xcf', '\xce\xfa\xed\xfe', '\xcf\xfa\xed\xfe', '\xca\xfe\xba\xbe', '\xbe\xba\xfe\xca', '\xca\xfe\xba\xbf', '\xbf\xba\xfe\xca']

// In lower case, without the dot; '' for a name that has none.
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

// name is the final one; head is the start of the file, and tail, which only the
// zip kinds need, runs from the start of its directory to its end.
export function mayOpen(name: string, head: Uint8Array, tail: Uint8Array): boolean {
  const ext = extensionOf(name)
  const fits = Object.hasOwn(kinds, ext) ? kinds[ext] : undefined
  const start = Buffer.from(head)
  return fits !== undefined && !programs.some((magic) => at(start, 0, magic)) && fits(start, Buffer.from(tail))
}

export interface ZipEnd {
  // Where the end record is in the bytes given.
  at: number
  count: number
  // Of the directory; offset is from the start of the file.
  size: number
  offset: number
}

// The record that ends a zip: the last one whose comment reaches the very end.
// null also for the ZIP64 form, which no document here needs to be.
export function zipEnd(bytes: Uint8Array): ZipEnd | null {
  const data = Buffer.from(bytes)
  for (let i = data.length - 22; i >= 0 && i >= data.length - 22 - 0xffff; i--) {
    if (data.readUInt32LE(i) !== 0x06054b50 || i + 22 + data.readUInt16LE(i + 20) !== data.length) continue
    const end = { at: i, count: data.readUInt16LE(i + 10), size: data.readUInt32LE(i + 12), offset: data.readUInt32LE(i + 16) }
    return end.count === 0xffff || end.size === 0xffffffff || end.offset === 0xffffffff ? null : end
  }
  return null
}

// The names in the directory; null unless every entry it counts is there.
function zipNames(tail: Buffer): string[] | null {
  const end = zipEnd(tail)
  if (!end || end.size > end.at) return null
  const names: string[] = []
  let i = end.at - end.size
  while (i + 46 <= end.at && tail.readUInt32LE(i) === 0x02014b50) {
    const name = i + 46 + tail.readUInt16LE(i + 28)
    names.push(tail.toString('utf8', i + 46, name))
    i = name + tail.readUInt16LE(i + 30) + tail.readUInt16LE(i + 32)
  }
  return i === end.at && names.length === end.count ? names : null
}
