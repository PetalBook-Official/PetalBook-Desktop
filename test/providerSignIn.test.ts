import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import type { AskedFor, External, Way } from '../src/main/appSignIn.ts'
import { type AskingPage, givenAgain, givenExternal, providerTimes, ProviderSignIn } from '../src/main/providerSignIn.ts'
import { ManualClock } from './clock.ts'
import { visit } from './visit.ts'

const origin = 'https://server.example'
const until = async (what: () => boolean, message: string) => {
  for (let i = 0; i < 200; i++) {
    if (what()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`never happened: ${message}`)
}

function trial(t: TestContext, more: { origin?: string; mayBePlain?: boolean } = {}) {
  const at = more.origin ?? origin
  const clock = new ManualClock()
  const state = {
    // What the server says of a sign-in from a desktop.
    client: { status: 200, json: { client_id: `${at}/oauth/clients/desktop` } as Record<string, unknown> | null } as { status: number; json: Record<string, unknown> | null } | null,
    refuses: null as External | null,
    browser: null as null | (() => Promise<void>),
    hold: null as null | Promise<void>,
    result: { result: 'signedIn' } as External,
  }
  // What the browser was asked to open, and where it went from there.
  const started: string[] = []
  const opened: URL[] = []
  const redeemed: { asked: AskedFor; code: string; verifier: string; redirect: string; isOver: boolean }[] = []
  const ended: AskedFor[] = []
  const gaveUp: [AskedFor, boolean][] = []
  const ways: Way[] = []
  const said: string[] = []
  let count = 0
  const provider = new ProviderSignIn({
    origin: at,
    mayBePlain: more.mayBePlain ?? false,
    lang: 'en',
    clock,
    signIn: {
      async asks(way) {
        ways.push(way)
        return state.refuses ?? { way, session: null, attempt: { name: `attempt-${++count}`, secret: `pbs_${count}` } as AskedFor['attempt'] }
      },
      async redeem(asked, code, verifier, redirect, isOver) {
        if (state.hold) await state.hold
        redeemed.push({ asked, code, verifier, redirect, isOver: isOver() })
        return isOver() ? { result: 'canceled' } : state.result
      },
      ends: async (asked) => void ended.push(asked),
      givesUp: (asked, evenEntered = false) => void gaveUp.push([asked, evenEntered]),
    },
    async ask(method, path) {
      assert.deepEqual([method, path], ['GET', '/oauth/clients/desktop'])
      if (!state.client) throw new Error('no network')
      return { ...state.client, cookies: [] }
    },
    async open(url) {
      started.push(url)
      await state.browser?.()
      const { status, location } = await visit(url)
      assert.equal(status, 302)
      opened.push(new URL(location!))
    },
    log: (what, error) => said.push(`${what}: ${String(error)}`),
  })
  t.after(() => provider.stop())
  const page = () => {
    const p = { fronts: 0, leaves: 0, gone: () => {}, page: null as unknown as AskingPage }
    p.page = {
      of: p,
      front: () => void p.fronts++,
      gone(tell) {
        p.gone = tell
        return () => void p.leaves++
      },
    }
    return p
  }
  // What the browser does at the end, with more or other members.
  const back = (n: number, over: Record<string, string> = {}, given: Record<string, string> = { code: 'the-code' }) => {
    const { searchParams } = opened[n]!
    return fetch(`${searchParams.get('redirect_uri')}?${new URLSearchParams({ ...given, state: searchParams.get('state')!, iss: at, ...over })}`)
  }
  const begun = async (way: Way = { provider: 'acme' }) => {
    const n = opened.length
    const p = page()
    const answer = provider.begin(way, p.page)
    await until(() => opened.length > n, 'the browser')
    return { answer, n, ...p, p }
  }
  return { provider, state, clock, started, opened, redeemed, ended, gaveUp, ways, said, page, back, begun }
}

test('the browser opens at the server’s own address, and its answer signs in and brings the app to the front', async (t) => {
  const { started, opened, redeemed, ended, back, begun, said, clock } = trial(t)
  const { answer, p } = await begun({ provider: 'acme-sso', address: 'ada+x@acme.example', invite: 'tok&attempt=other' })
  const url = opened[0]!
  assert.equal(url.origin + url.pathname, `${origin}/oauth/authorize`)
  const { code_challenge: challenge, state, redirect_uri: redirect, ...rest } = Object.fromEntries(url.searchParams) as Record<string, string>
  assert.deepEqual(rest, {
    response_type: 'code', client_id: `${origin}/oauth/clients/desktop`, code_challenge_method: 'S256', resource: `${origin}/api/app`,
    attempt: 'attempt-1', provider: 'acme-sso', login_hint: 'ada+x@acme.example', invite: 'tok&attempt=other',
  })
  assert.match(redirect!, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  assert.match(state!, /^[\w-]{43}$/)
  assert.equal(/pbs_/.test(url.href), false, 'the secret is in the address')
  // Other users of the computer can read what a program is started with.
  assert.equal(started.length, 1)
  assert.match(started[0]!, /^http:\/\/127\.0\.0\.1:\d+\/start\/[\w-]{43}$/)
  assert.equal(new URL(started[0]!).port, new URL(redirect!).port)
  assert.equal([...url.searchParams.values()].some((value) => started[0]!.includes(value)), false)
  const shown = await back(0)
  assert.equal(shown.status, 200)
  assert.equal(new URL(shown.url).search, '')
  assert.match(await shown.text(), /return to PetalBook/)
  assert.deepEqual(await answer, { result: 'signedIn' })
  assert.equal(p.fronts, 1)
  assert.equal(p.leaves, 1)
  assert.equal(redeemed.length, 1)
  assert.equal(redeemed[0]!.code, 'the-code')
  assert.equal(createHash('sha256').update(redeemed[0]!.verifier).digest('base64url'), challenge)
  assert.equal(url.href.includes(redeemed[0]!.verifier), false)
  assert.equal(redeemed[0]!.redirect, redirect)
  assert.deepEqual(ended, [])
  assert.deepEqual(clock.pending(), [])
  assert.deepEqual(said, [])
  await assert.rejects(back(0), 'it still listens')
})

test('every attempt has a state, a verifier and a port of its own; a second ends the first, whose answer comes to nothing', async (t) => {
  const { opened, redeemed, gaveUp, back, begun } = trial(t)
  const one = await begun()
  const two = await begun({ provider: 'other' })
  assert.deepEqual(await one.answer, { result: 'canceled' })
  assert.equal(gaveUp.length, 1)
  for (const name of ['state', 'code_challenge', 'redirect_uri']) assert.notEqual(opened[0]!.searchParams.get(name), opened[1]!.searchParams.get(name), name)
  await assert.rejects(back(0), 'the first still listens')
  // The answer of the first at the address of the second.
  const port = opened[1]!.searchParams.get('redirect_uri')!
  assert.equal((await fetch(`${port}?${new URLSearchParams({ code: 'c', state: opened[0]!.searchParams.get('state')!, iss: origin })}`)).status, 400)
  assert.equal(redeemed.length, 0)
  await back(1)
  assert.deepEqual(await two.answer, { result: 'signedIn' })
  assert.equal(redeemed.length, 1)
  assert.equal(redeemed[0]!.asked.attempt.name, 'attempt-2')
  assert.deepEqual([one.p.fronts, two.p.fronts], [0, 1])
})

test('two that begin at once: one browser', async (t) => {
  const { provider, opened, page, gaveUp } = trial(t)
  const [a, b] = [page(), page()]
  const first = provider.begin({ provider: 'a' }, a.page)
  void provider.begin({ provider: 'b' }, b.page)
  assert.deepEqual(await first, { result: 'canceled' })
  await until(() => opened.length > 0, 'the browser')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(opened.map((url) => url.searchParams.get('provider')), ['b'])
  // The second goes on with what the first began.
  assert.deepEqual(gaveUp, [])
})

test('an answer that comes twice counts once', async (t) => {
  const { state, redeemed, back, begun } = trial(t)
  let go = () => {}
  state.hold = new Promise((resolve) => (go = resolve))
  const { answer, p } = await begun()
  // The one that is later may find nobody any more.
  await Promise.allSettled([back(0), back(0, { code: 'another' })])
  go()
  assert.deepEqual(await answer, { result: 'signedIn' })
  assert.equal(redeemed.length, 1)
  assert.equal(p.fronts, 1)
})

test('the address is opened twice: whoever was first cannot finish, here and at the server, and the next try is another', async (t) => {
  const { started, redeemed, ended, gaveUp, back, begun, said, clock } = trial(t)
  const { answer, p } = await begun({ provider: 'acme', link: 'ticket' })
  const second = await visit(started[0]!)
  assert.equal(second.status, 400)
  assert.deepEqual(await answer, { result: 'failed', code: 'expired' })
  assert.equal(p.fronts, 1)
  assert.deepEqual(ended.map((one) => one.attempt.name), ['attempt-1'])
  assert.deepEqual(gaveUp.map(([asked, even]) => [asked.attempt.name, even]), [['attempt-1', true]])
  await assert.rejects(back(0, { code: 'another person’s' }))
  assert.deepEqual([redeemed, clock.pending()], [[], []])
  assert.equal(/state=|https?:|attempt-|start\//.test(said.join()), false)
  const next = await begun()
  await back(next.n)
  assert.deepEqual(await next.answer, { result: 'signedIn' })
  assert.equal(redeemed[0]!.asked.attempt.name, 'attempt-2')
})

test('the browser is closed or left: it waits ten minutes, says so, and an answer after that finds nobody', async (t) => {
  const { clock, gaveUp, ended, back, begun } = trial(t)
  const { answer } = await begun()
  assert.deepEqual(clock.pending(), [providerTimes.back])
  assert.equal(providerTimes.back, 600_000)
  clock.advance(providerTimes.back)
  assert.deepEqual(await answer, { result: 'failed', code: 'expired' })
  assert.equal(gaveUp.length, 1)
  assert.deepEqual(ended.map((one) => one.attempt.name), ['attempt-1'], 'the server is not told')
  await assert.rejects(back(0))
})

test('the window that asked is closed or shows another page, or the app is quit or signed out: nobody waits any more', async (t) => {
  const { provider, state, redeemed, gaveUp, ended, back, begun } = trial(t)
  const one = await begun()
  one.p.gone()
  assert.deepEqual(await one.answer, { result: 'canceled' })
  await assert.rejects(back(0))
  const two = await begun()
  provider.stop()
  provider.stop()
  assert.deepEqual(await two.answer, { result: 'canceled' })
  await assert.rejects(back(1))
  assert.equal(gaveUp.length, 2)
  assert.deepEqual(ended.map((one) => one.attempt.name), ['attempt-1', 'attempt-2'])
  // While the code is on its way.
  let go = () => {}
  state.hold = new Promise((resolve) => (go = resolve))
  const three = await begun()
  await back(2)
  provider.stop()
  go()
  assert.deepEqual(await three.answer, { result: 'canceled' })
  await until(() => redeemed.length === 1, 'the code')
  assert.equal(redeemed[0]!.isOver, true)
})

test('the person goes on without an account: that ends the sign-in of this window, and no other’s', async (t) => {
  const { provider, ended, gaveUp, back, begun } = trial(t)
  const one = await begun()
  provider.stop({})
  assert.equal(gaveUp.length, 0)
  provider.stop(one.p)
  assert.deepEqual(await one.answer, { result: 'canceled' })
  assert.deepEqual([gaveUp.length, ended.length], [1, 1])
  await assert.rejects(back(0), 'it still listens')
  provider.stop(one.p)
  assert.equal(ended.length, 1)
})

test('no browser: said at once, and nothing of the address in the log', async (t) => {
  const { provider, state, said, started, page } = trial(t)
  state.browser = async () => {
    throw new Error(`Failed to open: ${started[0]!}`)
  }
  assert.deepEqual(await provider.begin({ provider: 'acme' }, page().page), { result: 'failed' })
  await assert.rejects(visit(started[0]!))
  assert.equal(said.length, 1)
  assert.equal(/state=|https?:|attempt|start\//.test(said[0]!), false)
})

test('no network, a server without this for desktops, one that says something else, one that does not answer: no browser', async (t) => {
  const { provider, state, clock, opened, ways, page } = trial(t)
  const begin = () => provider.begin({ provider: 'acme', link: 'ticket' }, page().page)
  state.client = null
  assert.deepEqual(await begin(), { result: 'failed' })
  state.client = { status: 404, json: { error: 'not_found' } }
  assert.deepEqual(await begin(), { result: 'failed', code: 'provider_unavailable' })
  for (const client of [{ status: 502, json: null }, { status: 200, json: null }, { status: 200, json: { client_id: 'https://other.example/oauth/clients/desktop' } }]) {
    state.client = client
    assert.deepEqual(await begin(), { result: 'failed' })
  }
  assert.deepEqual(ways, [], 'the ticket was used for nothing')
  state.client = { status: 200, json: { client_id: `${origin}/oauth/clients/desktop` } }
  state.refuses = { result: 'failed', code: 'app_refused' }
  assert.deepEqual(await begin(), { result: 'failed', code: 'app_refused' })
  state.refuses = null
  const slow = begin()
  clock.advance(providerTimes.open)
  assert.deepEqual(await slow, { result: 'failed' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(opened, [])
})

test('the server’s refusal comes to the page by its name; one that the person made there is none', async (t) => {
  const { state, gaveUp, back, begun } = trial(t)
  for (const [error, answer] of [['idp_error', { result: 'failed', code: 'idp_error' }], ['expired', { result: 'failed', code: 'expired' }], ['access_denied', { result: 'canceled' }], ['<b>', { result: 'failed' }]] as const) {
    const one = await begun()
    await back(one.n, { error }, {})
    assert.deepEqual(await one.answer, answer)
    assert.equal(one.p.fronts, 1)
  }
  // The server knows only the second no more.
  assert.deepEqual(gaveUp.map(([asked, even]) => [asked.attempt.name, even]), [['attempt-2', true]])
  state.result = { result: 'failed', code: 'not_allowed' }
  const last = await begun()
  await back(last.n)
  assert.deepEqual(await last.answer, { result: 'failed', code: 'not_allowed' })
})

test('plain http is for development and trials alone', async (t) => {
  const http = 'http://127.0.0.1:8090'
  const strict = trial(t, { origin: http })
  assert.deepEqual(await strict.provider.begin({ provider: 'acme' }, strict.page().page), { result: 'failed' })
  assert.deepEqual(strict.opened, [])
  const dev = trial(t, { origin: http, mayBePlain: true })
  await dev.begun()
  assert.equal(dev.opened[0]!.origin, http)
})

test('what the page may say: names, and never an address to open', () => {
  assert.deepEqual(givenExternal({ provider: 'acme-1', address: 'a@b.example', invite: 'i', link: 'l' }), { provider: 'acme-1', address: 'a@b.example', invite: 'i', link: 'l' })
  // Of a newer page, and Apple's own sheet, which is of iOS.
  assert.deepEqual(givenExternal({ provider: 'apple', native: 'apple', url: 'https://evil.example', redirect_uri: 'x', tenant: 't' }), { provider: 'apple' })
  assert.deepEqual(givenAgain({ provider: 'acme', tenant: 'globex', link: 'l', address: 'a' }), { provider: 'acme', tenant: 'globex', again: true })
  assert.deepEqual(givenAgain({ provider: 'acme' }), { provider: 'acme', again: true })
  const bad = [undefined, null, 'acme', [], {}, { provider: '' }, { provider: 1 }, { provider: 'Acme' }, { provider: 'a/b' }, { provider: 'https://evil.example' }, { provider: 'a'.repeat(64) }, { provider: 'a\n' }]
  for (const one of bad) for (const read of [givenExternal, givenAgain]) assert.equal(read(one), null, JSON.stringify(one))
  for (const more of [{ address: 1 }, { address: 'a'.repeat(321) }, { address: 'a\nb' }, { invite: {} }, { invite: 'x'.repeat(513) }, { link: '' }, { link: ['l'] }]) assert.equal(givenExternal({ provider: 'acme', ...more }), null, JSON.stringify(more))
  assert.equal(givenAgain({ provider: 'acme', tenant: '../x' }), null)
})
