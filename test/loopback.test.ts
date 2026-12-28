import assert from 'node:assert/strict'
import { request } from 'node:http'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { test, type TestContext } from 'node:test'
import { type Back, listenOnce, type Loopback } from '../src/main/loopback.ts'

const issuer = 'https://server.example'
const state = 's'.repeat(43)

interface Said {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
}
// As a browser, but every part of the request is the test's.
const ask = (port: number, path: string, { method = 'GET', host = `127.0.0.1:${port}` } = {}) =>
  new Promise<Said>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host }, agent: false }, (res) => {
      let text = ''
      res.setEncoding('utf8').on('data', (part: string) => (text += part))
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }))
    })
    req.on('error', reject).end()
  })
const listens = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host, port })
    socket.once('connect', () => (socket.destroy(), resolve(true)))
    socket.once('error', () => resolve(false))
  })

async function open(t: TestContext, more: { grace?: number; lang?: 'en' | 'zh' } = {}) {
  const said: Back[] = []
  const at: Loopback = await listenOnce({ state, issuer, lang: 'en', back: (answer) => void said.push(answer), ...more })
  t.after(() => at.close())
  const port = Number(new URL(at.redirect).port)
  const query = (over: Record<string, string | null> = {}) => {
    const all = new URLSearchParams({ code: 'the-code', state, iss: issuer })
    for (const [name, value] of Object.entries(over)) value === null ? all.delete(name) : all.set(name, value)
    return `/callback?${all}`
  }
  return { at, port, said, query }
}

test('it listens on 127.0.0.1 alone, on a port of the system’s, another each time', async (t) => {
  const [a, b] = [await open(t), await open(t)]
  assert.match(a.at.redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  assert.notEqual(a.port, b.port)
  assert.equal(await listens('127.0.0.1', a.port), true)
  const others = Object.values(networkInterfaces()).flatMap((all) => (all ?? []).filter((one) => !one.internal && one.family === 'IPv4').map((one) => one.address))
  for (const host of ['127.0.0.2', '::1', ...others]) assert.equal(await listens(host, a.port), false, host)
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
