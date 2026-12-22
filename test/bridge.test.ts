import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type BridgeHost, handleCall, type Sender } from '../src/main/bridge.ts'
import { calls } from '../src/shared/bridge.ts'

const origin = 'http://127.0.0.1:23456'
const good: Sender = { ownWindow: true, topFrame: true, origin }

function host() {
  const done: unknown[][] = []
  const h: BridgeHost = {
    origin: () => origin,
    info: () => ({ app: '0.1.0', engine: 'v0.0.0-test', bridge: 1, os: 'linux', channel: 'stable' }),
    openExternal: async (url) => void done.push(['external', url]),
    openWindow: (url) => void done.push(['window', url]),
    setTitle: (title) => void done.push(['title', title]),
    setTheme: (mode) => void done.push(['theme', mode]),
    placeName: () => 'This computer',
  }
  return { h, done }
}

const code = async (name: unknown, payload: unknown, sender: Sender = good) => {
  const { h, done } = host()
  const answer = await handleCall(h, sender, name, payload)
  if (!answer.ok) assert.deepEqual(done, [], 'a refused call must do nothing')
  return answer.ok ? 'ok' : answer.code
}

test('the calls of this shell', async () => {
  assert.deepEqual([...calls], ['shell.info', 'link.openExternal', 'window.open', 'nav.changed', 'theme.set', 'places.list'])
  const { h, done } = host()
  const call = (name: string, payload?: unknown) => handleCall(h, good, name, payload)
  assert.deepEqual(await call('shell.info'), { ok: true, value: h.info() })
  assert.deepEqual(await call('places.list', {}), { ok: true, value: [{ id: 'local', kind: 'local', name: 'This computer' }] })
  await call('link.openExternal', { url: 'https://example.org/a' })
  await call('window.open', { path: '/spaces/a' })
  await call('nav.changed', { path: '/spaces/a', title: 'A' })
  await call('theme.set', { mode: 'dark' })
  assert.deepEqual(done, [
    ['external', 'https://example.org/a'],
    ['window', `${origin}/spaces/a`],
    ['title', 'A'],
    ['theme', 'dark'],
  ])
})

test('a subframe, a foreign origin, another window and a stale engine origin are denied', async () => {
  for (const sender of [
    { ...good, topFrame: false },
    { ...good, origin: 'https://example.org' },
    { ...good, origin: 'null' },
    { ...good, origin: undefined },
    { ...good, ownWindow: false },
    { ...good, origin: 'http://127.0.0.1:23455' },
  ])
    assert.equal(await code('shell.info', undefined, sender), 'denied', JSON.stringify(sender))
  const { h } = host()
  const none = await handleCall({ ...h, origin: () => null }, good, 'shell.info', undefined)
  assert.equal(none.ok === false && none.code, 'denied')
})

test('wrong payloads are denied', async () => {
  for (const [name, payload] of [
    ['link.openExternal', { url: 'javascript:alert(1)' }],
    ['link.openExternal', { url: 'file:///etc/passwd' }],
    ['link.openExternal', { url: '//example.org' }],
    ['link.openExternal', { url: 'https://example.org/' + 'a'.repeat(2048) }],
    ['link.openExternal', { url: 'https://example.org', extra: 1 }],
    ['link.openExternal', { url: 1 }],
    ['link.openExternal', {}],
    ['link.openExternal', undefined],
    ['link.openExternal', 'https://example.org'],
    ['link.openExternal', ['https://example.org']],
    ['window.open', { path: '//example.org' }],
    ['window.open', { path: '/a\\b' }],
    ['window.open', { path: 'https://example.org/' }],
    ['window.open', { path: '/' + 'a'.repeat(2048) }],
    ['nav.changed', { path: '/a' }],
    ['nav.changed', { path: '/a', title: 'x'.repeat(301) }],
    ['nav.changed', { path: 'a', title: 't' }],
    ['theme.set', { mode: 'blue' }],
    ['shell.info', { x: 1 }],
    ['places.list', { id: 'x' }],
  ] as const)
    assert.equal(await code(name, payload), 'denied', `${name} ${JSON.stringify(payload)}`)
})

test('an unknown call is unsupported, and a failing one failed', async () => {
  for (const name of ['places.open', 'account.signIn', 'app.readyToQuit', 'constructor', '__proto__', 'toString', 1, undefined])
    assert.equal(await code(name, undefined), 'unsupported', String(name))
  const { h } = host()
  const answer = await handleCall({ ...h, openExternal: async () => Promise.reject(new Error('no browser at /home/x')) }, good, 'link.openExternal', {
    url: 'https://example.org',
  })
  assert.deepEqual(answer, { ok: false, code: 'failed', message: 'The call failed.' })
})
