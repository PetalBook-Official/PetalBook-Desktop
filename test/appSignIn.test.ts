import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { type Answer, AppSignIn, type AskedFor, type Jar, type PageSession, secretHeader, type Server, signInTimes } from '../src/main/appSignIn.ts'
import { Credential } from '../src/main/credential.ts'
import { type Ended, Endings, Shut } from '../src/main/signOut.ts'
import { ManualClock } from './clock.ts'

const origin = 'https://server.example'
const name = '__Host-petalbook_session'
const settled = () => new Promise((resolve) => setImmediate(resolve))

// The server's rules, as far as docs/api.md says them of an app.
function appServer() {
  const s = {
    plain: false,
    away: false,
    // The answers to these paths are lost once.
    lose: [] as string[],
    needs: null as null | Record<string, unknown>,
    refuse: null as null | [number, Record<string, unknown>],
    asked: [] as string[],
    bodies: [] as unknown[],
    count: 0,
    attempts: new Map<string, { device: string | null; user: string | null; session: string | null; given?: object; proves?: boolean; same?: string }>(),
    // The codes of the browser, each good once and for one attempt.
    codes: new Map<string, { secret: string; user: string; verifier: string; redirect: string; why?: string }>(),
    // Each device's refresh tokens, the newest last.
    devices: new Map<string, { user: string; tokens: string[]; access: string; ended?: Record<string, unknown> }>(),
    sessions: new Set<string>(),
    now: 1_000_000,
    hold: null as null | Promise<void>,
  }
  const answer = (status: number, json: Record<string, unknown> | null = null, cookies: string[] = []): Answer => ({ status, json, cookies })
  const tokens = (id: string) => {
    const d = s.devices.get(id)!
    d.access = `pba_${++s.count}`
    d.tokens.push(`pbr_${s.count}`)
    return { access_token: d.access, refresh_token: d.tokens.at(-1), expires_in: 3_600, token_type: 'Bearer' }
  }
  const cookie = (id: string) => (s.sessions.add(id), [`${name}=${id}; Path=/; Max-Age=86400; HttpOnly; Secure; SameSite=Lax`])
  const reply = (path: string, headers: Record<string, string>, body: Record<string, unknown>): Answer => {
    const by = [...s.devices.values()].find((d) => headers['authorization'] === `Bearer ${d.access}` && !d.ended)
    if (path === '/api/app/signin') {
      if (s.plain) return answer(404, { error: 'not_found' })
      if (s.refuse) return answer(...s.refuse)
      if (headers['authorization'] && !by) return answer(401, { error: 'token_expired' })
      if (body['tenant'] === 'elsewhere') return answer(404, { error: 'not_found' })
      const secret = `pbs_${++s.count}`
      s.attempts.set(secret, { device: (body['device'] as string | undefined) ?? null, user: null, session: null, proves: Boolean(body['tenant'] ?? body['link']), ...(by ? { same: by.user } : {}) })
      return answer(200, { secret, attempt: `a_${s.count}`, expires: 'x' })
    }
    if (path === '/api/app/signin/code') {
      const [secret, code] = [headers[secretHeader] ?? '', s.codes.get(body['code'] as string)]
      const attempt = s.attempts.get(secret)
      s.codes.delete(body['code'] as string)
      if (!attempt || code?.secret !== secret || code.verifier !== body['verifier'] || code.redirect !== body['redirect_uri']) return answer(409, { error: 'signin_expired' })
      if (code.why) return answer(409, { error: 'signin_failed', code: code.why })
      if (attempt.same && attempt.same !== code.user) return answer(409, { error: 'signin_failed', code: 'different_account' })
      if (attempt.proves) return answer(204)
      attempt.user = code.user
      return answer(204, null, cookie((attempt.session = `half_${++s.count}`)))
    }
    if (path === '/api/app/signin/finish') {
      const attempt = s.attempts.get(headers[secretHeader] ?? '')
      if (!attempt || headers['cookie'] !== `${name}=${attempt.session}` || headers['origin'] !== origin) return answer(409, { error: 'signin_expired' })
      if (s.needs) return answer(409, { error: 'signin_unfinished', ...s.needs })
      if (attempt.given) return answer(200, attempt.given as Record<string, unknown>)
      const known = attempt.device && s.devices.get(attempt.device)?.user === attempt.user ? attempt.device : `dev_${++s.count}`
      s.devices.set(known, { user: attempt.user!, tokens: [], access: '' })
      attempt.given = { device: { id: known, name: 'PC' }, ...tokens(known) }
      s.sessions.delete(attempt.session!)
      return answer(200, attempt.given as Record<string, unknown>, [`${name}=; Path=/; Max-Age=0`])
    }
    if (path === '/oauth/token') {
      const [id, d] = [...s.devices].find(([, one]) => one.tokens.includes(body['refresh_token'] as string)) ?? []
      if (!id || !d) return answer(400, { error: 'invalid_grant' })
      if (d.ended) return answer(400, { error: 'invalid_grant', ...d.ended })
      // The one before is good until the newest is used.
      const at = d.tokens.indexOf(body['refresh_token'] as string)
      if (at < d.tokens.length - 2) return ((d.ended = { petalbook_reason: 'reuse_detected' }), answer(400, { error: 'invalid_grant', ...d.ended }))
      d.tokens = [d.tokens[at]!]
      return answer(200, tokens(id))
    }
    if (path === '/api/app/session') return by ? answer(204, null, cookie(`own_${++s.count}`)) : answer(401, { error: 'token_expired' })
    if (path === '/api/session') return by ? answer(200, { user: { id: by.user } }) : answer(401, { error: 'token_expired' })
    if (path === '/api/logout') return answer(200, { idpLogout: '' })
    return answer(404, { error: 'not_found' })
  }
  const server: Server = {
    origin,
    async ask(_method, path, { headers = {}, json, form, signal }) {
      s.asked.push(path)
      s.bodies.push(json ?? form)
      if (s.hold) await s.hold
      if (s.away) throw new Error('no network')
      const given = reply(path, headers, (json ?? form ?? {}) as Record<string, unknown>)
      await settled()
      signal.throwIfAborted()
      const lost = s.lose.indexOf(path)
      if (lost >= 0) {
        s.lose.splice(lost, 1)
        throw new Error('lost')
      }
      return given
    },
  }
  return { s, server }
}

function device(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pb-in-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { s, server } = appServer()
  const file = join(dir, 'account.json')
  const said: string[] = []
  const events: (string | null)[] = []
  const told: Ended[] = []
  const state = { // shut: not now; broken: it answers, and does not open this one.
    store: 'open' as 'none' | 'open' | 'shut' | 'broken',
    refuses: false,
    others: 0,
    uncleared: 0,
    // What happens while a cookie is on its way to the store, before and after.
    setting: null as null | ((one: PageSession, when: 'before' | 'after') => void),
    seals: 0, cookie: null as PageSession | null }
  const keys = {
    lock: (value: string) => {
      if (state.refuses) throw new Error('busy')
      return state.store === 'none' ? null : Buffer.from(value).toString('hex')
    },
    unlock: (locked: string) => {
      if (state.store === 'broken') throw new Error('another key')
      if (state.store !== 'open') throw new Shut()
      return Buffer.from(locked, 'hex').toString()
    },
  }
  const log = (what: string, error: unknown) => said.push(`${what}: ${String(error)}`)
  // The app as started anew: the cookies that end with it are gone.
  const run = () => {
    if (state.cookie?.until === null) state.cookie = null
    const jar: Jar = { name, session: async () => state.cookie, set: async (one) => {
      state.setting?.(one, 'before')
      state.cookie = one
      state.setting?.(one, 'after')
    }, remove: async () => void (state.cookie = null) }
    const endings = new Endings({ file: join(dir, 'signed-out.json'), keys, clock: new ManualClock(), now: () => s.now, log, tell: async (one) => (told.push(one), s.away ? 0 : 200) })
    endings.start()
    const credential = new Credential({ file, keys, log })
    const signIn = new AppSignIn({
      server,
      jar,
      credential,
      endings,
      device: { name: 'PC', os: 'linux' },
      changed: (user) => events.push(user),
      another: async () => {
        if (state.uncleared-- > 0) throw new Error('busy')
        state.others++
      },
      seal: () => void state.seals++,
      log,
      now: () => s.now,
    })
    // As the page does it, and the server with the page's requests.
    const enter = (user: string) => {
      const secret = signIn.secret()!
      const session = `half_${++s.count}`
      Object.assign(s.attempts.get(secret)!, { user, session })
      s.sessions.add(session)
      if (signIn.gives(session, secret)) state.cookie = { value: session, until: null }
      return session
    }
    const full = async (user: string) => {
      assert.deepEqual(await signIn.begin(false), { result: 'ok' })
      enter(user)
      return signIn.finish()
    }
    return { signIn, credential, endings, enter, full }
  }
  const disk = (works: boolean) => (works ? rmSync(`${file}.tmp`, { recursive: true, force: true }) : void mkdirSync(join(`${file}.tmp`, 'x'), { recursive: true }))
  const kept = () => (existsSync(file) ? readFileSync(file, 'utf8') : '')
  return { s, state, file, said, events, told, run, disk, kept }
}

const day = 86_400_000

test('a sign-in: the page gets a session of the device, the file the token locked, and nobody a credential', async (t) => {
  const { s, state, file, said, events, run, kept } = device(t)
  const { signIn, credential, full } = run()
  assert.equal(signIn.refuses(), true, 'a session without a device')
  assert.deepEqual(await full('u1'), { result: 'done' })
  assert.match(state.cookie!.value, /^own_/)
  assert.equal(state.cookie!.until, s.now + day)
  assert.deepEqual(events, ['u1'])
  assert.equal(credential.held.user, 'u1')
  assert.equal(signIn.secret(), null)
  assert.equal(/pb[ras]_/.test(kept() + said.join()), false)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)

  // In the next run, a day later, by itself; the server knows the device again.
  s.now += day
  const next = run()
  await next.signIn.check()
  assert.equal(state.cookie!.until, s.now + day)
  assert.deepEqual(await next.signIn.renew(), 'ok')
  assert.equal(s.devices.size, 1)
})

test('what is still missing is said, with no more than its names, and the sign-in goes on', async (t) => {
  const { s, state, run } = device(t)
  const { signIn, enter } = run()
  await signIn.begin(false)
  const half = enter('u1')
  s.needs = { needs: 'terms', layer: 'site', version: '3', termsUrl: '/terms', secret: 'pbs_x' }
  assert.deepEqual(await signIn.finish(), { needs: 'terms', layer: 'site', termsUrl: '/terms', version: '3' })
  assert.equal(state.cookie!.value, half)
  // The page is somebody's who has not finished.
  assert.equal(await signIn.renew(), 'ended')
  assert.equal(state.cookie!.value, half)
  s.needs = null
  assert.deepEqual(await signIn.finish(), { result: 'done' })
})

test('one renewal at a time, whoever asks', async (t) => {
  const { s, run } = device(t)
  const { signIn, full } = run()
  await full('u1')
  s.now += 2 * 3_600_000
  s.asked.length = 0
  assert.deepEqual(await Promise.all([signIn.renew(), signIn.renew(), signIn.token(), signIn.check()]), ['ok', 'ok', s.devices.values().next().value!.access, undefined])
  assert.equal(s.asked.filter((path) => path === '/oauth/token').length, 1)
})

test('ended between the renewal and the file: the token before it still signs in', async (t) => {
  const { s, said, run, disk } = device(t)
  const first = run()
  await first.full('u1')
  s.now += day
  // The server has answered, and the new token does not get to the disk.
  disk(false)
  assert.equal(await first.signIn.renew(), 'offline')
  assert.equal(await first.signIn.renew(), 'offline', 'the new one is not used')
  disk(true)
  assert.equal(await run().signIn.renew(), 'ok')
  // Or the answer is lost on the way.
  s.now += day
  s.lose.push('/oauth/token')
  assert.equal(await run().signIn.renew(), 'offline')
  assert.equal(await run().signIn.renew(), 'ok')
  assert.equal(said.join().includes('pbr_'), false)
})

test('nobody is signed out without the server’s word', async (t) => {
  const { s, state, events, run } = device(t)
  await run().full('u1')
  events.length = 0
  s.now += day
  s.away = true
  const { signIn, credential } = run()
  const before = state.cookie
  assert.equal(await signIn.renew(), 'offline')
  assert.equal(await signIn.token(), null)
  assert.deepEqual(state.cookie, before)
  assert.notEqual(credential.held.refresh, null)
  s.away = false
  assert.equal(await signIn.renew(), 'ok')
  assert.deepEqual(events, [])
})

test('the server ended the device: said once, with its reason for the engine, and the person stays known', async (t) => {
  const { s, events, run } = device(t)
  await run().full('u1')
  const d = s.devices.values().next().value!
  s.now += day
  // The account may be let in again: the token stays.
  d.ended = { petalbook_reason: 'account_disabled' }
  assert.equal(await run().signIn.renew(), 'ended')
  delete d.ended
  assert.equal(await run().signIn.renew(), 'ok')
  s.now += day
  events.length = 0
  d.ended = { petalbook_reason: 'device_wipe', copies: 'remove', remove: ['s1'] }
  const { signIn, credential } = run()
  assert.equal(await signIn.renew(), 'ended')
  assert.equal(await signIn.renew(), 'ended')
  assert.deepEqual(events, [null])
  assert.deepEqual(run().credential.held, { device: credential.held.device, user: 'u1', refresh: null, ended: { reason: 'device_wipe', copies: 'remove', remove: ['s1'] }, former: null, replaced: [], copies: [], givenUp: [], leaving: null })
})

test('the answer to the end of a sign-in is lost: asked for again, and never two devices', async (t) => {
  const { s, state, run } = device(t)
  const { signIn, enter } = run()
  await signIn.begin(false)
  enter('u1')
  const path = '/api/app/signin/finish'
  s.lose.push(path)
  assert.deepEqual(await signIn.finish(), { result: 'done' })
  assert.equal(s.devices.size, 1)
  await signIn.begin(false)
  enter('u1')
  s.lose.push(path, path)
  assert.deepEqual(await signIn.finish(), { result: 'failed' })
  // The credential before it is of no use at the server now, and not tried.
  s.asked.length = 0
  assert.equal(await signIn.renew(), 'ok')
  assert.deepEqual(s.asked.slice(0, 2), [path, '/api/app/session'])
  assert.match(state.cookie!.value, /^own_/)
  assert.equal(s.devices.size, 1)
})

test('without a key store: the token is in memory alone, the person in the file, and the session ends with the app', async (t) => {
  const { s, state, run, kept } = device(t)
  state.store = 'none'
  const { signIn, full } = run()
  await full('u1')
  assert.equal(state.cookie!.until, null)
  s.now += day
  assert.equal(await signIn.renew(), 'ok')
  assert.equal(kept().includes('pbr_'), false)
  const next = run()
  assert.equal(state.cookie, null)
  assert.equal(next.credential.held.user, 'u1')
  assert.equal(await next.signIn.renew(), 'ended')
})

test('a key store that is shut: not now, which ends nothing; the person may sign in anew all the same', async (t) => {
  const { s, state, told, events, run, kept } = device(t)
  await run().full('u1')
  s.now += day
  events.length = 0
  state.store = 'shut'
  const before = kept()
  const { signIn } = run()
  assert.equal(signIn.isShut, false)
  assert.equal(await signIn.renew(), 'offline')
  assert.equal(await signIn.token(), null)
  assert.equal(signIn.isShut, true)
  assert.equal(kept(), before)
  assert.deepEqual(events, [])
  state.store = 'open'
  assert.equal(await run().signIn.renew(), 'ok')

  // Where it never opens the person says so, and only then the page goes to its
  // sign-in.
  s.now += day
  state.store = 'shut'
  const never = run()
  assert.equal(await never.signIn.renew(), 'offline')
  never.signIn.signInAnew()
  assert.deepEqual(events.at(-1), null)
  assert.equal(never.signIn.isShut, false)
  assert.equal(await never.signIn.renew(), 'ended')
  assert.equal(never.credential.held.user, 'u1')
  assert.notEqual(never.credential.held.refresh, null)
  assert.deepEqual(await never.full('u2'), { result: 'done' })
  assert.equal(await never.signIn.renew(), 'ok')
  // The one before is ended once it can be read.
  state.store = 'open'
  run()
  await settled()
  assert.deepEqual(told.map((e) => e.value), [[...s.devices.values()][0]!.tokens.at(-1)])
})

test('a key store that answers and does not open the token: it never will, so the person signs in anew', async (t) => {
  const { s, state, run, kept } = device(t)
  await run().full('u1')
  s.now += day
  state.store = 'broken'
  const before = kept()
  const { signIn } = run()
  assert.equal(await signIn.renew(), 'ended')
  assert.equal(signIn.isShut, false)
  assert.equal(kept(), before)
})

test('a key store that does not lock once: the token before it stays on the disk', async (t) => {
  const { s, state, run, kept } = device(t)
  const { signIn, full } = run()
  await full('u1')
  s.now += day
  const before = kept()
  state.refuses = true
  assert.equal(await signIn.renew(), 'offline')
  assert.equal(kept(), before)
  assert.equal(await run().signIn.renew(), 'offline')
  state.refuses = false
  assert.equal(await run().signIn.renew(), 'ok')
})

const asRoot = process.platform === 'win32' || process.getuid?.() === 0
test('a file that cannot be read now: nothing is concluded from it, and it is not written over', { skip: asRoot }, async (t) => {
  const { s, state, told, file, run, kept } = device(t)
  const tokens = () => told.filter((e) => e.cookie === undefined).map((e) => e.value)
  await run().full('u1')
  const before = kept()
  s.now += day
  chmodSync(file, 0)
  const { signIn, credential } = run()
  assert.equal(await signIn.renew(), 'offline')
  assert.equal(await signIn.token(), null)
  assert.equal(signIn.isShut, true)
  // It can be again, in the same run.
  chmodSync(file, 0o600)
  assert.equal(kept(), before)
  assert.equal(await signIn.renew(), 'ok')
  assert.equal(credential.held.user, 'u1')

  // Somebody signs in while it cannot: what is there is kept until the server
  // has heard of it.
  s.now += day
  chmodSync(file, 0)
  const next = run()
  next.signIn.signInAnew()
  assert.deepEqual(await next.full('u2'), { result: 'done' })
  assert.equal(state.others, 1, 'nobody knows whose the pages here are')
  assert.deepEqual(tokens(), [])
  chmodSync(`${file}.unread`, 0o600)
  const last = run()
  await last.signIn.check()
  await settled()
  assert.equal(last.credential.held.user, 'u2')
  assert.deepEqual(tokens(), [[...s.devices.values()][0]!.tokens.at(-1)])
  assert.equal(existsSync(`${file}.unread`), false)
  assert.equal(await last.signIn.renew(), 'ok')
})

test('a sign-out while the file cannot be read: nobody is signed in at the next start, and the server hears of it later', { skip: asRoot }, async (t) => {
  const { told, file, run } = device(t)
  await run().full('u1')
  chmodSync(file, 0)
  run().credential.drop()
  assert.equal(await run().signIn.renew(), 'ended')
  chmodSync(`${file}.unread`, 0o600)
  const { signIn, credential } = run()
  assert.equal(credential.held.refresh, null)
  await signIn.check()
  await settled()
  assert.equal(told.length, 1)
})

test('what somebody else had here goes also when the app was ended before that, or it failed', async (t) => {
  const { s, state, run, kept } = device(t)
  const first = run()
  await first.full('u1')
  state.uncleared = 1
  await first.full('u2')
  assert.equal(state.others, 0)
  assert.equal(JSON.parse(kept()).former, 'u1')
  // Without a network, before a page is shown.
  s.away = true
  await run().signIn.clearFormer()
  assert.equal(state.others, 1)
  assert.equal(JSON.parse(kept()).former, null)
  await run().signIn.clearFormer()
  assert.equal(state.others, 1)
})

test('a session of a sign-in that comes during a renewal stays the page’s', async (t) => {
  for (const when of ['before', 'after'] as const) {
    const { s, state, run } = device(t)
    const { signIn, credential, full } = run()
    await full('u1')
    await signIn.begin(false)
    const secret = signIn.secret()!
    Object.assign(s.attempts.get(secret)!, { user: 'u2', session: 'half' })
    state.setting = (_one, at) => {
      if (at !== when) return
      state.setting = null
      signIn.gives('half', secret)
      state.cookie = { value: 'half', until: null }
    }
    assert.equal(await signIn.renew(), 'ended', when)
    assert.equal(state.cookie!.value, 'half', when)
    if (when === 'before') {
      assert.deepEqual(await signIn.finish(), { result: 'done' })
      assert.equal(credential.held.user, 'u2')
      continue
    }
    await signIn.leave(() => assert.fail('the device was signed out'))
    assert.equal(credential.held.user, 'u1')
    assert.equal(await signIn.renew(), 'ok')
  }
})

test('a session of a sign-in whose cookie is still on its way is not replaced', async (t) => {
  const { s, state, run } = device(t)
  const { signIn, full } = run()
  await full('u1')
  await signIn.begin(false)
  const own = state.cookie
  signIn.gives('half', signIn.secret())
  assert.equal(await signIn.renew(), 'ended')
  assert.equal(state.cookie, own)
  // It never came.
  s.now += signInTimes.arrives
  assert.equal(await signIn.renew(), 'ok')
})

test('the windows hear who is there after a sign-out, and when the app itself completes a sign-in', async (t) => {
  const { s, events, state, run } = device(t)
  const { signIn, credential, full, enter } = run()
  await full('u1')
  await signIn.leave(async () => {
    credential.drop()
    state.cookie = null
  })
  assert.deepEqual(events, ['u1', null])
  await assert.rejects(signIn.leave(() => Promise.reject(new Error('stuck'))))
  assert.equal(events.length, 2)

  await signIn.begin(false)
  enter('u2')
  s.lose.push('/api/app/session')
  assert.deepEqual(await signIn.finish(), { result: 'failed' })
  assert.equal(events.length, 2)
  await signIn.check()
  assert.deepEqual(events, ['u1', null, 'u2'])
  // Or only who it is was not known at first.
  s.lose.push('/api/session')
  assert.deepEqual(await full('u3'), { result: 'done' })
  assert.equal(events.length, 3)
  await signIn.check()
  assert.deepEqual(events, ['u1', null, 'u2', 'u3'])
  await signIn.renew()
  assert.equal(events.length, 4)
})

test('whether somebody is signed in: not while a sign-in is unfinished, nor once the server ended it', async (t) => {
  const { s, state, run } = device(t)
  const { signIn, full, enter } = run()
  assert.deepEqual([await signIn.isSignedIn(), signIn.isKnown], [false, false])
  await signIn.begin(false)
  enter('u1')
  assert.equal(await signIn.isSignedIn(), false)
  await full('u1')
  assert.deepEqual([await signIn.isSignedIn(), signIn.isKnown], [true, true])
  // At the next start too, whether or not the server can be reached.
  s.away = true
  state.cookie = null
  assert.deepEqual([await run().signIn.isSignedIn(), run().signIn.isKnown], [true, true])
  s.away = false
  s.devices.values().next().value!.ended = { petalbook_reason: 'device_signed_out' }
  const last = run().signIn
  assert.equal(await last.renew(), 'ended')
  assert.deepEqual([await last.isSignedIn(), last.isKnown], [false, false])
})

test('somebody else signs in: what the shell has of the one before goes, and that sign-in is ended', async (t) => {
  const { s, state, told, events, run } = device(t)
  const { signIn, credential, full, enter } = run()
  await full('u1')
  const [old] = s.devices.values()
  const token = old!.tokens.at(-1)
  assert.deepEqual(await signIn.begin(false), { result: 'ok' })
  enter('u2')
  // Until it is finished the device is the first person's.
  assert.equal(credential.held.user, 'u1')
  assert.deepEqual(await signIn.finish(), { result: 'done' })
  await settled()
  assert.equal(state.others, 1)
  assert.deepEqual(events, ['u1', 'u2'])
  assert.deepEqual(told.map((e) => e.value), [token])
  // The same person again is nobody else.
  assert.deepEqual(await full('u2'), { result: 'done' })
  assert.equal(state.others, 1)
})

test('leaving a sign-in that is not finished ends that alone', async (t) => {
  const { s, state, run } = device(t)
  const { signIn, credential, full, enter } = run()
  await full('u1')
  await signIn.begin(false)
  enter('u2')
  await signIn.leave(() => assert.fail('the device was signed out'))
  assert.equal(state.cookie, null)
  assert.equal(state.seals, 1)
  assert.equal(credential.held.user, 'u1')
  assert.equal(s.asked.at(-1), '/api/logout')
  assert.equal(await signIn.renew(), 'ok')
})

test('signing out during a renewal: what comes late signs nobody in', async (t) => {
  const { s, state, run } = device(t)
  const { signIn, credential, full } = run()
  await full('u1')
  s.now += day
  let go = () => {}
  s.hold = new Promise((resolve) => (go = resolve))
  const late = signIn.renew()
  await settled()
  const out = signIn.leave(async () => {
    credential.drop()
    state.cookie = null
  })
  go()
  assert.equal(await late, 'offline')
  await out
  assert.equal(state.cookie, null)
  assert.equal(credential.held.refresh, null)
  assert.notEqual(credential.held.device, null, 'the server knows the device again')
  s.hold = null
  assert.equal(await signIn.renew(), 'ended')
})

test('a server without the sign-in of apps: the page signs in by itself', async (t) => {
  const { s, state, told, run } = device(t)
  const first = run()
  await first.full('u1')
  s.plain = true
  s.now += day
  const { signIn, credential } = run()
  assert.deepEqual(await signIn.begin(false), { result: 'ended' })
  assert.equal(signIn.refuses(), false)
  assert.equal(signIn.gives('plain', null), true)
  state.cookie = { value: 'plain', until: s.now + day }
  assert.deepEqual(await signIn.finish(), { result: 'done' })
  assert.equal(credential.held.refresh, null)
  await settled()
  assert.equal(told.length, 1)
  assert.equal(state.others, 1)
})

test('a sign-in that cannot begin: refused with the code, or no network', async (t) => {
  const { s, run } = device(t)
  const { signIn } = run()
  s.refuse = [403, { error: 'app_refused' }]
  assert.deepEqual(await signIn.begin(false), { result: 'refused', code: 'app_refused' })
  s.refuse = [429, { error: 'rate_limited' }]
  assert.deepEqual(await signIn.begin(false), { result: 'offline' })
  s.refuse = null
  s.away = true
  assert.deepEqual(await signIn.begin(false), { result: 'offline' })
  assert.equal(signIn.refuses(), true)
})

test('an attempt is begun once for all, and anew when it is old or the server says so', async (t) => {
  const { s, run } = device(t)
  const { signIn } = run()
  await Promise.all([signIn.begin(false), signIn.begin(false)])
  const secret = signIn.secret()
  assert.equal(s.attempts.size, 1)
  await signIn.begin(true)
  assert.notEqual(signIn.secret(), secret)
  // An answer to a request of the one before.
  assert.equal(signIn.gives('late', secret), false)
  s.now += signInTimes.attempt
  await signIn.begin(false)
  assert.equal(s.attempts.size, 3)
})

test('the end of a sign-in cannot be written: nobody is signed in by it, and it can be tried again', async (t) => {
  const { s, state, run, disk } = device(t)
  const { signIn, credential, enter } = run()
  await signIn.begin(false)
  enter('u1')
  disk(false)
  assert.deepEqual(await signIn.finish(), { result: 'failed' })
  assert.equal(s.devices.size, 0, 'the server made a device for nothing')
  assert.equal(credential.held.refresh, null)
  disk(true)
  assert.deepEqual(await signIn.finish(), { result: 'done' })
  assert.match(state.cookie!.value, /^own_/)
})

test('a file that is none is as nothing', async (t) => {
  const { file, run } = device(t)
  for (const text of ['', '{', 'null', '[]', '{"v":2,"user":"u1"}', '{"v":1,"user":4,"refresh":{"locked":1},"replaced":[null,{}]}']) {
    writeFileSync(file, text)
    assert.deepEqual(run().credential.held, { device: null, user: null, refresh: null, ended: null, former: null, replaced: [], copies: [], givenUp: [], leaving: null }, text)
  }
})

// ---- A provider, in the system's browser

const never = () => false
const sent = (body: unknown) => body as Record<string, unknown>
// The provider answers for user, and the server gives the browser a code.
function coded(s: ReturnType<typeof appServer>['s'], asked: AskedFor, user: string, why?: string): [code: string, verifier: string, redirect: string] {
  const code = `code_${++s.count}`
  s.codes.set(code, { secret: [...s.attempts].find(([, one]) => one === s.attempts.get(asked.attempt.secret))![0], user, verifier: 'v', redirect: 'http://127.0.0.1:1/callback', ...(why ? { why } : {}) })
  return [code, 'v', 'http://127.0.0.1:1/callback']
}
async function asksFor(signIn: AppSignIn, way: Parameters<AppSignIn['asks']>[0]): Promise<AskedFor> {
  const asked = await signIn.asks(way)
  if ('result' in asked) assert.fail(JSON.stringify(asked))
  return asked
}

test('a provider: the code becomes the session of the sign-in, which ends as every other does', async (t) => {
  const { s, state, events, said, run, kept } = device(t)
  const { signIn, credential } = run()
  const asked = await asksFor(signIn, { provider: 'acme' })
  assert.match(asked.attempt.name, /^a_/)
  assert.equal(signIn.secret(), asked.attempt.secret, 'another attempt than the page’s')
  assert.deepEqual(await signIn.redeem(asked, ...coded(s, asked, 'u1'), never), { result: 'signedIn' })
  assert.match(state.cookie!.value, /^half_/)
  assert.equal(state.cookie!.until, null)
  assert.deepEqual(events, [])
  // The page is somebody's who has not finished.
  assert.equal(await signIn.renew(), 'ended')
  assert.deepEqual(await signIn.finish(), { result: 'done' })
  assert.match(state.cookie!.value, /^own_/)
  assert.equal(credential.held.user, 'u1')
  assert.deepEqual(events, ['u1'])
  assert.equal(/pb[ras]_|code_/.test(kept() + said.join()), false)
})

test('a provider refuses: the server’s word, and the same attempt goes on; one that is over is begun anew', async (t) => {
  const { s, state, run } = device(t)
  const { signIn } = run()
  const asked = await asksFor(signIn, { provider: 'acme' })
  assert.deepEqual(await signIn.redeem(asked, ...coded(s, asked, 'u1', 'not_allowed'), never), { result: 'failed', code: 'not_allowed' })
  const once = await asksFor(signIn, { provider: 'acme' })
  assert.equal(once.attempt, asked.attempt)
  // Of nothing that is known, and twice.
  const [code, verifier, redirect] = coded(s, once, 'u1')
  assert.deepEqual(await signIn.redeem(once, code, 'another', redirect, never), { result: 'failed', code: 'expired' })
  assert.deepEqual(await signIn.redeem(once, code, verifier, redirect, never), { result: 'failed', code: 'expired' })
  const next = await asksFor(signIn, { provider: 'acme' })
  assert.notEqual(next.attempt, asked.attempt)
  assert.equal(state.cookie, null)
})

test('the server is told that the browser’s attempt has ended; that it does not hear it changes nothing', async (t) => {
  const { s, state, run } = device(t)
  const { signIn } = run()
  const asked = await asksFor(signIn, { provider: 'acme' })
  await signIn.ends(asked)
  assert.equal(s.asked.at(-1), '/api/app/signin/code')
  assert.deepEqual(s.bodies.at(-1), { code: '' })
  s.away = true
  await signIn.ends(asked)
  assert.equal(state.cookie, null)
  s.away = false
  // Where the attempt is used again, the server hears of it before the next is asked:
  // later it would end that one. One that is over is waited for by nobody.
  let go = () => {}
  s.hold = new Promise((resolve) => (go = resolve))
  const over = signIn.ends(asked)
  let isAsked = false
  const next = signIn.asks({ provider: 'acme' }).finally(() => (isAsked = true))
  await settled()
  assert.equal(isAsked, false)
  go()
  await Promise.all([over, next])
  s.hold = new Promise((resolve) => (go = resolve))
  signIn.givesUp(asked)
  const last = signIn.ends(asked)
  let inTurn = false
  void signIn.clearFormer().then(() => (inTurn = true))
  await settled()
  assert.equal(inTurn, true)
  go()
  await last
})

test('a provider’s answer that is not waited for any more changes nothing', async (t) => {
  const { s, state, run } = device(t)
  const { signIn, enter } = run()
  // Given up before the code goes, and while it is on its way.
  const asked = await asksFor(signIn, { provider: 'acme' })
  assert.deepEqual(await signIn.redeem(asked, ...coded(s, asked, 'u1'), () => true), { result: 'canceled' })
  let over = false
  s.hold = Promise.resolve().then(() => void (over = true))
  assert.deepEqual(await signIn.redeem(asked, ...coded(s, asked, 'u1'), () => over), { result: 'canceled' })
  s.hold = null
  assert.equal(state.cookie, null)
  // The person has signed in otherwise meanwhile, first half and then whole.
  const late = await asksFor(signIn, { provider: 'acme' })
  const half = enter('u2')
  assert.deepEqual(await signIn.redeem(late, ...coded(s, late, 'u1'), never), { result: 'canceled' })
  assert.equal(state.cookie!.value, half)
  assert.deepEqual(await signIn.finish(), { result: 'done' })
  const own = state.cookie!.value
  assert.deepEqual(await signIn.redeem(late, ...coded(s, late, 'u1'), never), { result: 'failed', code: 'expired' })
  assert.equal(state.cookie!.value, own)
  // Or signed out.
  const last = await asksFor(signIn, { provider: 'acme' })
  await signIn.leave(async () => void (state.cookie = null))
  assert.deepEqual(await signIn.redeem(last, ...coded(s, last, 'u1'), never), { result: 'failed', code: 'expired' })
  assert.equal(state.cookie, null)
})

test('an attempt the browser was opened for and nobody came back to is not used again, unless somebody is in it', async (t) => {
  const { run } = device(t)
  const { signIn, enter } = run()
  const first = await asksFor(signIn, { provider: 'acme' })
  signIn.givesUp(first)
  assert.equal(signIn.secret(), null)
  const second = await asksFor(signIn, { provider: 'acme' })
  assert.notEqual(second.attempt, first.attempt)
  // What ends an older one leaves the newer.
  signIn.givesUp(first)
  assert.equal(signIn.secret(), second.attempt.secret)
  enter('u1')
  signIn.givesUp(second)
  assert.deepEqual(await signIn.finish(), { result: 'done' })
})

test('no network, a server that lets no app in, one without a sign-in for apps: nothing to open', async (t) => {
  const { s, run } = device(t)
  const { signIn } = run()
  s.away = true
  assert.deepEqual(await signIn.asks({ provider: 'acme' }), { result: 'failed' })
  assert.deepEqual(await signIn.asks({ provider: 'acme', link: 't' }), { result: 'failed', code: 'unauthenticated' })
  s.away = false
  s.refuse = [403, { error: 'app_refused' }]
  assert.deepEqual(await signIn.asks({ provider: 'acme' }), { result: 'failed', code: 'app_refused' })
  s.plain = true
  assert.deepEqual(await signIn.asks({ provider: 'acme' }), { result: 'failed', code: 'provider_unavailable' })
  // The answer to the code is lost.
  s.plain = false
  s.refuse = null
  const asked = await asksFor(signIn, { provider: 'acme' })
  s.lose.push('/api/app/signin/code')
  assert.deepEqual(await signIn.redeem(asked, ...coded(s, asked, 'u1'), never), { result: 'failed' })
  assert.equal(signIn.secret(), null)
})

test('it is you again: the same device with new tokens, and the page keeps its session until there is the new one', async (t) => {
  const { s, state, events, run } = device(t)
  const { signIn, credential, full } = run()
  await full('u1')
  const [id, before, page] = [credential.held.device, credential.refresh(), state.cookie!.value]
  events.length = 0
  s.asked.length = s.bodies.length = 0
  const asked = await asksFor(signIn, { provider: 'acme', again: true })
  assert.equal(signIn.secret(), null, 'the page’s requests would be of that attempt')
  assert.deepEqual(await signIn.redeem(asked, ...coded(s, asked, 'u2'), never), { result: 'failed', code: 'different_account' })
  assert.equal(state.cookie!.value, page)
  assert.equal(credential.refresh(), before)
  const again = await asksFor(signIn, { provider: 'acme', again: true })
  assert.deepEqual(await signIn.redeem(again, ...coded(s, again, 'u1'), never), { result: 'signedIn' })
  assert.match(state.cookie!.value, /^own_/)
  assert.notEqual(state.cookie!.value, page)
  assert.notEqual(credential.refresh(), before)
  assert.equal(credential.held.device, id)
  assert.deepEqual(credential.held.replaced, [])
  assert.deepEqual(events, [], 'nobody else is there')
  assert.equal(await signIn.renew(), 'ok')
})

test('an organization’s sign-in and a link: begun as the device, and nothing here changes', async (t) => {
  const { s, state, run } = device(t)
  const { signIn, full } = run()
  assert.deepEqual(await signIn.asks({ provider: 'acme', again: true, tenant: 'acme' }), { result: 'failed', code: 'unauthenticated' })
  await full('u1')
  const page = state.cookie!.value
  for (const [way, member] of [[{ provider: 'acme', again: true, tenant: 'acme' }, { tenant: 'acme' }], [{ provider: 'acme', link: 'ticket' }, { link: 'ticket' }]] as const) {
    s.bodies.length = 0
    const asked = await asksFor(signIn, way)
    assert.deepEqual(Object.entries(member)[0]![1], sent(s.bodies.at(-1))[Object.keys(member)[0]!])
    assert.deepEqual(await signIn.redeem(asked, ...coded(s, asked, 'u1'), never), { result: 'signedIn' })
    assert.equal(state.cookie!.value, page)
  }
  assert.deepEqual(await signIn.asks({ provider: 'acme', again: true, tenant: 'elsewhere' }), { result: 'failed', code: 'not_found' })
  // An access token that is not good any more is renewed once.
  s.devices.values().next().value!.access = 'pba_other'
  await asksFor(signIn, { provider: 'acme', link: 'ticket' })
})
