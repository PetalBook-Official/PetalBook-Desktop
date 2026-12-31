// Puts the signed lists on the releases on GitHub (publish.yml, docs/updates.md):
//   node scripts/attachLists.ts --tag v1.2.0 --lists <folder>
// Each on the release of the tag; that of stable first on the newest release, where
// installed apps look when our server fails. A list is never replaced by one with a lower
// number, as a job of an old run may be started again.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { type Channel, readList, Refused } from '../src/main/updates/list.ts'
import { updateSource } from './updateSource.ts'

export interface AttachOptions {
  tag: string
  folder: string
  keys: string[]
  gh: (...args: string[]) => string
  say?: (line: string) => void
}

// What it says of itself, whoever signed it.
function claimed(text: string): number {
  try {
    return Number((JSON.parse((JSON.parse(text) as { signed: string }).signed) as { serial: unknown }).serial) || 0
  } catch {
    return 0
  }
}

export function attachLists({ tag, folder, keys, gh, say = console.log }: AttachOptions): void {
  const work = mkdtempSync(join(tmpdir(), 'pb-attach-'))
  // On this release, or null. One that is there and cannot be read is an error.
  const onRelease = (release: string, name: string): string | null => {
    const { assets } = JSON.parse(gh('release', 'view', release, '--json', 'assets')) as { assets: { name: string }[] }
    if (!assets.some((asset) => asset.name === name)) return null
    gh('release', 'download', release, '--pattern', name, '--dir', work, '--clobber')
    return readFileSync(join(work, name), 'utf8')
  }
  const attach = (release: string, channel: Channel, name: string) => {
    const file = join(folder, name)
    const text = readFileSync(file, 'utf8')
    const { serial } = readList(text, keys, channel)
    const there = onRelease(release, name)
    if (there === text) return say(`${release}, ${name}: there already`)
    if (there !== null) {
      let has = claimed(there)
      try {
        has = readList(there, keys, channel).serial
      } catch (error) {
        if (!(error instanceof Refused)) throw error
        // Perhaps signed with a key that came after this version.
        if (has > serial) throw new Error(`${release}, ${name}: the one there says number ${has}, above ${serial}, but ${error.message}. If it is wrong, delete it there and start this again`)
      }
      if (has > serial) return say(`${release}, ${name}: stays, as number ${has} is later than ${serial}`)
    }
    gh('release', 'upload', release, file, '--clobber')
    say(`${release}, ${name}: number ${serial}`)
  }
  try {
    for (const channel of ['beta', 'stable'] as const) {
      const name = `updates-${channel}.json`
      if (!existsSync(join(folder, name))) continue
      const newest = channel === 'stable' ? [(JSON.parse(gh('release', 'view', '--json', 'tagName')) as { tagName: string }).tagName] : []
      for (const release of new Set([...newest, tag])) attach(release, channel, name)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { tag: { type: 'string' }, lists: { type: 'string' } } })
    if (!values.tag?.startsWith('v') || !values.lists) throw new Error('--tag or --lists is missing')
    const source = updateSource({}, new URL('../build/updates.json', import.meta.url))
    if (!source) throw new Error('build/updates.json has no address')
    attachLists({ tag: values.tag, folder: values.lists, keys: source.keys, gh: (...args) => execFileSync('gh', args, { encoding: 'utf8' }) })
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
