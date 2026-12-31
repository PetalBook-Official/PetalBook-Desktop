// The macOS app for both chips: every program in it has to hold both, or it ends
// at once on one of the two.
import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readSync } from 'node:fs'
import { join, relative } from 'node:path'

export const chips = ['arm64', 'x86_64']

// The first bytes of a program or a library: for one chip (32 and 64 bit, in both
// orders of the bytes), or for several.
const marks = ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'cafebabf', 'bebafeca', 'bfbafeca']

export function isProgram(file: string): boolean {
  const at = openSync(file, 'r')
  try {
    const first = Buffer.alloc(4)
    return readSync(at, first, 0, 4, 0) === 4 && marks.includes(first.toString('hex'))
  } finally {
    closeSync(at)
  }
}

export interface Program {
  file: string
  chips: string[]
}

// By what each file is, not by its name or its mode. A framework's files are there
// more than once: Node goes into linked folders.
export function programsIn(bundle: string, chipsOf = lipo): Program[] {
  return readdirSync(bundle, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter(isProgram)
    .map((file) => ({ file: relative(bundle, file), chips: chipsOf(file) }))
    .sort((a, b) => a.file.localeCompare(b.file))
}

export const lacking = (programs: Program[]): string[] =>
  programs.flatMap(({ file, chips: has }) => chips.filter((chip) => !has.includes(chip)).map((chip) => `${file} is not for ${chip}`))

function lipo(file: string): string[] {
  return execFileSync('lipo', ['-archs', file], { encoding: 'utf8' }).trim().split(/\s+/)
}
