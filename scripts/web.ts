// The interface of a development build.
import { cpSync, existsSync, rmSync } from 'node:fs'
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
