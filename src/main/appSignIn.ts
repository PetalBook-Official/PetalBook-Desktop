// The app's sign-in between the page, which draws it, and the server (Core's
// apps.md §7.2, "Signing in", and docs/api.md, "The sign-in of an app"). The page
// is told what became of what it asked, and never a credential.
//
// All that uses or changes the credential is done one after the other, for all
// windows: so there is never more than one renewal, none beside a sign-in that is
// ending, and none that comes after a sign-out.
import type { Credential, End } from './credential.ts'
import { type Ending, type Endings, Shut } from './signOut.ts'

export interface Answer {
  status: number
  // null: none, so not the server's word.
  json: Record<string, unknown> | null
  // As the server sets them.
  cookies: string[]
}

// The app's own requests, which the page neither makes nor sees.
export interface Server {
  origin: string
  // Rejects without an answer.
  ask(method: 'GET' | 'POST', path: string, sent: { headers?: Record<string, string>; json?: object; form?: Record<string, string>; signal: AbortSignal }): Promise<Answer>
}

// The session among the page's cookies.
export interface PageSession {
  value: string
  // When it ends, in ms; null: with the app.
  until: number | null
}
export interface Jar {
  // The name of its cookie.
  name: string
  session(): Promise<PageSession | null>
  set(session: PageSession): Promise<void>
  remove(): Promise<void>
}

export interface SignInHost {
  server: Server
  jar: Jar
  credential: Credential
  endings: Endings
  // What the server calls this device in the person's list, and its system.
  device: { name: string; os: string }
  // To the pages: who is signed in now; null for nobody.
  changed(user: string | null): void
  // Somebody else is there now than before: what the shell has of the one before
  // goes, and the answers of the server that the pages kept. Rejects when they are
  // still there.
  another(): Promise<void>
  // No answer to a request made until now sets a cookie any more.
  seal(): void
  log(what: string, error: unknown): void
  now?(): number
}

// ended: the server's words, as they came.
export interface EngineToken {
  token?: string
  notNow?: true
  ended?: { code: string; message: string; copies: string; remove: string[] }
}

// The header with the secret of a sign-in.
export const secretHeader = 'petalbook-signin'

export type Renewed = 'ok' | 'ended' | 'offline'
export type Begun = { result: Renewed } | { result: 'refused'; code: string }
export type Finished = { result: 'done' } | { result: 'failed'; code?: string } | { needs: string; layer?: string; termsUrl?: string; privacyUrl?: string; version?: string }

// What the page asks a provider for: a sign-in, an invitation, or, as the device that
// is signed in, a link (its ticket), who the person is (again), or the sign-in that an
// organization asks for (tenant).
export interface Way {
  provider: string
  address?: string
  invite?: string
  link?: string
  tenant?: string
  again?: true
}
export type External = { result: 'signedIn' | 'canceled' } | { result: 'failed'; code?: string }
export interface AskedFor {
  way: Way
  attempt: Attempt
  // The one made in the attempt before the browser was opened.
  session: string | null
}

// attempt: how long one is begun with, and how long the server knows it (30
// minutes); one that ends while the person types is of no use. repeat: how long
// the end of a sign-in can be asked for again. early: a session is renewed so
// long before it ends, as pictures and streams of events do not ask for it.
// arrives: how long a session the server gave may take to be among the cookies.
// tells: how long the server is waited for when it is only told something.
export const signInTimes = { attempt: 25 * 60_000, known: 29 * 60_000, repeat: 55_000, early: 4 * 3_600_000, spare: 30_000, arrives: 5_000, tells: 3_000 }

interface Attempt {
  secret: string
  // What it is called in an address; no secret.
  name: string
  until: number
  known: number
  // The last session that was made in it: the page is then the new person's. come:
  // when it is among the cookies at the latest.
  session: string | null
  come: number
  // A session of the page's own from before, whose place that takes.
  own: string | null
  // The server's answer to its end is stored; only the page's session is missing.
  adopted: boolean
}
interface Tokens {
  access: string
  refresh: string
  seconds: number
}
// The server is asked to end an attempt, and then knows the credential before it
// no more.
interface Closing {
  of: Attempt
  session: string
  until: number
  asked: boolean
  given: { device: string; tokens: Tokens } | null
}

// No answer of the server's, or none that says anything of the sign-in. Nobody
// is signed out for it.
class Away extends Error {}
// Sign in again. end: null where the server does not know the token, or nobody is
// signed in.
export class Over extends Error {
  readonly end: End | null
  constructor(end: End | null) {
    super('the sign-in is over')
    this.end = end
  }
}

// After these the token is of no use. After any other it is kept: the account or
// the app may be let in again.
const final = new Set(['device_signed_out', 'expired', 'reuse_detected', 'replaced', 'account_deleted', 'device_wipe'])

const word = (answer: Answer, name: string): string | null => {
  const value = answer.json?.[name]
  return typeof value === 'string' && value !== '' ? value : null
}
// Only a refusal that will stay one has a code.
const codeOf = (answer: Answer): string | null => (answer.status >= 400 && answer.status < 500 && answer.status !== 429 ? word(answer, 'error') : null)
const tokensOf = (answer: Answer): Tokens | null => {
  const [access, refresh, seconds] = [word(answer, 'access_token'), word(answer, 'refresh_token'), answer.json?.['expires_in']]
  return answer.status === 200 && access && refresh && typeof seconds === 'number' ? { access, refresh, seconds } : null
}
const givenOf = (answer: Answer): Closing['given'] => {
  const tokens = tokensOf(answer)
  const id = (answer.json?.['device'] as { id?: unknown } | undefined)?.id
  return tokens && typeof id === 'string' && id !== '' ? { device: id, tokens } : null
}
const failed = (code?: string | null): { result: 'failed'; code?: string } => ({ result: 'failed', ...(code ? { code } : {}) })
const canceled: External = { result: 'canceled' }
const ofDevice = (way: Way) => way.again === true || way.link !== undefined
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

// The session that a Set-Cookie header sets; null for another cookie, or one that
// ends.
export function sessionIn(cookie: string, name: string, now: number): PageSession | null {
  const [first = '', ...rest] = cookie.split(';')
  const at = first.indexOf('=')
  if (at < 0 || first.slice(0, at).trim() !== name) return null
  const value = first.slice(at + 1).trim()
  const age = rest.map((part) => /^\s*max-age\s*=\s*(-?\d+)\s*$/i.exec(part)?.[1]).find((n) => n !== undefined)
  if (value === '' || (age !== undefined && Number(age) <= 0)) return null
  return { value, until: age === undefined ? null : now + Number(age) * 1_000 }
}

export class AppSignIn {
  private readonly host: SignInHost
  private readonly now: () => number
  private line: Promise<unknown> = Promise.resolve()
  // What is asked of the server when somebody signs out has no use any more.
  private stop = new AbortController()
  private renewing: Promise<Renewed> | undefined
  private attempt: Attempt | null = null
  // The last session that was made in a sign-in, also after the server forgot
  // that. It is never on the disk (carrier.ts).
  private entered: string | null = null
  private lost: Closing | null = null
  // The server has no sign-in for apps: the page's own session is all there is.
  private plain = false
  // Why the server let no sign-in begin.
  private refusal: string | null = null
  private access: { value: string; until: number } | null = null
  // The server does not know this one. It is kept, and tried again at the next
  // start.
  private unknown: string | null = null
  // When the page's session is made anew; null: by when it ends.
  private renewAt: number | null = null
  // The stored sign-in could not be opened at the last try.
  private shut = false
  // The person does not wait for it.
  private anew = false
  // Whom the pages know of.
  private said: string | null

  constructor(host: SignInHost) {
    this.host = host
    this.now = host.now ?? Date.now
    this.said = host.credential.held.user
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.line.then(work)
    this.line = done.catch(() => {})
    return done
  }

  private say(user: string | null): void {
    this.said = user
    this.host.changed(user)
  }

  private ask(method: 'GET' | 'POST', path: string, sent: Omit<Parameters<Server['ask']>[2], 'signal'>): Promise<Answer> {
    return this.host.server.ask(method, path, { ...sent, signal: this.stop.signal })
  }

  // ---- What the carrier asks

  // The secret that goes with the page's requests now.
  secret(): string | null {
    const { attempt } = this
    return attempt && !attempt.adopted && this.now() < attempt.known ? attempt.secret : null
  }

  // Whether a request that makes a session is held back: without a secret it would
  // be a browser's, which belongs to no device. The page then begins once more, as
  // it does when the server says this.
  refuses(): boolean {
    return this.secret() === null && !this.plain
  }

  // The server gives the page a session, before that is among the cookies.
  // Returns whether it may be.
  gives(value: string, secret: string | null): boolean {
    if (secret !== null) {
      const { attempt } = this
      if (attempt?.secret !== secret || attempt.adopted) return false
      attempt.session = this.entered = value
      attempt.come = this.now() + signInTimes.arrives
    } else if (this.plain && this.host.credential.held.refresh) {
      // By itself, without a sign-in for apps: that of this device is the last
      // person's.
      void this.inTurn(async () => {
        this.replace({ refresh: null, user: null, former: this.host.credential.held.user ?? '' }, [])
        this.access = null
        await this.clearsFormer()
      }).catch((error: unknown) => this.host.log('could not end the sign-in before', error))
    }
    return true
  }

  // ---- The page's calls

  // again: the server no longer knows the one that is open.
  begin(again: boolean): Promise<Begun> {
    return this.inTurn(() => this.begins(again))
  }

  private async begins(again: boolean): Promise<Begun> {
    if (again) this.attempt = null
    if (this.attempt && !this.attempt.adopted && this.now() < this.attempt.until) return { result: 'ok' }
    const { jar, credential } = this.host
    const { answer, attempt } = await this.attempts()
    this.refusal = answer && codeOf(answer)
    this.plain = answer?.status === 404 && this.refusal === 'not_found'
    if (attempt) {
      const here = await jar.session()
      const own = here && here.value !== this.entered && !credential.held.refresh ? here.value : null
      this.attempt = { ...attempt, own }
      return { result: 'ok' }
    }
    // The page goes on by itself, as it does without this call.
    if (this.plain) return { result: 'ended' }
    return this.refusal ? { result: 'refused', code: this.refusal } : { result: 'offline' }
  }

  private async attempts(headers?: Record<string, string>, more: object = {}): Promise<{ answer: Answer | null; attempt: Attempt | null }> {
    const { device, credential } = this.host
    const from = this.now()
    const known = credential.held.device
    const json = { client: 'desktop', os: device.os, deviceName: device.name, ...(known ? { device: known } : {}), ...more }
    const answer = await this.ask('POST', '/api/app/signin', { json, ...(headers ? { headers } : {}) }).catch(() => null)
    const secret = answer?.status === 200 ? word(answer, 'secret') : null
    return { answer, attempt: secret && answer ? { secret, name: word(answer, 'attempt') ?? '', until: from + signInTimes.attempt, known: from + signInTimes.known, session: null, come: 0, own: null, adopted: false } : null }
  }

  finish(): Promise<Finished> {
    return this.inTurn(async () => {
      if (!(await this.settled())) return failed()
      const { attempt } = this
      const here = await this.host.jar.session()
      if (!attempt || (!attempt.adopted && (attempt.session === null || attempt.session !== here?.value))) {
        // By itself, or in another window meanwhile.
        const done = here && here.value !== this.entered && (this.plain || this.host.credential.held.refresh)
        return done ? { result: 'done' } : failed(this.refusal ?? 'signin_expired')
      }
      if (!attempt.adopted) {
        const why = await this.close({ of: attempt, session: attempt.session!, until: this.now() + signInTimes.repeat, asked: false, given: null })
        if (why) return why
      }
      // Asked for again when this fails: the page keeps the session of the sign-in
      // until it has the other.
      const session = await this.session().catch(() => null)
      return session && (await this.show(session)) ? { result: 'done' } : failed()
    })
  }

  // One for all who ask meanwhile.
  renew(): Promise<Renewed> {
    return (this.renewing ??= this.inTurn(() => this.renews()).finally(() => (this.renewing = undefined)))
  }

  private async renews(): Promise<Renewed> {
    if (!(await this.settled())) return 'offline'
    // In the page is somebody who has not finished.
    if (await this.entering()) return 'ended'
    try {
      return (await this.show(await this.session())) ? 'ok' : 'ended'
    } catch (error) {
      if (error instanceof Over) return 'ended'
      if (!(error instanceof Away)) this.host.log('could not renew the sign-in', error)
      return 'offline'
    }
  }

  // The stored sign-in cannot be opened now, so nobody can say whether it is over:
  // the person may wait for it, or sign in anew.
  get isShut(): boolean {
    return this.shut
  }

  // Somebody is signed in, as far as this device knows: not a person in a sign-in
  // that is not finished.
  async isSignedIn(): Promise<boolean> {
    const here = await this.host.jar.session()
    return (this.host.credential.held.refresh !== null && !this.anew) || (here !== null && here.value !== this.entered)
  }

  // Whose sign-in this is has been told, and it was not ended. Also where it ends with
  // the app, and the person signs in at each start.
  get isKnown(): boolean {
    const { user, ended } = this.host.credential.held
    return user !== null && ended === null
  }

  signInAnew(): void {
    this.anew = true
    this.shut = false
    this.say(null)
  }

  // ---- A provider, in the system's browser (providerSignIn.ts)

  // The attempt to open the browser for, or why there is none.
  asks(way: Way): Promise<AskedFor | External> {
    return this.inTurn(async () => {
      if (ofDevice(way)) return this.asksAsDevice(way)
      const begun = await this.begins(false)
      const { attempt } = this
      if (begun.result === 'ok' && attempt?.name) return { way, attempt, session: attempt.session }
      return failed(begun.result === 'refused' ? begun.code : begun.result === 'offline' ? null : 'provider_unavailable')
    })
  }

  private async asksAsDevice(way: Way): Promise<AskedFor | External> {
    if (!(await this.settled())) return failed()
    const { tenant, link } = way
    let refused: string | undefined
    for (let i = 0; ; i++) {
      let token: string
      try {
        token = await this.accessToken(refused)
      } catch (error) {
        if (error instanceof Over) return failed('unauthenticated')
        if (error instanceof Away) return failed()
        throw error
      }
      const { answer, attempt } = await this.attempts(bearer(token), { ...(tenant ? { tenant } : {}), ...(link ? { link } : {}) })
      if (attempt) return attempt.name ? { way, attempt, session: null } : failed('provider_unavailable')
      const code = answer && codeOf(answer)
      if (i > 0 || answer?.status !== 401 || !code?.startsWith('token_')) return failed(code)
      refused = token
    }
  }

  // The browser was opened for it and nobody came back. The server may have forgotten
  // the attempt, and has then said so there alone: the next way in begins another,
  // unless somebody is in this one.
  givesUp({ way, attempt }: AskedFor, evenEntered = false): void {
    if (!ofDevice(way) && this.attempt === attempt && (evenEntered || attempt.session === null)) this.attempt = null
  }

  // What the browser was opened for is over at the server too: a code that is none ends it
  // there. A server that does not hear it forgets it by itself. In an attempt that goes on
  // it has to arrive before the next address, which it would end otherwise.
  async ends({ attempt }: AskedFor): Promise<void> {
    const tell = async () => {
      const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(signInTimes.tells)])
      await this.host.server.ask('POST', '/api/app/signin/code', { headers: { [secretHeader]: attempt.secret }, json: { code: '' }, signal }).catch(() => {})
    }
    await (this.attempt === attempt ? this.inTurn(tell) : tell())
  }

  // What the browser came back with. redirect: the address it came to. isOver: nobody waits for it any more.
  redeem(asked: AskedFor, code: string, verifier: string, redirect: string, isOver: () => boolean): Promise<External> {
    return this.inTurn(async () => {
      const { way, attempt } = asked
      if (isOver()) return canceled
      if (!ofDevice(way)) {
        if (this.attempt !== attempt || attempt.adopted) return failed('expired')
        // Signed in otherwise meanwhile.
        if (attempt.session !== asked.session) return canceled
      }
      const answer = await this.ask('POST', '/api/app/signin/code', { headers: { [secretHeader]: attempt.secret }, json: { code, verifier, redirect_uri: redirect } }).catch(() => null)
      if (isOver() || this.stop.signal.aborted) return canceled
      if (answer?.status !== 204) {
        const why = answer && (word(answer, 'error') === 'signin_failed' ? word(answer, 'code') : codeOf(answer))
        if (why && why !== 'signin_expired') return failed(why)
        // The code is good once, so an answer that was lost cannot be asked for again.
        this.givesUp(asked, true)
        return failed(why && 'expired')
      }
      if (way.tenant !== undefined || way.link !== undefined) return { result: 'signedIn' }
      const { jar } = this.host
      const given = answer.cookies.map((c) => sessionIn(c, jar.name, this.now())).findLast((s) => s !== null)
      if (!given) return failed()
      if (way.again) return this.again(attempt, given.value)
      if (!this.gives(given.value, attempt.secret)) return failed('expired')
      await jar.set({ value: given.value, until: null })
      return { result: 'signedIn' }
    })
  }

  // The same person on the same device, with new tokens. The page keeps its session
  // until there is the new one.
  private async again(attempt: Attempt, session: string): Promise<External> {
    const why = await this.close({ of: attempt, session, until: this.now() + signInTimes.repeat, asked: false, given: null })
    if (why) return 'needs' in why ? failed('signin_unfinished') : why.result === 'failed' ? why : failed()
    const next = await this.session().catch(() => null)
    if (!next) return failed()
    return (await this.show(next)) ? { result: 'signedIn' } : canceled
  }

  // ---- By itself

  // Before a page is shown: the app may have been ended as somebody else signed in.
  clearFormer(): Promise<void> {
    return this.inTurn(() => this.clearsFormer())
  }

  private async clearsFormer(): Promise<void> {
    const { credential, another, log } = this.host
    const { user, former } = credential.held
    if (former === null || former === user) return
    try {
      await another()
      credential.change({ former: null })
    } catch (error) {
      // Once more at the next renewal, or the next start.
      log('could not clear what somebody else had here', error)
    }
  }

  // At a start, once nothing of a sign-out is left to do, and now and again.
  async check(): Promise<void> {
    if (this.host.credential.held.replaced.length > 0) await this.inTurn(async () => this.passOn())
    if (this.lost) await this.inTurn(() => this.settled())
    const { refresh, user, former } = this.host.credential.held
    if (!refresh) return
    const here = await this.host.jar.session()
    if (here && here.value === this.entered) return
    const at = this.renewAt ?? (here?.until ?? 0) - signInTimes.early
    if (here && this.now() < at && user && former === null) return
    await this.renew()
  }

  // What the engine of an account is told when it asks for a token of its person
  // (Core's docs/api.md, "The engine of an account"). refused: the one it had. No
  // member at all: none now.
  async forEngine(person: string, refused?: string): Promise<EngineToken> {
    const { credential, log } = this.host
    if (credential.held.user !== person) return {}
    try {
      const token = await this.token(refused)
      if (credential.held.user !== person) return {}
      return token !== null ? { token } : this.shut ? { notNow: true } : {}
    } catch (error) {
      if (!(error instanceof Over)) {
        log('could not get a token for the engine', error)
        return {}
      }
      const { held } = credential
      // An earlier run may have heard it, and nobody told the engine.
      const end = error.end ?? (held.refresh === null ? held.ended : null)
      return end && held.user === person ? { ended: { code: end.reason, message: '', copies: end.copies ?? '', remove: end.remove ?? [] } } : {}
    }
  }

  // An access token for the engine; refused: one the server did not take. null: not
  // now. Rejects with Over when the sign-in is over.
  token(refused?: string): Promise<string | null> {
    return this.inTurn(async () => {
      if (!(await this.settled())) return null
      try {
        return await this.accessToken(refused)
      } catch (error) {
        if (error instanceof Away) return null
        throw error
      }
    })
  }

  // ---- Signing out

  // Runs first, what has to go before the sign-in does and may refuse, and then
  // work, which signs the person out of this device, with nothing beside it
  // that could bring the sign-in back. first may ask for a token. While the page is
  // in a sign-in that is not finished that alone is ended.
  async leave(work: () => Promise<void>, first?: () => Promise<void>): Promise<void> {
    this.stop.abort()
    const unfinished = await this.inTurn(async () => {
      this.stop = new AbortController()
      return this.leaveUnfinished()
    })
    if (!unfinished) {
      await first?.()
      this.stop.abort()
      await this.inTurn(async () => {
        this.stop = new AbortController()
        await work()
        this.attempt = this.access = this.unknown = this.renewAt = this.entered = null
        this.shut = this.anew = false
        this.say(null)
      })
    }
    // What the server may have given without our hearing of it.
    if (this.lost) void this.check()
  }

  private async leaveUnfinished(): Promise<boolean> {
    const { attempt, entered } = this
    const { jar, server, seal } = this.host
    const here = await jar.session()
    if (!here || here.value !== entered || attempt?.adopted) return false
    this.attempt = null
    seal()
    await jar.remove()
    this.entered = null
    const headers = { cookie: `${jar.name}=${here.value}`, origin: server.origin, ...(attempt ? { [secretHeader]: attempt.secret } : {}) }
    // It ends by itself soon when this does not get there.
    void this.ask('POST', '/api/logout', { headers, json: {} }).catch(() => {})
    return true
  }

  // ---- The credential

  private async accessToken(refused?: string): Promise<string> {
    const { credential, server } = this.host
    if (this.access && this.access.value !== refused && this.now() < this.access.until) return this.access.value
    const old = this.stored()
    if (old === null || old === this.unknown) throw new Over(null)
    const answer = await this.ask('POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: old, client_id: `${server.origin}/oauth/clients/desktop` } }).catch(() => null)
    const tokens = answer && tokensOf(answer)
    if (tokens) {
      // Written first. The one before stays good until this one is used, so it does
      // no harm when the app is ended before, or when it cannot be written.
      try {
        credential.change({ refresh: { value: tokens.refresh } })
      } catch (error) {
        this.host.log('could not write the sign-in of this device', error)
        throw new Away()
      }
      return this.take(tokens)
    }
    if (answer?.status !== 400 || word(answer, 'error') !== 'invalid_grant') throw new Away()
    this.access = null
    const reason = word(answer, 'petalbook_reason')
    if (reason === null) {
      this.unknown = old
      throw new Over(null)
    }
    const copies = word(answer, 'copies')
    const remove = answer.json?.['remove']
    const end: End = { reason, ...(copies ? { copies } : {}), ...(Array.isArray(remove) ? { remove: remove.filter((id) => typeof id === 'string') } : {}) }
    if (final.has(reason)) {
      try {
        credential.change({ refresh: null, ended: end })
      } catch (error) {
        // Heard once more at the next start.
        this.host.log('could not write the end of the sign-in', error)
        this.unknown = old
      }
      this.say(null)
    }
    throw new Over(end)
  }

  private stored(): string | null {
    this.shut = false
    try {
      return this.host.credential.refresh()
    } catch (error) {
      if (!(error instanceof Shut)) throw error
      if (this.anew) return null
      this.shut = true
      throw new Away()
    }
  }

  private take(tokens: Tokens): string {
    // A little less, for the way to the server.
    this.access = { value: tokens.access, until: this.now() + tokens.seconds * 1_000 - signInTimes.spare }
    return tokens.access
  }

  private async session(): Promise<PageSession> {
    const { jar } = this.host
    let refused: string | undefined
    for (let i = 0; i < 2; i++) {
      const token = await this.accessToken(refused)
      const answer = await this.ask('POST', '/api/app/session', { headers: bearer(token), json: {} }).catch(() => null)
      if (!answer) break
      const given = answer.status === 204 ? answer.cookies.map((c) => sessionIn(c, jar.name, this.now())).findLast((s) => s !== null) : undefined
      if (given) return given
      const error = word(answer, 'error')
      if (answer.status === 403 && error === 'app_refused') throw new Over({ reason: error })
      // Whether the sign-in is over is the refresh's to say.
      if (answer.status !== 401 || !error?.startsWith('token_')) break
      refused = token
    }
    throw new Away()
  }

  private async entering(): Promise<boolean> {
    const { attempt } = this
    if (attempt === null || attempt.adopted || attempt.session === null) return false
    return this.now() < attempt.come || attempt.session === (await this.host.jar.session())?.value
  }

  // The page goes on with a session of this device's.
  private async show(session: PageSession): Promise<boolean> {
    await this.identify()
    const { jar, credential } = this.host
    if (this.stop.signal.aborted || (await this.entering())) return false
    const { entered } = this
    // Where the token ends with the app, so does the page's session.
    await jar.set({ value: session.value, until: credential.isKept ? session.until : null })
    // Somebody was signing in meanwhile, and theirs may have been there first.
    const given = (await this.entering()) ? this.attempt?.session : null
    if (given) {
      if ((await jar.session())?.value !== given) await jar.set({ value: given, until: null })
      return false
    }
    if (this.entered === entered) this.entered = null
    const adopted = this.attempt?.adopted === true
    if (adopted) this.attempt = null
    const { user } = credential.held
    if (user && (adopted || user !== this.said)) this.say(user)
    const now = this.now()
    const life = session.until === null ? 0 : session.until - now
    this.renewAt = session.until === null ? null : now + (life > 2 * signInTimes.early ? life - signInTimes.early : life / 2)
    return true
  }

  // Whose sign-in it is, before the page shows anything of theirs.
  private async identify(): Promise<void> {
    const { credential } = this.host
    if (credential.held.user === null) {
      const token = await this.accessToken().catch(() => null)
      const answer = token === null ? null : await this.ask('GET', '/api/session', { headers: bearer(token) }).catch(() => null)
      const id = answer?.status === 200 ? (answer.json?.['user'] as { id?: unknown } | null)?.id : undefined
      if (typeof id === 'string' && id !== '')
        try {
          // The same person can come back as another device.
          credential.change({ user: id, ...(credential.held.former === id ? { former: null } : {}) })
        } catch (error) {
          this.host.log('could not write who is signed in', error)
        }
    }
    await this.clearsFormer()
  }

  // ---- The end of a sign-in

  // Nothing is open that makes the stored credential useless. Else that must not
  // be tried: its refusal would look like the end.
  private async settled(): Promise<boolean> {
    const open = this.lost
    if (!open) return true
    const late = this.now() >= open.until
    if (late && !open.given) this.lost = null
    else await this.close(open)
    if (late && this.lost && open.given && !this.isOurs(open.given.device)) {
      // Not to be kept, it seems.
      this.lost = null
      if (this.attempt === open.of) this.attempt = null
      this.host.endings.add(this.host.server.origin, { value: open.given.tokens.refresh })
    }
    return this.lost === null
  }

  // Of the device that is signed in, new tokens are the only ones still good.
  private isOurs = (device: string): boolean => this.host.credential.held.refresh !== null && this.host.credential.held.device === device

  // Has the server end the attempt, and stores what it gives before anything else.
  // null: that is done; else what the page is told. The server says the same again
  // within a minute, so an answer that was lost is asked for again.
  private async close(closing: Closing): Promise<Finished | null> {
    const { credential, server, jar, log } = this.host
    if (!closing.given) {
      // The server makes a device with its answer: not for one that could not be
      // kept. (A file that cannot be read is set aside only once there is one.)
      if (!closing.asked && credential.isRead)
        try {
          credential.change({})
        } catch (error) {
          log('could not write the sign-in of this device', error)
          return failed()
        }
      closing.asked = true
      const headers = { [secretHeader]: closing.of.secret, cookie: `${jar.name}=${closing.session}`, origin: server.origin }
      // Anything but these is of something on the way, or will be another one later.
      const ask = async () => {
        const answer = await this.ask('POST', '/api/app/signin/finish', { headers, json: {} }).catch(() => null)
        return answer && (givenOf(answer) || codeOf(answer)) ? answer : null
      }
      const answer = (await ask()) ?? (await ask())
      this.lost = answer ? null : closing
      if (!answer) return failed()
      closing.given = givenOf(answer)
      if (!closing.given) {
        const code = codeOf(answer)
        const needs = word(answer, 'needs')
        if (answer.status !== 409 || code !== 'signin_unfinished' || !needs) return failed(code === 'forbidden' ? 'different_account' : code)
        // Only what is named: the rest is not for the page.
        const named = (['layer', 'termsUrl', 'privacyUrl', 'version'] as const).flatMap((name) => {
          const value = word(answer, name)
          return value === null ? [] : [[name, value]]
        })
        return { needs, ...Object.fromEntries(named) }
      }
    }
    return this.adopt(closing, closing.given)
  }

  private adopt(closing: Closing, { device, tokens }: NonNullable<Closing['given']>): Finished | null {
    const { credential, endings, server, log } = this.host
    const wanted = this.attempt === closing.of
    const same = this.isOurs(device)
    if (!wanted && !same) {
      this.lost = null
      endings.add(server.origin, { value: tokens.refresh })
      return failed('signin_expired')
    }
    const before = credential.held
    const own = closing.of.own
    try {
      this.replace(
        // The server gives one id to one person only.
        { device, refresh: { value: tokens.refresh }, ended: null, ...(before.device === device ? {} : { user: null, former: before.user ?? (before.refresh || !credential.isRead ? '' : before.former) }) },
        own === null ? [] : [{ cookie: this.host.jar.name, value: own }],
        same,
      )
    } catch (error) {
      log('could not write the sign-in of this device', error)
      this.lost = closing
      return failed()
    }
    this.lost = this.unknown = null
    this.shut = this.anew = false
    this.take(tokens)
    if (wanted) {
      // The session the page still has is over at the server. It is not in a
      // sign-in any more, and the next renewal gives it another.
      closing.of.adopted = true
      this.entered = null
      this.renewAt = 0
    }
    return null
  }

  // Another sign-in, or none, in the place of the one before, which is then to be
  // ended at the server; same: it is the same device's, and has ended by itself.
  // All of it is one step on the disk.
  private replace(next: Partial<Credential['held']>, more: Ending[], same = false): void {
    const { credential } = this.host
    const { refresh, replaced } = credential.held
    credential.change({ ...next, replaced: [...replaced, ...(refresh && !same ? [refresh] : []), ...more] })
    this.passOn()
  }

  private passOn(): void {
    const { credential, endings, server, log } = this.host
    const { replaced } = credential.held
    if (replaced.length === 0) return
    const noted = replaced.map((one) => endings.add(server.origin, one)).every(Boolean)
    // Told again at the next start when it cannot be noted.
    if (!noted) return
    try {
      credential.change({ replaced: [] })
    } catch (error) {
      log('could not write the sign-in of this device', error)
    }
  }
}
