// What the updater keeps between runs (updates/state.json), and what it says of
// a start: whether a new version is on trial, and when to go back.
import { createHash } from 'node:crypto'
import { closeSync, createReadStream, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Channel } from './list.ts'

export interface Kept {
  file: string
  sha512: string
}

// A version from its installation until it has started.
export interface Trial {
  version: string
  from: string
  // Of this version, begun and not come to an end that is no failure.
  starts: number
  // The package of the version before; none when it could not be had.
  previous?: Kept
  // How often going back was tried.
  backs: number
}

export interface UpdateRecord {
  v: 1
  // Of the last list that was believed, for each channel: a candidate and its
  // version look at different ones.
  serials: Partial<Record<Channel, number>>
  checkedAt?: number
  // Versions not offered again.
  left: string[]
  // Installations or trials that did not work, by version.
  failures: Record<string, number>
  trial?: Trial
  returnedFrom?: string
}

// Starts that failed before the version before comes back.
export const maxStarts = 2
// Installations that did not take place, before a version is left out.
const maxInstalls = 3
const maxBacks = 2

export const updatesFolder = (root: string) => join(root, 'updates')
const fileOf = (folder: string) => join(folder, 'state.json')

export function loadRecord(folder: string): UpdateRecord {
  const empty: UpdateRecord = { v: 1, serials: {}, left: [], failures: {} }
  try {
    const value = JSON.parse(readFileSync(fileOf(folder), 'utf8')) as UpdateRecord
    if (value?.v !== 1 || typeof value.serials !== 'object' || value.serials === null || !Object.values(value.serials).every(Number.isSafeInteger) || !Array.isArray(value.left) || typeof value.failures !== 'object') return empty
    const { trial } = value
    if (trial && (typeof trial.version !== 'string' || typeof trial.from !== 'string' || !Number.isInteger(trial.starts) || !Number.isInteger(trial.backs))) delete value.trial
    return value
  } catch {
    return empty
  }
}

export function writeSafely(file: string, text: string): void {
  const fd = openSync(`${file}.tmp`, 'w', 0o600)
  try {
    writeFileSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(`${file}.tmp`, file)
}

export function saveRecord(folder: string, record: UpdateRecord): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeSafely(fileOf(folder), `${JSON.stringify(record, null, 2)}\n`)
}

// In pieces, so that the windows go on meanwhile.
export async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha512')
  for await (const part of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(part as Buffer)
  return hash.digest('hex')
}

export async function isWhole(kept: Kept): Promise<boolean> {
  try {
    return (await hashFile(kept.file)) === kept.sha512
  } catch {
    return false
  }
}

export function countFailure(record: UpdateRecord, version: string, max = maxInstalls): void {
  const n = (record.failures[version] = (record.failures[version] ?? 0) + 1)
  if (n >= max) leaveOut(record, version)
}

export function leaveOut(record: UpdateRecord, version: string): void {
  if (!record.left.includes(version)) record.left = [...record.left, version].slice(-50)
  delete record.failures[version]
}

// Changes the record for a start of the running version. 'back': this version
// does not start, and the one before is to be brought back.
export function begin(record: UpdateRecord, running: string): 'go' | 'back' {
  const { trial } = record
  if (!trial) return 'go'
  if (running === trial.version) {
    if (trial.starts < maxStarts) {
      trial.starts++
      return 'go'
    }
    return mayGoBack(record) ? 'back' : 'go'
  }
  delete record.trial
  if (running !== trial.from) return 'go'
  if (trial.backs > 0) {
    leaveOut(record, trial.version)
    record.returnedFrom = trial.version
  } else countFailure(record, trial.version)
  return 'go'
}

// Whether to go back now that a start has failed while the app still runs.
export const failedTwice = (record: UpdateRecord, running: string): boolean =>
  record.trial?.version === running && record.trial.starts >= maxStarts && mayGoBack(record)

export function mayGoBack({ trial }: UpdateRecord): boolean {
  return trial?.previous !== undefined && trial.backs < maxBacks
}
