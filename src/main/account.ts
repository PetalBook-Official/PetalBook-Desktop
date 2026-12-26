// The place on the server: its own storage, the carrier, the app's sign-in there,
// and signing out.
import { powerMonitor, safeStorage, session } from 'electron'
import { hostname } from 'node:os'
import { AppSignIn, type Begun, type Finished, type Jar, type Renewed } from './appSignIn.ts'
import { carry } from './carrier.ts'
import { Credential } from './credential.ts'
import type { Downloads } from './downloads.ts'
import { configurePlace } from './session.ts'
import { serverAt } from './server.ts'
import { answers, type Ended, Endings, type Keys, type LeavingHost, resume, sessionCookie, Shut, signOut } from './signOut.ts'
import type { Place } from './windows.ts'

export interface Account {
  place: Place
  // Resolves when no write is on its way to the server.
  idle(limit: number): Promise<void>
  flush(): Promise<void>
  // Before its first window: ends a sign-out the app was ended in. The server is
  // then told of those it has not heard of, and asked for a new session when the
  // page's is old; nothing waits for that.
  start(): Promise<void>
  // What the page asks for as it signs somebody in (apps.md §7.2).
  signIn(again: boolean): Promise<Begun>
  finishSignIn(): Promise<Finished>
  renewSession(): Promise<Renewed>
  // keep: what the pages stored stays, but for the sign-in. Rejects when the
  // person is still signed in.
  signOut(keep: boolean): Promise<void>
}

export interface AccountHost {
  server: string
  webRoot: string
  downloads: Downloads
  // The files of the sign-in of this device, and of those that are still to be
  // ended.
  credential: string
  endings: string
  // To the server's windows.
  changed(user: string | null): void
  // The stored sign-in cannot be opened now: whether the person signs in anew.
  // null: they cannot be asked yet.
  asks(): Promise<boolean> | null
  // The rest the shell has of a person who signs out.
  forget(): void
}

// basic_text is a key that everybody knows, so no key store.
const answering = () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
const keys: Keys = {
  lock: (value) => (answering() ? safeStorage.encryptString(value).toString('base64') : null),
  unlock(locked) {
    if (!answering()) throw new Shut()
    return safeStorage.decryptString(Buffer.from(locked, 'base64'))
  },
}

// How often it is looked whether the page's session has to be made anew.
const often = 5 * 60_000

export function accountPlace({ server, webRoot, downloads, credential: signInFile, endings: file, changed, asks, forget }: AccountHost): Account {
  const ses = session.fromPartition('persist:account')
  const source = { place: 'account' as const, origin: () => server, running: () => true }
  configurePlace(ses, (url) => url !== undefined && URL.parse(url)?.origin === server, source, downloads)
  // Never what a request holds: it may be a session.
  const log = (what: string, error: unknown) => console.error(`${what}:`, error instanceof Error ? error.message : error)

  const os = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
  const tell = async ({ origin, cookie, value }: Ended, limit: number): Promise<number> => {
    // What was being saved gets there first.
    await carrier.idle(2_000)
    const signal = AbortSignal.timeout(limit)
    const at = serverAt(origin, os)
    const { status } = await (cookie === undefined
      ? at.ask('POST', '/oauth/revoke', { form: { token: value, token_type_hint: 'refresh_token', client_id: `${origin}/oauth/clients/desktop` }, signal })
      : at.ask('POST', '/api/logout', { headers: { origin, cookie: `${cookie}=${value}` }, json: {}, signal }))
    return status
  }
  const endings = new Endings({ file, keys, tell, log })
  const credential = new Credential({ file: signInFile, keys, log })
  const name = sessionCookie(server)
  const jar: Jar = {
    name,
    async session() {
      const [cookie] = await ses.cookies.get({ name })
      return cookie ? { value: cookie.value, until: cookie.expirationDate === undefined ? null : cookie.expirationDate * 1_000 } : null
    },
    async set({ value, until }) {
      await ses.cookies.set({ url: server, name, value, path: '/', secure: server.startsWith('https:'), httpOnly: true, sameSite: 'lax', ...(until === null ? {} : { expirationDate: until / 1_000 }) })
      await flush().catch(() => {})
    },
    remove: () => ses.cookies.remove(server, name),
  }
  const signIn = new AppSignIn({
    server: serverAt(server, os),
    jar,
    credential,
    endings,
    device: { name: hostname().replace(/\.local$/, '').slice(0, 80), os },
    changed,
    async another() {
      forget()
      // The page clears them too, but only once it has read whose session it has.
      const clear = () => ses.clearStorageData(answers)
      await clear().catch(clear)
      await ses.clearCache().catch((error: unknown) => log('could not clear the cache', error))
    },
    seal: () => carrier.seal(),
    log,
  })
  const carrier = carry(ses, {
    origin: server,
    webRoot,
    signs: { cookie: name, secret: () => signIn.secret(), refuses: () => signIn.refuses(), gives: (value, secret) => signIn.gives(value, secret) },
    reached: () => endings.reached(),
  })
  const leaving: LeavingHost = { storage: ses, origin: server, endings, held: () => credential.held.refresh, drop: () => credential.drop(), seal: carrier.seal, forget, log }

  const flush = async () => {
    ses.flushStorageData()
    await ses.cookies.flushStore()
  }
  // A sign-in must outlast an app that is killed.
  let soon: NodeJS.Timeout | undefined
  ses.cookies.on('changed', (_event, { name: changed, value }, _cause, removed) => {
    if (!removed && changed === name) endings.signedIn(value)
    clearTimeout(soon)
    soon = setTimeout(() => void flush().catch(() => {}), 1_000)
  })

  let asked: Promise<void> | undefined
  const ask = () => {
    asked ??= asks()?.then(
      (anew) => void (anew && signIn.isShut && signIn.signInAnew()),
      (error: unknown) => log('could not ask about the sign-in', error),
    )
  }

  let going: Promise<void> | undefined
  return {
    place: { id: 'account', session: ses, origin: () => server },
    idle: carrier.idle,
    flush,
    async start() {
      await resume(leaving)
      await signIn.clearFormer()
      endings.start()
      const check = () => void signIn.check().catch((error: unknown) => log('could not renew the sign-in', error))
      check()
      setInterval(check, often).unref()
      powerMonitor.on('resume', check)
    },
    signIn: (again) => signIn.begin(again),
    finishSignIn: () => signIn.finish(),
    async renewSession() {
      const result = await signIn.renew()
      // Nothing waits for the answer: the page goes on with what the device has.
      if (signIn.isShut) ask()
      return result
    },
    signOut: (keep) => (going ??= signIn.leave(() => signOut(leaving, keep)).finally(() => (going = undefined))),
  }
}
