// A file that is there whole or as it was before, also when the app or the
// computer is ended meanwhile, and readable by the same person alone.
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

export function writeWhole(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  rmSync(`${file}.tmp`, { force: true })
  const to = openSync(`${file}.tmp`, 'wx', 0o600)
  try {
    writeSync(to, text)
    fsyncSync(to)
  } finally {
    closeSync(to)
  }
  renameSync(`${file}.tmp`, file)
}
