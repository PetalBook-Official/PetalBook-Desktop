// The interface of the server's pages.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// Puts it into `to`: the folder `from`, as it is now, or without one what
// `pinned` fetches. Returns what it was.
export async function placeWeb(to: string, from: string | undefined, pinned: () => Promise<string>): Promise<string> {
  if (!from) return pinned()
  if (!existsSync(join(from, 'index.html'))) throw new Error(`${from} has no index.html: build the interface first`)
  rmSync(to, { recursive: true, force: true })
  cpSync(from, to, { recursive: true, dereference: true })
  return from
}

// What Core compiles into an interface built with VITE_PETALBOOK_OFFICIAL=1 alone
// (its web/src/lib/officialDefaults.ts).
export const officialMark = 'https://petalbook.app/docs/content-rules/'

export const isOfficial = (dir: string): boolean =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).some((e) => e.isFile() && e.name.endsWith('.js') && readFileSync(join(e.parentPath, e.name)).includes(officialMark))
