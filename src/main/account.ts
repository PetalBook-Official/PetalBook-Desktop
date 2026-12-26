// The place on the server: its own storage, the carrier, and signing out.
import { safeStorage, session } from 'electron'
import { carry } from './carrier.ts'
import type { Downloads } from './downloads.ts'
import { configurePlace } from './session.ts'
import { type Ended, Endings, type Keys, type LeavingHost, resume, sessionCookie, signOut } from './signOut.ts'
import type { Place } from './windows.ts'

export interface Account {
  place: Place
  // Resolves when no write is on its way to the server.
  idle(limit: number): Promise<void>
  flush(): Promise<void>
  // Before its first window: ends a sign-out the app was ended in, and begins to
  // tell the server of those it has not heard of.
  start(): Promise<void>
  // keep: what the pages stored stays, but for the sign-in. Rejects when the
  // person is still signed in.
  signOut(keep: boolean): Promise<void>
}

export interface AccountHost {
  server: string
  webRoot: string
  downloads: Downloads
  // The file of the sign-ins that are still to be ended.
  endings: string
  // The rest the shell has of a person who signs out.
  forget(): void
}

// basic_text is a key that everybody knows, so no key store.
const keys: Keys = {
  lock(value) {
    const real = safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
    return real ? safeStorage.encryptString(value).toString('base64') : null
  },
  unlock: (locked) => safeStorage.decryptString(Buffer.from(locked, 'base64')),
}

export function accountPlace({ server, webRoot, downloads, endings: file, forget }: AccountHost): Account {
  const ses = session.fromPartition('persist:account')
  const source = { place: 'account' as const, origin: () => server, running: () => true }
  configurePlace(ses, (url) => url !== undefined && URL.parse(url)?.origin === server, source, downloads)
  // Never what a request holds: it may be a session.
  const log = (what: string, error: unknown) => console.error(`${what}:`, error instanceof Error ? error.message : error)

  // In a session of its own, in memory: neither the cookies of who signs in next
  // are sent nor any of the answer's is kept.
  const tell = async ({ origin, cookie, value }: Ended, limit: number): Promise<number> => {
    // What was being saved gets there first.
    await carrier.idle(2_000)
    const response = await session.fromPartition('ended').fetch(`${origin}/api/logout`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie: `${cookie}=${value}` },
      body: '{}',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(limit),
    })
    return response.status
  }
  const endings = new Endings({ file, keys, tell, log })
  const carrier = carry(ses, { origin: server, webRoot, reached: () => endings.reached() })
  const leaving: LeavingHost = { storage: ses, origin: server, endings, seal: carrier.seal, forget, log }

  const flush = async () => {
    ses.flushStorageData()
    await ses.cookies.flushStore()
  }
  // A sign-in must outlast an app that is killed.
  let soon: NodeJS.Timeout | undefined
  ses.cookies.on('changed', (_event, { name, value }, _cause, removed) => {
    if (!removed && name === sessionCookie(server)) endings.signedIn(value)
    clearTimeout(soon)
    soon = setTimeout(() => void flush().catch(() => {}), 1_000)
  })

  let going: Promise<void> | undefined
  return {
    place: { id: 'account', session: ses, origin: () => server },
    idle: carrier.idle,
    flush,
    async start() {
      await resume(leaving)
      endings.start()
    },
    signOut: (keep) => (going ??= signOut(leaving, keep).finally(() => (going = undefined))),
  }
}
