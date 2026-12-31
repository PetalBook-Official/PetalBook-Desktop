// The place on the server: its own storage, the carrier, the app's sign-in there,
// and signing out.
import { powerMonitor, safeStorage, session } from 'electron'
import { hostname } from 'node:os'
import { AccountEngine, type Changes, type Choose, type Copy } from './accountEngine.ts'
import { AppSignIn, type Begun, type External, type Finished, type Jar, type Renewed, type Way } from './appSignIn.ts'
import { carry } from './carrier.ts'
import { Credential } from './credential.ts'
import type { Downloads } from './downloads.ts'
import type { EngineProcess } from './engine.ts'
import { type AskingPage, ProviderSignIn } from './providerSignIn.ts'
import type { OfServer } from './ofServer.ts'
import { proxyOf } from './proxy.ts'
import { configurePlace } from './session.ts'
import { accountFile, fileOf } from './sending.ts'
import { serverAt } from './server.ts'
import { clearAnswers, type Ended, Endings, type Keys, type LeavingHost, resume, sessionCookie, Shut, signOut } from './signOut.ts'
import { bridgeVersion } from '../shared/bridge.ts'
import { metered } from './updates/here.ts'
import type { Lang } from './strings.ts'
import { openInBrowser } from './systemBrowser.ts'
import type { Place } from './windows.ts'

export interface Account {
  place: Place
  // Resolves when no write is on its way to the server.
  idle(limit: number): Promise<void>
  // Whether the server owes a page an answer.
  isAwaited(): boolean
  flush(): Promise<void>
  // What the server answers to the signed-in person; null when it does not.
  read(path: string): Promise<unknown>
  // A file the page sends to another app: of the server, or below /device of the
  // engine that keeps its spaces.
  file(path: string, signal: AbortSignal): Promise<Response>
  // Before its first window: ends a sign-out the app was ended in. The server is
  // then told of those it has not heard of, and asked for a new session when the
  // page's is old; nothing waits for that.
  start(): Promise<void>
  // What the page asks for as it signs somebody in (apps.md §7.2).
  signIn(again: boolean): Promise<Begun>
  finishSignIn(): Promise<Finished>
  // The same through a provider, in the system's browser; page waits for it.
  external(way: Way, page: AskingPage): Promise<External>
  // This window's page waits for it no more.
  givesUpExternal(window: object): void
  renewSession(): Promise<Renewed>
  isSignedIn(): Promise<boolean>
  // The same without asking the page's session: also a person whose sign-in ends
  // with the app.
  isKnown(): boolean
  // keep: what the pages stored stays, but for the sign-in. changes: what
  // becomes of what the kept spaces have and the server does not. Rejects when the
  // person is still signed in, with a Refusal when the kept spaces are why: nothing of
  // theirs is gone then.
  signOut(keep: boolean, changes: Changes | undefined, choose: Choose): Promise<void>
  // The spaces kept on this device, in a build whose engine has them.
  copies: Copies | null
  // The app ends: what the kept spaces have is sent for a few seconds.
  stop(timeout?: number): Promise<void>
}

export interface Copies {
  list(): Promise<Copy[]>
  set(space: string, keep: boolean, sure: boolean): Promise<void>
  export(space: string, choose: Choose): Promise<void>
  cancelSignOut(): Promise<void>
  restart(): Promise<void>
  // A window of the account is looked at.
  inFront(): void
  // For the report.
  readonly state: string
  tail(): string[]
}

export interface AccountHost {
  server: string
  webRoot: string
  lang: Lang
  downloads: Downloads
  // Where what this device keeps of it is.
  kept: OfServer
  // Its engine; null: this build has none.
  spawn: (() => EngineProcess) | null
  version: string
  // To the server's windows.
  changed(user: string | null): void
  copiesChanged(news: { space?: string; state?: string }): void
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

export function accountPlace({ server, webRoot, lang, downloads, kept, spawn, version, changed, copiesChanged, asks, forget }: AccountHost): Account {
  const ses = session.fromPartition(kept.partition)
  const source = { place: 'account' as const, origin: () => server, running: () => true }
  configurePlace(ses, (url) => url !== undefined && URL.parse(url)?.origin === server, source, downloads)
  // Never what a request holds: it may be a session.
  const log = (what: string, error: unknown) => console.error(`${what}:`, error instanceof Error ? error.message : error)

  const os = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
  const at = serverAt(server, os)
  const tell = async ({ origin, cookie, value }: Ended, limit: number): Promise<number> => {
    // What was being saved gets there first.
    await carrier.idle(2_000)
    // A changed file may name another server.
    if (origin !== server) return 0
    const signal = AbortSignal.timeout(limit)
    const { status } = await (cookie === undefined
      ? at.ask('POST', '/oauth/revoke', { form: { token: value, token_type_hint: 'refresh_token', client_id: `${origin}/oauth/clients/desktop` }, signal })
      : at.ask('POST', '/api/logout', { headers: { origin, cookie: `${cookie}=${value}` }, json: {}, signal }))
    return status
  }
  const endings = new Endings({ file: kept.endings, keys, tell, log })
  const credential = new Credential({ file: kept.credential, keys, log })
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
  const deviceName = hostname().replace(/\.local$/, '').slice(0, 80)
  let wasReached = true
  const engine = spawn
    ? new AccountEngine({
        origin: server,
        device: deviceName,
        version,
        bridge: bridgeVersion,
        spawn,
        credential,
        token: (person, refused) => signIn.forEngine(person, refused),
        proxy: async () => proxyOf(await ses.resolveProxy(server)),
        metered,
        changed: copiesChanged,
        log,
      })
    : null
  const signIn = new AppSignIn({
    server: at,
    jar,
    credential,
    endings,
    device: { name: deviceName, os },
    changed(user) {
      changed(user)
      look()
      engine?.follow()
    },
    async another() {
      forget()
      // The page clears them too, but only once it has read whose session it has.
      await clearAnswers(ses)
      await ses.clearCache().catch((error: unknown) => log('could not clear the cache', error))
    },
    seal: () => carrier.seal(),
    log,
  })
  const provider = new ProviderSignIn({
    origin: server,
    mayBePlain: __BUILD__ === 'development' || __TRIAL__,
    lang,
    signIn,
    ask: at.ask,
    open: openInBrowser,
    log,
  })
  const carrier = carry(ses, {
    origin: server,
    webRoot,
    signs: { cookie: name, secret: () => signIn.secret(), refuses: () => signIn.refuses(), gives: (value, secret) => signIn.gives(value, secret) },
    device: engine ? (request) => engine.forPage(request) : undefined,
    reached(isThere) {
      if (isThere) endings.reached()
      if (isThere && !wasReached) void engine?.look(true)
      wasReached = isThere
    },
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
    if (changed === name) look()
    clearTimeout(soon)
    soon = setTimeout(() => void flush().catch(() => {}), 1_000)
  })

  // As it was looked at last, for who cannot wait.
  let isIn = false
  const look = () => void signIn.isSignedIn().then((is) => (isIn = is), () => {})

  let asked: Promise<void> | undefined
  const ask = () => {
    asked ??= asks()?.then(
      (anew) => void (anew && signIn.isShut && signIn.signInAnew()),
      (error: unknown) => log('could not ask about the sign-in', error),
    )
  }

  let going: Promise<void> | undefined
  // Of the sign-out under way, from its first moment: the engine may not be asked yet.
  let stop = new AbortController()
  return {
    place: { id: 'account', session: ses, origin: () => server, keepsSpaces: engine !== null },
    idle: carrier.idle,
    isAwaited: carrier.isAwaited,
    flush,
    async read(path) {
      try {
        const answer = await ses.fetch(`${server}${path}`, { credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000), bypassCustomProtocolHandlers: true })
        return answer.ok ? await answer.json() : null
      } catch {
        return null
      }
    },
    file: (path, signal) => accountFile(path, signal, () => fileOf(ses, `${server}${path}`, `desktop/${version} (os ${os})`, signal), engine),
    async start() {
      await resume(leaving)
      const unfinished = await engine?.unfinished()
      if (unfinished) await signIn.leave(() => signOut(leaving, unfinished.keep)).catch((error: unknown) => log('could not end a sign-out', error))
      engine?.left()
      await signIn.clearFormer()
      look()
      endings.start()
      const check = async (isBack: boolean) => {
        const wasShut = signIn.isShut
        await signIn.check().catch((error: unknown) => log('could not renew the sign-in', error))
        if (wasShut && !signIn.isShut) engine?.unlocked()
        // The file of the sign-in may only now be there to be read.
        engine?.follow()
        await engine?.look(isBack)
      }
      void check(false)
      setInterval(() => void check(false), often).unref()
      powerMonitor.on('resume', () => void check(true))
    },
    isSignedIn: () => signIn.isSignedIn(),
    isKnown: () => signIn.isKnown || isIn,
    signIn: (again) => signIn.begin(again),
    async finishSignIn() {
      const finished = await signIn.finish()
      if ('result' in finished && finished.result === 'done') engine?.follow(true)
      return finished
    },
    external: (way, page) => provider.begin(way, page),
    givesUpExternal: (window) => provider.stop(window),
    async renewSession() {
      const result = await signIn.renew()
      // Nothing waits for the answer: the page goes on with what the device has.
      if (signIn.isShut) ask()
      return result
    },
    // The engine first, which still needs the sign-in to tell the server, and which
    // may refuse.
    signOut(keep, changes, choose) {
      if (going) return going
      provider.stop()
      const { signal } = (stop = new AbortController())
      return (going = signIn
        .leave(() => signOut(leaving, keep), engine ? () => engine.leave(keep, changes, choose, { stop: signal }) : undefined)
        .finally(() => {
          going = undefined
          engine?.left()
        }))
    },
    copies: engine && {
      list: () => engine.list(),
      set: (space, keep, sure) => engine.set(space, keep, sure),
      export: (space, choose) => engine.export(space, choose),
      cancelSignOut: async () => stop.abort(),
      restart: () => engine.restart(),
      inFront: () => engine.inFront(),
      get state() {
        return engine.state
      },
      tail: () => engine.tail(),
    },
    stop(timeout) {
      provider.stop()
      return engine?.stop(timeout) ?? Promise.resolve()
    },
  }
}
