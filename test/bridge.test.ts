import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type Changes, Refusal } from '../src/main/accountEngine.ts'
import { type BridgeHost, handleCall, type Sender } from '../src/main/bridge.ts'
import { callsOf, eventsOf } from '../src/shared/bridge.ts'

const origin = 'http://127.0.0.1:23456'
const good: Sender = { ownWindow: true, topFrame: true, origin, calls: callsOf('win32', true) }

const update = { mode: 'self', step: 'ready', version: '1.0.0', next: '1.1.0', progress: null, checkedAt: 1, problem: null, metered: false, returnedFrom: null } as const

function host() {
  const done: unknown[][] = []
  const h: BridgeHost = {
    origin: () => origin,
    info: () => ({ app: '0.1.0', engine: 'v0.0.0-test', bridge: 1, os: 'linux', channel: 'stable' }),
    openExternal: async (url) => void done.push(['external', url]),
    openWindow: (url) => void done.push(['window', url]),
    setTitle: (title) => void done.push(['title', title]),
    setTheme: (mode) => void done.push(['theme', mode]),
    showNotice: (notice) => void done.push(['notice', notice]),
    noticeState: () => 'off',
    places: async () => [{ id: 'local', kind: 'local', name: '', used: true }],
    openPlace: async (id, path) => void done.push(['place', id, path]),
    setTitleBar: (bar) => void done.push(['titleBar', bar]),
    share: async (what) => void done.push(['share', what]),
    pageSize: () => ({ width: 960, height: 640 }),
    mayPopupMenu: () => true,
    popupMenu: async (at) => void done.push(['menu', at]),
    downloadsState: () => ({ state: 'active', progress: 0.5 }),
    mayShowDownloads: () => true,
    showDownloads: (icon) => void done.push(['downloads', icon]),
    updateState: () => update,
    checkForUpdate: async () => void done.push(['check']),
    downloadUpdate: () => void done.push(['download']),
    mayRestartToUpdate: () => true,
    restartToUpdate: () => void done.push(['restart']),
  }
  return { h, done }
}

const code = async (name: unknown, payload: unknown, sender: Sender = good) => {
  const { h, done } = host()
  const answer = await handleCall(h, sender, name, payload)
  if (!answer.ok) assert.deepEqual(done, [], 'a refused call must do nothing')
  return answer.ok ? 'ok' : answer.code
}

test('signing out is of the server’s windows alone, and takes nothing but whether to keep', async () => {
  const of = (account: boolean): Sender => ({ ...good, calls: callsOf('linux', true, account ? 'account' : 'local') })
  const kept: boolean[] = []
  const own: BridgeHost = { ...host().h, signOut: async (keep) => void kept.push(keep) }
  const call = async (payload: unknown, sender = of(true), name = 'account.signOut') => {
    const answer = await handleCall(own, sender, name, payload)
    return answer.ok ? answer.value : answer.code
  }
  assert.equal(await call({ keep: true }, of(false)), 'unsupported')
  for (const payload of [undefined, null, {}, { keep: 'true' }, { keep: 1 }, { keep: true, changes: 'send' }, [true]]) assert.equal(await call(payload), 'denied', JSON.stringify(payload))
  assert.equal(await call({ keep: true }, of(true), 'account.signOut.keep'), 'denied')
  assert.deepEqual(kept, [])
  assert.equal(await call({ keep: true }), undefined)
  assert.equal(await call({ keep: false }), undefined)
  assert.deepEqual(kept, [true, false])
  own.signOut = async () => assert.fail('/home/somebody/file')
  assert.deepEqual(await handleCall(own, of(true), 'account.signOut', { keep: true }), { ok: false, code: 'failed', message: 'The call failed.' })
})

test('a notice has a name, a text and an address of the interface; only the server’s windows say what the bell counts', async () => {
  const of = (account: boolean): Sender => ({ ...good, calls: callsOf('linux', true, account ? 'account' : 'local') })
  const notice = { id: 'a1', title: '交房租', body: '家', path: '/s/S/p/P' }
  const { h, done } = host()
  assert.equal((await handleCall(h, of(false), 'notify.show', notice)).ok, true)
  assert.deepEqual(done, [['notice', notice]])
  for (const wrong of [{ id: '' }, { title: '' }, { title: 1 }, { title: 'x'.repeat(401) }, { body: 'x'.repeat(401) }, { path: 'https://example.com' }, { path: '/api/logout' }, { more: 1 }])
    assert.equal(await code('notify.show', { ...notice, ...wrong }), 'denied', JSON.stringify(wrong))
  const watched: unknown[][] = []
  const own: BridgeHost = { ...h, watchNotices: (...given) => void watched.push(given) }
  assert.equal(await code('notify.watch', { on: true, unread: 0 }, of(false)), 'unsupported')
  for (const wrong of [{}, { on: 1, unread: 0 }, { on: true, unread: -1 }, { on: true, unread: 1.5 }]) assert.equal(await code('notify.watch', wrong, of(true)), 'denied', JSON.stringify(wrong))
  assert.equal((await handleCall(own, of(true), 'notify.watch', { on: true, unread: 3 })).ok, true)
  assert.deepEqual(watched, [[true, 3]])
  assert.ok(eventsOf('local').includes('nav.open'))
})

test('the sign-in is of the server’s windows alone, and is told no more than what became of it', async () => {
  const again: boolean[] = []
  const own: BridgeHost = {
    ...host().h,
    signIn: async (a) => (again.push(a), { result: 'refused', code: 'app_refused' }),
    finishSignIn: async () => ({ needs: 'terms', layer: 'site' }),
    renewSession: async () => 'offline',
  }
  const call = async (name: string, payload?: unknown, account = true) => {
    const answer = await handleCall(own, { ...good, calls: callsOf('linux', true, account ? 'account' : 'local') }, name, payload)
    return answer.ok ? answer.value : answer.code
  }
  for (const name of ['account.signIn', 'signin.finish', 'account.renew']) {
    assert.equal(await call(name, undefined, false), 'unsupported')
    assert.equal(await call(name, { again: true, x: 1 }), 'denied')
    assert.equal(await call(name, [true]), 'denied')
  }
  assert.equal(await call('account.signIn', { again: 'true' }), 'denied')
  assert.deepEqual(again, [])
  assert.deepEqual(await call('account.signIn'), { result: 'refused', code: 'app_refused' })
  await call('account.signIn', { again: true })
  assert.deepEqual(again, [false, true])
  assert.deepEqual(await call('signin.finish'), { needs: 'terms', layer: 'site' })
  assert.deepEqual(await call('account.renew'), { result: 'offline' })
})

test('a provider is asked for by its name, from the server’s windows alone', async () => {
  const ways: unknown[] = []
  const own: BridgeHost = { ...host().h, external: async (way) => (ways.push(way), { result: 'failed', code: 'idp_error' }) }
  const call = async (name: string, payload?: unknown, account = true) => {
    const answer = await handleCall(own, { ...good, calls: callsOf('linux', true, account ? 'account' : 'local') }, name, payload)
    return answer.ok ? answer.value : answer.code
  }
  for (const name of ['signin.external', 'account.reauthenticate']) {
    assert.equal(await call(name, { provider: 'acme' }, false), 'unsupported')
    for (const payload of [undefined, 'acme', { url: 'https://evil.example' }, { provider: 'https://evil.example' }]) assert.equal(await call(name, payload), 'denied', JSON.stringify(payload))
  }
  assert.deepEqual(ways, [])
  assert.deepEqual(await call('signin.external', { provider: 'acme', link: 't', url: 'https://evil.example' }), { result: 'failed', code: 'idp_error' })
  await call('account.reauthenticate', { provider: 'acme', tenant: 'globex' })
  assert.deepEqual(ways, [{ provider: 'acme', link: 't' }, { provider: 'acme', tenant: 'globex', again: true }])
})

test('the kept spaces are of the server’s windows of a build that has them, with no more than a word of why not', async () => {
  const done: unknown[] = []
  const own: BridgeHost = {
    ...host().h,
    signOut: async (keep: boolean, changes?: Changes) => void done.push([keep, changes]),
    copies: {
      list: async () => [{ space: 's1', state: 'ready', unsent: 2 }],
      set: async (...all) => void done.push(all),
      export: async () => {
        throw new Refusal('canceled')
      },
      cancelSignOut: async () => void done.push('cancel'),
      restart: async () => assert.fail('/home/somebody/file'),
    },
  }
  const call = async (name: string, payload?: unknown, of: 'local' | 'account' | 'copies' = 'copies') => {
    const answer = await handleCall(of === 'copies' ? own : { ...own, copies: undefined! }, { ...good, calls: callsOf('linux', true, of) }, name, payload)
    return answer.ok ? answer.value : answer
  }
  const word = async (...given: Parameters<typeof call>) => ((await call(...given)) as { code: string }).code
  for (const name of ['copies.list', 'copies.set', 'copies.export', 'account.signOut.cancel', 'account.signOut.everything', 'engine.restart']) for (const window of ['local', 'account'] as const) assert.equal(await word(name, undefined, window), 'unsupported')
  assert.deepEqual(await call('copies.list'), [{ space: 's1', state: 'ready', unsent: 2 }])
  await call('copies.set', { space: 's1', keep: true })
  await call('copies.set', { space: 's1', keep: false, sure: true })
  for (const bad of [undefined, { space: 's1' }, { space: '', keep: true }, { space: 1, keep: true }, { space: 's', keep: 1 }, { space: 's', keep: true, sure: 'x' }, { space: 's', keep: true, x: 1 }]) assert.equal(await word('copies.set', bad), 'denied')
  assert.deepEqual(await call('copies.export', { space: 's1' }), { ok: false, code: 'canceled', message: 'The call failed.' })
  assert.deepEqual(await call('engine.restart'), { ok: false, code: 'failed', message: 'The call failed.' })
  await call('account.signOut.cancel')
  await call('account.signOut', { keep: true, changes: 'send' })
  await call('account.signOut', { keep: true })
  assert.equal(await word('account.signOut', { keep: true, changes: 'x' }), 'denied')
  assert.equal(await word('account.signOut', { keep: true, changes: 'send' }, 'account'), 'denied')
  assert.deepEqual(done, [['s1', true, false], ['s1', false, true], 'cancel', [true, 'send'], [true, undefined]])
  // Only listed, and only beside `discard`.
  assert.equal(await word('account.signOut.everything'), 'denied')
  done.length = 0
  for (const bad of [{ everything: true }, { changes: 'send', everything: true }, { changes: 'send', everything: false }, { changes: 'discard', everything: 1 }, { changes: 'discard', everything: undefined }, { changes: 'everything' }, { changes: 'everything', everything: true }]) assert.equal(await word('account.signOut', { keep: true, ...bad }), 'denied', JSON.stringify(bad))
  assert.equal(await word('account.signOut', { keep: true, changes: 'discard', everything: true }, 'account'), 'denied')
  await call('account.signOut', { keep: true, changes: 'discard', everything: true })
  await call('account.signOut', { keep: true, changes: 'discard', everything: false })
  assert.deepEqual(done, [[true, 'everything'], [true, 'discard']])
  own.signOut = async () => {
    throw new Refusal('unsent')
  }
  for (const changes of ['send', 'discard']) assert.equal(await word('account.signOut', { keep: true, changes }), 'unsent')
  assert.deepEqual([eventsOf('copies').includes('copies.changed'), eventsOf('account').includes('copies.changed')], [true, false])
})

test('the calls of this shell', async () => {
  const { h, done } = host()
  const call = (name: string, payload?: unknown) => handleCall(h, good, name, payload)
  assert.deepEqual(await call('shell.info'), { ok: true, value: h.info() })
  assert.deepEqual(await call('places.list', {}), { ok: true, value: [{ id: 'local', kind: 'local', name: '', used: true }] })
  await call('link.openExternal', { url: 'https://example.org/a' })
  await call('window.open', { path: '/spaces/a' })
  await call('nav.changed', { path: '/spaces/a', title: 'A' })
  await call('theme.set', { mode: 'dark' })
  const bar = { height: 55, color: '#0a0A0a', symbolColor: '#fafafa' }
  assert.deepEqual(await call('titlebar.set', bar), { ok: true, value: undefined })
  await call('titlebar.set', { ...bar, height: 24 })
  await call('titlebar.set', { ...bar, height: 120 })
  assert.deepEqual(await call('menu.popup', { x: 12.5, y: 46 }), { ok: true, value: undefined })
  await call('menu.popup', { x: 0, y: 0 })
  await call('menu.popup', { x: 960, y: 640 })
  assert.deepEqual(done, [
    ['external', 'https://example.org/a'],
    ['window', `${origin}/spaces/a`],
    ['title', 'A'],
    ['theme', 'dark'],
    ['titleBar', bar],
    ['titleBar', { ...bar, height: 24 }],
    ['titleBar', { ...bar, height: 120 }],
    ['menu', { x: 12.5, y: 46 }],
    ['menu', { x: 0, y: 0 }],
    ['menu', { x: 960, y: 640 }],
  ])
})

test('updates: the state, a look, and a restart only while one is ready and the window is in front', async () => {
  const { h, done } = host()
  for (const name of ['update.state', 'update.check', 'update.download']) assert.deepEqual(await handleCall(h, good, name, undefined), { ok: true, value: update })
  assert.deepEqual(await handleCall(h, good, 'update.restart', {}), { ok: true, value: undefined })
  assert.deepEqual(done, [['check'], ['download'], ['restart']])
  const refused = await handleCall({ ...h, mayRestartToUpdate: () => false }, good, 'update.restart', undefined)
  assert.equal(refused.ok === false && refused.code, 'denied')
  // The page has no say in what is fetched.
  for (const payload of [{ version: '9.9.9' }, { address: 'https://other.example' }, 'x']) assert.equal(await code('update.check', payload), 'denied')
  assert.equal(done.length, 3)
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

test('the other place is opened by its name, at an address of the interface alone', async () => {
  const both = { ...good, calls: callsOf('linux', true, 'local', true) }
  const { h, done } = host()
  const call = (payload: unknown) => handleCall(h, both, 'places.open', payload)
  assert.deepEqual(await call({ id: 'local' }), { ok: true, value: undefined })
  await call({ id: 'account', path: '/login' })
  await call({ id: 'account', path: '/s/a?x=1#y' })
  assert.deepEqual(done, [['place', 'local', undefined], ['place', 'account', '/login'], ['place', 'account', '/s/a?x=1#y']])
  for (const wrong of [
    undefined, null, {}, [], 'local', { id: 'other' }, { id: 1 }, { id: 'constructor' }, { path: '/' }, { id: 'local', x: 1 }, { id: 'local', path: '/', x: 1 },
    ...['', 'a', '//evil.example', 'https://evil.example/', '/a\\b', '/a\n', `/${'a'.repeat(2048)}`, '/api/session', '/s/../api/session', '/device/api/x', 1, null, undefined].map((path) => ({ id: 'local', path })),
  ])
    assert.equal(await code('places.open', wrong, both), 'denied', JSON.stringify(wrong))
  // The page learns that it failed, and not why.
  const failing = { ...h, openPlace: async () => Promise.reject(new Error('/home/somebody/file')) }
  assert.deepEqual(await handleCall(failing, both, 'places.open', { id: 'local' }), { ok: false, code: 'failed', message: 'The call failed.' })
  assert.equal(await code('places.open', { id: 'account' }), 'unsupported')
})

test('the title bar takes a whole height within its limits and two plain colors', async () => {
  const bar = { height: 55, color: '#ffffff', symbolColor: '#0a0a0a' }
  assert.equal(await code('titlebar.set', bar), 'ok')
  for (const wrong of [
    ...[23, 121, 55.5, NaN, Infinity, '55', null, undefined].map((height) => ({ ...bar, height })),
    ...['#fff', '#ffffff00', 'ffffff', 'red', 'rgb(0,0,0)', '#gggggg', ' #ffffff', '#ffffff\n', 0xffffff, null].flatMap((color) => [
      { ...bar, color },
      { ...bar, symbolColor: color },
    ]),
    { ...bar, extra: 1 },
    { height: 55, color: '#ffffff' },
    [55, '#ffffff', '#0a0a0a'],
    null,
    undefined,
  ])
    assert.equal(await code('titlebar.set', wrong), 'denied', JSON.stringify(wrong))
})

test('the menu opens at a point of the page only', async () => {
  for (const wrong of [
    ...[-1, 961, NaN, Infinity, -Infinity, '1', null, undefined].map((x) => ({ x, y: 1 })),
    ...[-1, 641, NaN, Infinity, '1', null].map((y) => ({ x: 1, y })),
    { x: 1 },
    { x: 1, y: 1, z: 1 },
    [1, 1],
    undefined,
  ])
    assert.equal(await code('menu.popup', wrong), 'denied', JSON.stringify(wrong))
})

test('the menu does not open over another window, nor a second time', async () => {
  const { h, done } = host()
  const answer = await handleCall({ ...h, mayPopupMenu: () => false }, good, 'menu.popup', { x: 1, y: 1 })
  assert.equal(answer.ok ? 'ok' : answer.code, 'denied')
  assert.deepEqual(done, [])
})

test('a call the window does not list is unsupported', async () => {
  const bar = { height: 55, color: '#ffffff', symbolColor: '#0a0a0a' }
  const framed = { ...good, calls: callsOf('win32', false) }
  assert.equal(await code('titlebar.set', bar, framed), 'unsupported')
  assert.equal(await code('menu.popup', { x: 1, y: 1 }, framed), 'unsupported')
  const mac = { ...good, calls: callsOf('darwin', true) }
  assert.equal(await code('titlebar.set', bar, mac), 'ok')
  assert.equal(await code('menu.popup', { x: 1, y: 1 }, mac), 'unsupported')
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

test('the downloads: the state of the icon, and its list at a place of the page', async () => {
  const { h, done } = host()
  const call = (name: string, payload?: unknown) => handleCall(h, good, name, payload)
  // Nothing but the state and the progress goes to a page.
  assert.deepEqual(await call('downloads.state'), { ok: true, value: { state: 'active', progress: 0.5 } })
  const icon = { x: 900, y: 8, width: 28, height: 28 }
  assert.deepEqual(await call('downloads.show', icon), { ok: true, value: undefined })
  assert.deepEqual(done, [['downloads', icon]])
  for (const framed of [callsOf('darwin', false), callsOf('linux', false)]) assert.ok(framed.includes('downloads.state') && framed.includes('downloads.show'))
})

test('a place that is no place of the page opens the list where it usually is', async () => {
  const icon = { x: 900, y: 8, width: 28, height: 28 }
  for (const wrong of [{ x: -1 }, { x: 961 }, { y: NaN }, { width: Infinity }, { width: 100 }, { height: -1 }, { height: '28' }, { x: null }]) {
    const { h, done } = host()
    const answer = await handleCall(h, good, 'downloads.show', { ...icon, ...wrong })
    assert.equal(answer.ok, true, JSON.stringify(wrong))
    assert.deepEqual(done, [['downloads', null]], JSON.stringify(wrong))
  }
})

test('the list takes exactly a place, and only of the window in front', async () => {
  const icon = { x: 900, y: 8, width: 28, height: 28 }
  for (const wrong of [undefined, null, [], {}, { x: 1, y: 1 }, { ...icon, extra: 1 }]) assert.equal(await code('downloads.show', wrong), 'denied', JSON.stringify(wrong))
  assert.equal(await code('downloads.state', { id: 'x' }), 'denied')
  const { h, done } = host()
  const behind = await handleCall({ ...h, mayShowDownloads: () => false }, good, 'downloads.show', icon)
  assert.equal(behind.ok ? 'ok' : behind.code, 'denied')
  assert.deepEqual(done, [])
})

test('every place’s pages may ask how notices go, and are told', async () => {
  for (const kind of ['local', 'account', 'copies'] as const) {
    const sender = { ...good, calls: callsOf('linux', false, kind) }
    assert.deepEqual(await handleCall(host().h, sender, 'notices.state', undefined), { ok: true, value: { state: 'off' } }, kind)
    assert.ok(eventsOf(kind).includes('notices.stateChanged'), kind)
  }
  assert.equal(await code('notices.state', { state: 'on' }), 'denied')
  assert.equal(await code('notices.state', undefined, { ...good, topFrame: false }), 'denied')
})
