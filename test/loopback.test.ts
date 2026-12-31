import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { test, type TestContext } from 'node:test'
import { type Back, isFrom, listenOnce, type Loopback } from '../src/main/loopback.ts'

const issuer = 'https://server.example'
const state = 's'.repeat(43)

const onward = `https://server.example/oauth/authorize?state=${state}&attempt=a`

interface Said {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
}
// As a browser, but every part of the request is the test's.
const ask = (port: number, path: string, { method = 'GET', host = `127.0.0.1:${port}`, more = {} as Record<string, string> } = {}) =>
  new Promise<Said>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host, ...more }, agent: false }, (res) => {
      let text = ''
      res.setEncoding('utf8').on('data', (part: string) => (text += part))
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }))
    })
    req.on('error', reject).end()
  })
// On this computer who listens answers at once. macOS gives no answer at all for
// 127.0.0.2, and gives up only after 75 seconds.
const listens = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host, port })
    const end = (is: boolean) => (clearTimeout(timer), socket.destroy(), resolve(is))
    const timer = setTimeout(() => end(false), 3_000)
    socket.once('connect', () => end(true))
    socket.once('error', () => end(false))
  })

async function open(t: TestContext, more: Partial<Parameters<typeof listenOnce>[0]> = {}) {
  const said: Back[] = []
  let twice = 0
  const at: Loopback = await listenOnce({ state, issuer, lang: 'en', back: (answer) => void said.push(answer), twice: () => void twice++, ...more })
  t.after(() => at.close())
  const port = Number(new URL(at.redirect).port)
  const query = (over: Record<string, string | null> = {}) => {
    const all = new URLSearchParams({ code: 'the-code', state, iss: issuer })
    for (const [name, value] of Object.entries(over)) value === null ? all.delete(name) : all.set(name, value)
    return `/callback?${all}`
  }
  const start = new URL(at.start(onward)).pathname
  return { at, port, said, query, start, twice: () => twice }
}

test('it listens on 127.0.0.1 alone, on a port of the system’s, another each time', async (t) => {
  const [a, b] = [await open(t), await open(t)]
  assert.match(a.at.redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  assert.notEqual(a.port, b.port)
  assert.equal(await listens('127.0.0.1', a.port), true)
  const others = Object.values(networkInterfaces()).flatMap((all) => (all ?? []).filter((one) => !one.internal && one.family === 'IPv4').map((one) => one.address))
  // One of a VPN may take any connection, also to a port where nobody can listen.
  const takesAll = async (host: string) => others.includes(host) && (await listens(host, 1))
  const heard = await Promise.all(['127.0.0.2', '::1', ...others].map(async (host) => ((await listens(host, a.port)) && !(await takesAll(host)) ? host : null)))
  assert.deepEqual(heard.filter((host) => host !== null), [])
})

test('the answer is taken once, and the address with the code is not the one that stays in the browser', async (t) => {
  const { port, said, query } = await open(t)
  const first = await ask(port, query())
  assert.deepEqual(said, [{ code: 'the-code' }])
  assert.equal(first.status, 303)
  assert.equal(first.headers['location'], '/callback')
  assert.equal(first.text, '')
  // Twice, also with another code.
  assert.equal((await ask(port, query({ code: 'another' }))).status, 303)
  assert.equal(said.length, 1)
  const last = await ask(port, '/callback')
  assert.equal(last.status, 200)
  assert.match(last.text, /return to PetalBook/)
  assert.match(last.text, /<title>PetalBook<\/title>/)
  assert.equal(/the-code|sssss|<script|https?:/.test(last.text), false)
  for (const { headers } of [first, last]) {
    assert.equal(headers['cache-control'], 'no-store')
    assert.equal(headers['referrer-policy'], 'no-referrer')
    assert.equal(headers['x-content-type-options'], 'nosniff')
    assert.match(headers['content-security-policy'] as string, /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]+='; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/)
  }
  assert.equal(await listens('127.0.0.1', port), false, 'it still listens')
})

test('a browser that does not come for the last page keeps nothing open', async (t) => {
  const { port, query } = await open(t, { grace: 50 })
  await ask(port, query())
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(await listens('127.0.0.1', port), false)
})

test('what is not the answer to this attempt gets nothing and ends nothing', async (t) => {
  const { port, said, query } = await open(t)
  const foreign = [
    '/callback', query({ state: null }), query({ state: '' }), query({ state: 'x'.repeat(43) }), query({ state: `${state}s` }), query({ iss: null }), query({ iss: 'https://other.example' }),
    query({ code: null }), query({ code: '' }), query({ code: 'x'.repeat(600) }), query({ code: 'a\nb' }), `${query()}&state=${state}`, `${query()}&code=2`, query({ error: 'expired' }),
    // The server no longer knows the attempt; anybody can say that.
    query({ code: null, state: null, error: 'expired' }),
  ]
  for (const path of foreign) {
    const { status, text, headers } = await ask(port, path)
    assert.equal(status, 400, path)
    assert.match(text, /not started by this app/)
    assert.equal(/sssss|the-code/.test(text), false)
    assert.equal(headers['cache-control'], 'no-store')
  }
  for (const path of ['/', '/favicon.ico', '/callback/', '/Callback', '//callback', '/callback%3F', '/x/../callback', `http://127.0.0.1:${port}${query()}`]) assert.equal((await ask(port, path)).status, 404, path)
  for (const method of ['POST', 'HEAD', 'PUT', 'OPTIONS', 'DELETE']) assert.equal((await ask(port, query(), { method })).status, 404, method)
  for (const host of ['localhost', `localhost:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `evil.example:${port}`, `127.0.0.1.:${port}`]) assert.equal((await ask(port, query(), { host })).status, 404, host)
  assert.deepEqual(said, [])
  assert.equal((await ask(port, query())).status, 303)
  assert.deepEqual(said, [{ code: 'the-code' }])
})

test('the browser is opened at an address that says nothing, and goes on from there once', async (t) => {
  const { at, port, said, query, start, twice } = await open(t)
  assert.match(start, /^\/start\/[\w-]{43}$/)
  assert.equal(at.start(onward), `http://127.0.0.1:${port}${start}`)
  assert.notEqual((await open(t)).start, start)
  // What is no visit of the person's does not count.
  for (const path of ['/start', '/start/', `${start}/`, `${start}x`, `${start}?a=1`, `${start}?`, '/start/another']) assert.equal((await ask(port, path)).status, 404, path)
  for (const method of ['HEAD', 'POST', 'OPTIONS']) assert.equal((await ask(port, start, { method })).status, 404, method)
  for (const host of [`localhost:${port}`, `evil.example:${port}`]) assert.equal((await ask(port, start, { host })).status, 404, host)
  for (const more of [{ 'sec-purpose': 'prefetch;prerender' }, { purpose: 'prefetch' }, { 'x-moz': 'prefetch' }, { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' }, { 'sec-fetch-mode': 'cors' }, { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }] as Record<string, string>[])
    assert.equal((await ask(port, start, { more })).status, 404, JSON.stringify(more))
  const first = await ask(port, start, { more: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' } })
  assert.equal(first.status, 302)
  assert.equal(first.headers['location'], onward)
  assert.equal(first.headers['cache-control'], 'no-store')
  assert.equal(first.headers['referrer-policy'], 'no-referrer')
  assert.equal(first.text, '')
  // Once it is done, the same address again does no harm.
  assert.equal((await ask(port, query())).status, 303)
  const again = await ask(port, start)
  assert.equal(again.status, 200)
  assert.equal(/state=|server\.example/.test(again.text), false)
  assert.equal(twice(), 0)
  assert.deepEqual(said, [{ code: 'the-code' }])
})

test('a second visit before the answer ends it: neither goes on', async (t) => {
  const { port, said, query, start, twice } = await open(t)
  assert.equal((await ask(port, start)).status, 302)
  const second = await ask(port, start)
  assert.equal(second.status, 400)
  assert.equal(second.headers['location'], undefined)
  assert.match(second.text, /opened twice/)
  assert.equal(/state=|server\.example/.test(second.text), false)
  assert.equal(twice(), 1)
  await assert.rejects(ask(port, query()), 'it still listens')
  assert.deepEqual(said, [])
  // At the same moment too.
  const both = await open(t, { lang: 'zh' })
  const all = await Promise.all([ask(both.port, both.start), ask(both.port, both.start)])
  assert.deepEqual(all.map((one) => one.status).sort(), [302, 400])
  assert.equal(both.twice(), 1)
  assert.match(all.find((one) => one.status === 400)!.text, /被打开了两次/)
})

test('another user of the computer is told nothing, and counts for nothing', async (t) => {
  let own = false
  const { port, said, query, start, twice } = await open(t, { isOwn: async () => own })
  for (const path of [start, start, query(), '/callback']) {
    const { status, text } = await ask(port, path)
    assert.deepEqual([status, text], [404, ''])
  }
  own = true
  assert.equal((await ask(port, start)).status, 302)
  assert.equal((await ask(port, query())).status, 303)
  assert.equal(twice(), 0)
  assert.deepEqual(said, [{ code: 'the-code' }])
})

test('whose connection it is, by the kernel’s tables', () => {
  const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
  const row = (local: string, remote: string, st: string, uid: number) => `   0: ${local} ${remote} ${st} 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 81921 1 0000000000000000 20 4 30 10 -1\n`
  const [client, server] = ['0100007F:C350', '0100007F:1F90']
  const at = { client: 50_000, server: 8_080, uid: 1000 }
  assert.equal(isFrom(head + row(client, server, '01', 1000), at), true)
  // The other end of it, which is the app's own, another user's, and another connection.
  assert.equal(isFrom(head + row(server, client, '01', 1000), at), false)
  assert.equal(isFrom(head + row(server, client, '01', 1000) + row(client, server, '01', 1001), at), false)
  assert.equal(isFrom(head + row('0100007F:C351', server, '01', 1000), at), false)
  // One that was closed at once belongs to nobody, which reads as 0.
  for (const st of ['04', '05', '06', '08']) assert.equal(isFrom(head + row(client, server, st, 0), { ...at, uid: 0 }), false, st)
  // From a socket of IPv6.
  const mapped = '0000000000000000FFFF00000100007F'
  assert.equal(isFrom(head + row(`${mapped}:C350`, `${mapped}:1F90`, '01', 1000), at), true)
  assert.equal(isFrom(head + row(`${mapped}:C350`, `${mapped}:1F90`, '01', 7), at), false)
  assert.equal(isFrom('', at), false)
})

test('a refusal is said as one, by its name alone', async (t) => {
  const { port, said, query } = await open(t)
  assert.equal((await ask(port, query({ code: null, error: 'idp_error' }))).status, 303)
  assert.deepEqual(said, [{ error: 'idp_error' }])
  assert.match((await ask(port, '/callback')).text, /not completed/)
  const other = await open(t, { lang: 'zh' })
  await ask(other.port, other.query({ code: null, error: '<b>x</b>' }))
  assert.deepEqual(other.said, [{ error: '' }])
  const { text } = await ask(other.port, '/callback')
  assert.match(text, /返回 PetalBook/)
  assert.match(text, /lang="zh-CN"/)
  assert.equal(text.includes('<b>'), false)
})

test('closed, it takes nothing any more, nor does a connection that was open', async (t) => {
  const { at, port, said } = await open(t)
  const socket = connect({ host: '127.0.0.1', port })
  await new Promise((resolve) => socket.once('connect', resolve))
  const gone = new Promise((resolve) => socket.once('close', resolve))
  socket.on('error', () => {}).write(`GET /callback?code=c&state=${state}`)
  await new Promise((resolve) => setTimeout(resolve, 20))
  at.close()
  at.close()
  await gone
  assert.equal(await listens('127.0.0.1', port), false)
  assert.deepEqual(said, [])
})

test('each last page, in every language: the logo, a title, one line, and nothing of outside or of the answer', async (t) => {
  const expected = {
    en: { done: 'Signed in', refused: 'Sign-in not completed', twice: 'Sign-in ended', foreign: 'This link is no longer valid' },
    zh: { done: '已登录', refused: '登录未完成', twice: '登录已终止', foreign: '此链接已失效' },
    'zh-TW': { done: '已登入', refused: '登入未完成', twice: '登入已終止', foreign: '此連結已失效' },
  }
  for (const lang of ['en', 'zh', 'zh-TW'] as const) {
    const done = await open(t, { lang })
    const foreign = await ask(done.port, done.query({ state: 'x'.repeat(43) }))
    await ask(done.port, done.query())
    const refused = await open(t, { lang })
    await ask(refused.port, refused.query({ code: null, error: 'idp_error' }))
    const twice = await open(t, { lang })
    await ask(twice.port, twice.start)
    const pages = { foreign, done: await ask(done.port, '/callback'), refused: await ask(refused.port, '/callback'), twice: await ask(twice.port, twice.start) }
    for (const [name, { text, headers }] of Object.entries(pages)) {
      assert.match(text, new RegExp(`<h1>${expected[lang][name as keyof typeof pages]}</h1><p>[^<]+</p>`), `${lang} ${name}`)
      assert.equal(text.match(/<svg/g)?.length, 2, 'the icon and the name')
      assert.match(text, /aria-label="PetalBook"/)
      assert.match(text, /color-scheme:\s*light dark/)
      assert.equal(/<script|<link|<img|https?:|\son\w+=|style="|the-code|sssss|idp_error/.test(text), false, `${lang} ${name}`)
      // The one style there is, and it is the one the policy allows.
      const style = /<style>([\s\S]*)<\/style>/.exec(text)![1]!
      assert.ok((headers['content-security-policy'] as string).includes(`'sha256-${createHash('sha256').update(style).digest('base64')}'`))
    }
  }
})
