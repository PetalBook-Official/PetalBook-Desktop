// A sign-in through a provider or an organization, in the system's own browser
// (RFC 8252; Core's native-sign-in.md §4.3 and §12, apps.md §7.2). The browser is
// opened at the server's address for it, made here, and comes back to loopback.ts,
// which also is what it is told to open.
// There is one at a time, for all windows.
import { createHash, randomBytes } from 'node:crypto'
import type { BrowserWindow } from 'electron'
import type { AppSignIn, AskedFor, External, Server, Way } from './appSignIn.ts'
import type { Clock } from './engine.ts'
import { type Back, listenOnce, type Loopback } from './loopback.ts'
import type { Lang } from './strings.ts'

// open: by when the browser is asked for. back: how long the server lets a provider
// take.
export const providerTimes = { open: 5_000, back: 600_000 }

// The page that waits for the answer.
export interface AskingPage {
  // Its window.
  of: object
  // Its window comes to the front.
  front(): void
  // tell is called when it waits no more. Returns what ends that.
  gone(tell: () => void): () => void
}

export interface ProviderHost {
  origin: string
  // The server may be without https: in a development build, and in a trial on this computer.
  mayBePlain: boolean
  lang: Lang
  signIn: Pick<AppSignIn, 'asks' | 'redeem' | 'ends' | 'givesUp'>
  ask: Server['ask']
  // The system's browser. Rejects when there is none.
  open(url: string): Promise<void>
  log(what: string, error: unknown): void
  clock?: Clock
}

interface Trip {
  way: Way
  page: AskingPage
  isOver: boolean
  // Of what the browser was opened for.
  asked: AskedFor | null
  loopback: Loopback | null
  // The browser came back: the listener ends by itself.
  isBack: boolean
  limit: unknown
  stay: () => void
  answer(external: External): void
}

const canceled: External = { result: 'canceled' }
const failed = (code?: string): External => ({ result: 'failed', ...(code ? { code } : {}) })
const random = () => randomBytes(32).toString('base64url')
const real: Clock = { setTimeout: (run, ms) => setTimeout(run, ms).unref(), clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout) }

export class ProviderSignIn {
  private readonly host: ProviderHost
  private readonly clock: Clock
  private trip: Trip | null = null

  constructor(host: ProviderHost) {
    this.host = host
    this.clock = host.clock ?? real
  }

  // A new one ends the one before.
  begin(way: Way, page: AskingPage): Promise<External> {
    this.stop()
    return new Promise((answer) => {
      const trip: Trip = { way, page, isOver: false, asked: null, loopback: null, isBack: false, limit: undefined, stay: () => {}, answer }
      this.trip = trip
      trip.stay = page.gone(() => this.givesUp(trip, canceled))
      trip.limit = this.clock.setTimeout(() => this.end(trip, failed()), providerTimes.open)
      this.go(trip).catch((error: unknown) => {
        this.host.log('could not begin a sign-in in the browser', error)
        this.end(trip, failed())
      })
    })
  }

  // Nobody waits any more: the person signs out, or the app ends. of: only when it is
  // this window's, where the person has chosen something else.
  stop(of?: object): void {
    if (this.trip && (!of || this.trip.page.of === of)) this.givesUp(this.trip, canceled)
  }

  private async go(trip: Trip): Promise<void> {
    const { origin, mayBePlain, lang, signIn, open, log } = this.host
    if (!origin.startsWith('https://') && !mayBePlain) throw new Error('the server is without https')
    const why = await this.isMissing()
    if (trip.isOver) return
    if (why) return this.end(trip, why)
    const asked = await signIn.asks(trip.way)
    if (trip.isOver) return
    if ('result' in asked) return this.end(trip, asked)

    const [state, verifier] = [random(), random()]
    const loopback = await listenOnce({ state, issuer: origin, lang, back: (back) => void this.back(trip, asked, verifier, loopback.redirect, back), twice: () => this.twice(trip, asked) })
    if (trip.isOver) return loopback.close()
    trip.loopback = loopback
    trip.asked = asked
    const { provider, address, invite } = trip.way
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: `${origin}/oauth/clients/desktop`,
      redirect_uri: loopback.redirect,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource: `${origin}/api/app`,
      state,
      attempt: asked.attempt.name,
      provider,
      ...(address ? { login_hint: address } : {}),
      ...(invite ? { invite } : {}),
    })
    this.clock.clearTimeout(trip.limit)
    trip.limit = this.clock.setTimeout(() => this.givesUp(trip, failed('expired')), providerTimes.back)
    try {
      await open(loopback.start(`${origin}/oauth/authorize?${query}`))
    } catch {
      // The system's words may hold the address.
      if (trip.isOver || trip.isBack) return
      log('could not open the browser', 'the system refused')
      this.givesUp(trip, failed())
    }
  }

  // Whether the server is there and lets a desktop sign in this way: one that does not
  // would say so in the browser alone, and nobody would come back.
  private async isMissing(): Promise<External | null> {
    const { origin, ask } = this.host
    const path = '/oauth/clients/desktop'
    const answer = await ask('GET', path, { signal: AbortSignal.timeout(providerTimes.open) }).catch(() => null)
    if (answer?.status === 404) return failed('provider_unavailable')
    return answer?.status === 200 && answer.json?.['client_id'] === `${origin}${path}` ? null : failed()
  }

  private async back(trip: Trip, asked: AskedFor, verifier: string, redirect: string, back: Back): Promise<void> {
    if (trip.isOver) return
    const { signIn, log } = this.host
    trip.isBack = true
    this.clock.clearTimeout(trip.limit)
    trip.page.front()
    if ('error' in back) {
      if (back.error === 'expired') signIn.givesUp(asked, true)
      // The person said no there.
      return this.end(trip, back.error === 'access_denied' ? canceled : failed(back.error))
    }
    try {
      this.end(trip, await signIn.redeem(asked, back.code, verifier, redirect, () => trip.isOver))
    } catch (error) {
      log('could not end a sign-in in the browser', error)
      this.end(trip, failed())
    }
  }

  // Nobody can tell who was first, so what was begun there is over for both, also at the
  // server, and the next way in begins another.
  private twice(trip: Trip, asked: AskedFor): void {
    if (trip.isOver) return
    const { signIn, log } = this.host
    log('a sign-in in the browser was ended', 'its address was opened twice')
    signIn.givesUp(asked, true)
    void signIn.ends(asked)
    trip.page.front()
    // Its listener has a page to show, and then ends by itself.
    trip.isBack = true
    this.end(trip, failed('expired'))
  }

  private givesUp(trip: Trip, answer: External): void {
    if (trip.isOver) return
    const { signIn } = this.host
    if (trip.asked) {
      signIn.givesUp(trip.asked)
      void signIn.ends(trip.asked)
    }
    this.end(trip, answer)
  }

  private end(trip: Trip, answer: External): void {
    if (trip.isOver) return
    trip.isOver = true
    if (this.trip === trip) this.trip = null
    this.clock.clearTimeout(trip.limit)
    trip.stay()
    if (!trip.isBack) trip.loopback?.close()
    trip.answer(answer)
  }
}

// A window's page, until the window goes or shows another.
export function pageIn(window: BrowserWindow, front: () => void): AskingPage {
  const contents = window.webContents
  return {
    of: window,
    front: () => void (window.isDestroyed() || front()),
    gone(tell) {
      contents.once('destroyed', tell)
      contents.once('did-navigate', tell)
      contents.once('render-process-gone', tell)
      return () => {
        contents.off('destroyed', tell)
        contents.off('did-navigate', tell)
        contents.off('render-process-gone', tell)
      }
    },
  }
}

// ---- What the page says (null: it is not as it has to be)

const slug = /^[a-z0-9][a-z0-9-]{0,62}$/
const limits = { address: 320, invite: 512, link: 512 }

function named(payload: unknown): Record<string, unknown> & { provider: string } | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const { provider } = payload as { provider?: unknown }
  return typeof provider === 'string' && slug.test(provider) ? { ...payload, provider } : null
}

// Members that are not known here are left out: a newer page may have them (`native`
// is one, of iOS).
export function givenExternal(payload: unknown): Way | null {
  const given = named(payload)
  if (!given) return null
  const way: Way = { provider: given.provider }
  for (const name of ['address', 'invite', 'link'] as const) {
    const value = given[name]
    if (value === undefined || (name === 'address' && value === '')) continue
    // eslint-disable-next-line no-control-regex
    if (typeof value !== 'string' || value === '' || value.length > limits[name] || /[\u0000-\u001f\u007f]/.test(value)) return null
    way[name] = value
  }
  return way
}

export function givenAgain(payload: unknown): Way | null {
  const given = named(payload)
  if (!given) return null
  const { provider, tenant } = given
  if (tenant === undefined) return { provider, again: true }
  return typeof tenant === 'string' && slug.test(tenant) ? { provider, tenant, again: true } : null
}
