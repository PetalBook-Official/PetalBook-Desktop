import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extensionOf, mayOpen, zipEnd } from '../src/main/downloadRules.ts'
import { zipOf } from './zip.ts'

const none = new Uint8Array(0)
const bytes = (...parts: (string | number[])[]) => Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))))
const zip = (...names: string[]) => {
  const file = zipOf(names)
  return [file, file] as const
}

const heads: Record<string, Buffer[]> = {
  pdf: [bytes('%PDF-1.7\n'), bytes('junk\n'.repeat(100), '%PDF-1.4')],
  png: [bytes([0x89], 'PNG\r\n', [0x1a], '\n')],
  jpg: [bytes([0xff, 0xd8, 0xff, 0xe0])],
  jpeg: [bytes([0xff, 0xd8, 0xff, 0xe1])],
  gif: [bytes('GIF87a'), bytes('GIF89a')],
  webp: [bytes('RIFF', [1, 0, 0, 0], 'WEBPVP8 ')],
  bmp: [bytes('BM', [1, 2, 3, 4])],
  tif: [bytes('II*', [0]), bytes('MM', [0], '*')],
  tiff: [bytes('II*', [0])],
  heic: [bytes([0, 0, 0, 24], 'ftypheic')],
  m4a: [bytes([0, 0, 0, 24], 'ftypM4A ')],
  mp4: [bytes([0, 0, 0, 24], 'ftypisom')],
  mov: ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].map((box) => bytes([0, 0, 0, 8], box)),
  mp3: [bytes('ID3', [4, 0]), bytes([0xff, 0xfb, 0x90, 0x00]), bytes([0xff, 0xf3, 0x84, 0xc4])],
  wav: [bytes('RIFF', [1, 0, 0, 0], 'WAVEfmt ')],
  flac: [bytes('fLaC', [0])],
  ogg: [bytes('OggS', [0])],
  webm: [bytes([0x1a, 0x45, 0xdf, 0xa3])],
  txt: [bytes('hello'), none as Buffer, Buffer.from('中文')],
  md: [bytes('# title')],
}

test('each kind opens when its start fits, and not when it does not', () => {
  for (const [ext, list] of Object.entries(heads)) {
    for (const head of list) assert.equal(mayOpen(`a.${ext}`, head, none), true, `${ext} ${head.toString('hex').slice(0, 24)}`)
    if (ext !== 'txt' && ext !== 'md') assert.equal(mayOpen(`a.${ext}`, bytes('<html></html>'), none), false, ext)
  }
  assert.equal(mayOpen('a.pdf', bytes(' '.repeat(1100), '%PDF-1.7'), none), false)
  assert.equal(mayOpen('a.mp4', bytes([0, 0, 0, 8], 'moov'), none), false)
  assert.equal(mayOpen('a.mp3', bytes([0xff, 0xff, 0xff, 0xff]), none), false)
  assert.equal(mayOpen('a.txt', bytes('a', [0], 'b'), none), false)
  assert.equal(mayOpen('a.md', bytes('a', [0]), none), false)
})

test('programs and scripts never open, whatever they are called', () => {
  const programs = [
    'MZ\x90\x00', '\x7fELF', '#!/bin/sh\n', '\xfe\xed\xfa\xce', '\xfe\xed\xfa\xcf', '\xce\xfa\xed\xfe', '\xcf\xfa\xed\xfe',
    '\xca\xfe\xba\xbe', '\xbe\xba\xfe\xca', '\xca\xfe\xba\xbf', '\xbf\xba\xfe\xca',
  ]
  for (const start of programs) for (const ext of ['txt', 'md', 'pdf', 'mp3']) {
    assert.equal(mayOpen(`a.${ext}`, bytes(start, ' %PDF-1.7'), none), false, `${ext} ${JSON.stringify(start)}`)
  }
})

test('only the extensions on the list, of the last dot, in any case', () => {
  const pdf = bytes('%PDF-1.7')
  assert.equal(mayOpen('A.PDF', pdf, none), true)
  assert.equal(mayOpen('report.exe.pdf', pdf, none), true)
  for (const name of ['report.pdf.exe', 'report.pdf ', 'report.pdf.', 'pdf', 'report', '.pdf', 'a.html', 'a.svg', 'a.csv', 'a.rtf', 'a.zip', 'a.doc', 'a.docm', 'a.xlsm', 'a.command']) {
    assert.equal(mayOpen(name, pdf, none), false, name)
  }
  assert.equal(extensionOf('a.tar.GZ'), 'gz')
  assert.equal(extensionOf('.hidden'), '')
})

test('documents in a zip open unless they carry macros', () => {
  for (const ext of ['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'epub']) {
    assert.equal(mayOpen(`a.${ext}`, ...zip('[Content_Types].xml', 'content.xml', 'Pictures/Basic/a.png')), true, ext)
    assert.equal(mayOpen(`a.${ext.toUpperCase()}`, ...zip('a.xml')), true, ext)
  }
  for (const ext of ['docx', 'xlsx', 'pptx', 'odt', 'epub']) {
    assert.equal(mayOpen(`a.${ext}`, ...zip('a.xml', 'word/vbaProject.bin')), false, ext)
    assert.equal(mayOpen(`a.${ext}`, ...zip('word/VBAPROJECT.BIN')), false, ext)
  }
  for (const ext of ['odt', 'ods', 'odp']) {
    assert.equal(mayOpen(`a.${ext}`, ...zip('content.xml', 'Basic/script-lc.xml')), false, ext)
    assert.equal(mayOpen(`a.${ext}`, ...zip('Scripts/python/a.py')), false, ext)
  }
  assert.equal(mayOpen('a.docx', ...zip('Scripts/a.xml')), true)
})

test('a zip whose directory cannot be read whole does not open', () => {
  const file = zipOf(['a.xml', 'b.xml'])
  const end = zipEnd(file)!
  assert.deepEqual([end.count, end.at - end.size, end.offset], [2, end.offset, end.offset])
  assert.equal(mayOpen('a.docx', file, none), false)
  // Cut inside the directory, and no end record.
  assert.equal(mayOpen('a.docx', file, file.subarray(end.offset + 10)), false)
  assert.equal(mayOpen('a.docx', file, file.subarray(0, end.at)), false)
  // Fewer entries than the end record counts.
  const short = Buffer.from(file)
  short.writeUInt16LE(3, end.at + 10)
  assert.equal(mayOpen('a.docx', file, short), false)
  // A comment after the end record is part of a zip; anything more is not.
  assert.equal(mayOpen('a.docx', file, zipOf(['a.xml'], 'PK\x05\x06 a comment')), true)
  assert.equal(mayOpen('a.docx', file, Buffer.concat([file, Buffer.from('more')])), false)
  assert.equal(zipEnd(Buffer.from('PK')), null)
})
