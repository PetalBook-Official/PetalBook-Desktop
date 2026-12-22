// A tar writer for tests: enough of ustar to build the archives they need.
import { gzipSync } from 'node:zlib'

export interface TestEntry {
  name: string
  data?: string
  type?: '0' | '1' | '2' | '5'
  link?: string
  mode?: number
}

export function tarGz(entries: TestEntry[]): Buffer {
  const blocks: Buffer[] = []
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '')
    const h = Buffer.alloc(512)
    h.write(e.name, 0, 100)
    h.write((e.mode ?? 0o644).toString(8).padStart(7, '0'), 100)
    h.write('0000000', 108)
    h.write('0000000', 116)
    h.write(data.length.toString(8).padStart(11, '0'), 124)
    h.write('00000000000', 136)
    h.write('        ', 148)
    h.write(e.type ?? '0', 156)
    h.write(e.link ?? '', 157, 100)
    h.write('ustar\0' + '00', 257)
    let sum = 0
    for (const b of h) sum += b
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}
