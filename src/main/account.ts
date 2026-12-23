// The place on the server: its own storage, and the carrier.
import { session } from 'electron'
import { carry } from './carrier.ts'
import type { Downloads } from './downloads.ts'
import { configurePlace } from './session.ts'
import type { Place } from './windows.ts'

export interface Account {
  place: Place
  // Resolves when no write is on its way to the server.
  idle(limit: number): Promise<void>
  flush(): Promise<void>
}

export function accountPlace(server: string, webRoot: string, downloads: Downloads): Account {
  const ses = session.fromPartition('persist:account')
  const source = { place: 'account' as const, origin: () => server, running: () => true }
  configurePlace(ses, (url) => url !== undefined && URL.parse(url)?.origin === server, source, downloads)
  const { idle } = carry(ses, { origin: server, webRoot })
  const flush = async () => {
    ses.flushStorageData()
    await ses.cookies.flushStore()
  }
  // A sign-in must outlast an app that is killed.
  let soon: NodeJS.Timeout | undefined
  ses.cookies.on('changed', () => {
    clearTimeout(soon)
    soon = setTimeout(() => void flush().catch(() => {}), 1_000)
  })
  return { place: { id: 'account', session: ses, origin: () => server }, idle, flush }
}
