import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { Refusal } from '../src/main/accountEngine.ts'
import { type BridgeHost, handleCall, type Sender } from '../src/main/bridge.ts'
import { forPage } from '../src/main/engineCalls.ts'
import { accountFile, type Asker, fileOf, givenShare, maySend, Sending, type SendingHost, type Share } from '../src/main/sending.ts'
import { callsOf } from '../src/shared/bridge.ts'

const at = { x: 10, y: 20, width: 30, height: 40 }
const files = (...paths: string[]): Share => ({ kind: 'files', at, files: paths.map((path, i) => ({ path, name: `f${i}.txt` })) })
const file = '/api/spaces/s1/files/assets/a.png'
const ours = { 'petalbook-api': '1' }
const ok = (body: BodyInit, headers = {}) => new Response(body, { headers: { ...ours, ...headers } })

test('only macOS lists share.open, and a PDF with it', async () => {
  for (const kind of ['local', 'account', 'copies'] as const)
    for (const integrated of [true, false]) {
      for (const name of ['share.open', 'share.open.pdf'] as const) {
        assert.ok(callsOf('darwin', integrated, kind).includes(name))
        for (const platform of ['win32', 'linux'] as const) assert.ok(!callsOf(platform, integrated, kind).includes(name))
      }
    }
})

const origin = 'http://127.0.0.1:23456'
const sender: Sender = { ownWindow: true, topFrame: true, origin, calls: callsOf('darwin', true) }
const words = { text: 'a', at }

test('the call: from the page itself alone, and unknown where it is not listed', async () => {
  const sent: Share[] = []
  const host = { origin: () => origin, share: async (s: Share) => void sent.push(s) } as unknown as BridgeHost
  const code = async (name: string, payload: unknown, from = sender) => {
    const answer = await handleCall(host, from, name, payload)
    return answer.ok ? 'ok' : answer.code
  }
  for (const wrong of [{ topFrame: false }, { origin: 'https://example.org' }, { origin: 'null' }, { ownWindow: false }, { underApi: true }]) assert.equal(await code('share.open', words, { ...sender, ...wrong }), 'denied')
  for (const platform of ['win32', 'linux'] as const) for (const name of ['share.open', 'share.open.pdf']) assert.equal(await code(name, words, { ...sender, calls: callsOf(platform, true) }), 'unsupported')
  assert.equal(await code('share.open.pdf', words), 'denied')
  assert.equal(await code('share.open', { at }), 'denied')
  assert.deepEqual(sent, [])
  assert.equal(await code('share.open', words), 'ok')
  assert.deepEqual(sent, [{ kind: 'words', text: 'a', at }])
  for (const word of ['offline', 'gone', 'too_large', 'disk_full', 'denied', 'failed'] as const) {
    const failing = { ...host, share: async () => Promise.reject(new Refusal(word)) } as BridgeHost
    assert.deepEqual(await handleCall(failing, sender, 'share.open', words), { ok: false, code: word, message: 'The call failed.' })
  }
})

test('the payload: what the contract allows', () => {
  const given = (more: object) => givenShare({ at, ...more })
  assert.deepEqual(given({ title: 't'.repeat(300), text: 'x'.repeat(50_000) })?.kind, 'words')
  assert.deepEqual(given({ title: undefined, url: 'https://example.org/花' }), { kind: 'words', at, url: 'https://example.org/%E8%8A%B1' })
  assert.deepEqual(given({ text: '😀'.repeat(50_000), url: 'http://example.org' })?.kind, 'words')
  assert.ok(givenShare({ text: 'a', at: { x: -5, y: -1.5, width: 0, height: 0 } }))
  for (const name of [`${'花'.repeat(65)}a.pdf`, '.pdf', '..pdf', '.a.pdf']) assert.equal(given({ pdf: { name } })?.kind, 'pdf', name)
  for (const path of [
    file,
    '/api/spaces/s1/files/a%20b/%E8%8A%B1%23%3F!\'()*.png',
    '/api/shared/s1/p1/files/assets/a.png',
    '/device/api/spaces/s1/files/a',
    '/api/spaces/s1/export?page=p1&format=md',
    '/device/api/spaces/s1/export?page=p1&format=html',
    `/api/spaces/s1/files/${'%E8%8A%B1'.repeat(200)}`,
  ])
    assert.ok(given({ files: [{ path, name: 'a' }] }), path)
  assert.ok(given({ files: Array(20).fill({ path: file, name: 'a' }) }))
})

test('the payload: each thing it may not be', () => {
  const refused = (payload: unknown) => assert.equal(givenShare(payload), null, JSON.stringify(payload)?.slice(0, 200))
  for (const payload of [undefined, null, 'x', [], {}, { at }, { text: 'a' }]) refused(payload)
  for (const more of [
    { text: '' }, { text: 1 }, { text: null }, { text: 'x'.repeat(50_001) }, { title: 't'.repeat(301), text: 'a' }, { title: 1, text: 'a' }, { title: 'only' },
    { text: 'a', extra: 1 },
    ...['', 'ftp://example.org', 'file:///etc/passwd', 'javascript:alert(1)', 'mailto:a@example.org', '//example.org', 'https:example.org', 'https://', ' https://example.org', 'https://exa\nmple.org', 'https://u:p@example.org', `https://example.org/${'a'.repeat(4096)}`, 1].map((url) => ({ url })),
    { text: 'a', files: [{ path: file, name: 'a' }] }, { url: 'https://example.org', pdf: { name: 'a.pdf' } }, { files: [{ path: file, name: 'a' }], pdf: { name: 'a.pdf' } },
    { files: [] }, { files: Array(21).fill({ path: file, name: 'a' }) }, { files: {} }, { files: [null] }, { files: [{ path: file }] }, { files: [{ path: file, name: '' }] },
    { files: [{ path: file, name: 'n'.repeat(4097) }] }, { files: [{ path: file, name: 1 }] }, { files: [{ path: file, name: 'a', more: 1 }] },
    ...[{}, { name: 1 }, { name: 'a.txt' }, { name: 'a.PDF.exe' }, { name: 'a/b.pdf' }, { name: 'a\\b.pdf' }, { name: 'a\n.pdf' }, { name: 'a\0.pdf' }, { name: `${'花'.repeat(66)}.pdf` }, { name: 'a.pdf', path: 'x' }].map((pdf) => ({ pdf })),
  ])
    refused({ at, ...more })
  for (const wrong of [undefined, null, [], {}, { x: 1, y: 1, width: 1 }, { ...at, z: 1 }, { ...at, x: NaN }, { ...at, y: Infinity }, { ...at, width: -1 }, { ...at, height: -0.5 }, { ...at, x: '1' }, { ...at, width: true }])
    refused({ text: 'a', at: wrong })
})

test('a path is one of the exact forms, written plainly', () => {
  for (const path of [
    '', 'a', '/', '/api', '/api/spaces/s1', '/api/spaces/s1/files', '/api/spaces/s1/files/', '/api/spaces/s1/files//a', '/api/spaces//files/a',
    '//example.org/api/spaces/s1/files/a', '/\\example.org/a', 'https://example.org/api/spaces/s1/files/a', `${origin}${file}`,
    `${file}#x`, `${file}?x=1`, `${file}?`, `${file} `, `${file}\n`, '/api/spaces/s1/files/a b', '/api/spaces/s1/files/花',
    ...['..', '.', '%2e%2e', '%2E.', '.%2e', '%2e', 'a%2Fb', 'a%2f..', 'a%5Cb', 'a%5cb', 'a\\b', '%00', 'a%00b', 'a%0Ab', '%7F', '%', '%2', '%zz', '%C0%AF', '%E8'].map((part) => `/api/spaces/s1/files/${part}`),
    '/api/spaces/%2e%2e/files/a', '/API/spaces/s1/files/a', '/api/Spaces/s1/files/a', '/api/%73paces/s1/files/a', '/api/session', '/api/logout', '/oauth/token', '/device/api/shared/s1/p1/files/a', '/api/shared/s1/files/a',
    '/api/spaces/s1/export', '/api/spaces/s1/export?page=p1', '/api/spaces/s1/export?format=md&page=p1', '/api/spaces/s1/export?page=p1&format=site', '/api/spaces/s1/export?page=&format=md',
    '/api/spaces/s1/export?folder=&format=md', '/api/spaces/s1/export?page=p1&format=md&top=0', '/api/spaces/s1/export?page=p1&page=p2&format=md', '/api/spaces/s1/export?page=p1&format=md&format=html',
    '/api/spaces/s1/export?page=%2e%2e&format=md', '/api/spaces/s1/export?page=a%2Fb&format=md', '/api/spaces/s1/export?page=a\'b&format=md', '/api/spaces/s1/export/?page=p1&format=md', '/api/spaces/s1/export/plan?page=p1&format=md', '/api/shared/s1/p1/export?page=p1&format=md',
    `/api/spaces/s1/files/${'a'.repeat(9000)}`,
  ])
    assert.equal(givenShare({ at, files: [{ path, name: 'a' }] }), null, path.slice(0, 100))
})

test('who may: the window in front, and of the server’s pages somebody signed in, past the sign-in', async () => {
  const window = (url: string, focused = true, destroyed = false) => ({ isDestroyed: () => destroyed, isFocused: () => focused, webContents: { getURL: () => url } })
  const local = { id: 'local' as const, origin: () => origin }
  const account = { id: 'account' as const, origin: () => 'https://server.test' }
  const yes = async () => true
  assert.equal(await maySend(window(`${origin}/s/a`), local, yes), true)
  assert.equal(await maySend(window('https://server.test/s/a'), account, yes), true)
  assert.equal(await maySend(window(`${origin}/s/a`, false), local, yes), false)
  assert.equal(await maySend(window(`${origin}/s/a`, true, true), local, yes), false)
  assert.equal(await maySend(window('https://example.org/'), local, yes), false)
  assert.equal(await maySend(window(`${origin}/s/a`), { ...local, origin: () => null }, yes), false)
  assert.equal(await maySend(window('https://server.test/login?next=%2F'), account, yes), false)
  assert.equal(await maySend(window('https://server.test/s/a'), account, async () => false), false)
  let focused = true
  const left = { ...window(''), isFocused: () => focused, webContents: { getURL: () => 'https://server.test/' } }
  assert.equal(await maySend(left, account, async () => !(focused = false)), false)
})

// A window, its page and the menu, all written down.
function rig(t: TestContext, more: Partial<SendingHost> = {}) {
  const menus: { item: Electron.SharingItem; options?: Electron.PopupOptions }[] = []
  const closed: unknown[] = []
  const printed: unknown[] = []
  let url = `${origin}/s/a`
  const contents = Object.assign(new EventEmitter(), {
    getURL: () => url,
    getZoomFactor: () => 1.5,
    printToPDF: async (options: unknown) => (printed.push(options), Buffer.from('%PDF-1.7 whole')),
  })
  const window = { isDestroyed: () => false, getContentSize: () => [900, 600] as [number, number], webContents: contents }
  const root = mkdtemp(join(tmpdir(), 'pb-send-'))
  t.after(async () => rm(await root, { recursive: true, force: true }))
  const make = async () => {
    const folder = join(await root, 'sending')
    const sending = new Sending({
      folder,
      menu: (item) => {
        const menu: (typeof menus)[number] = { item }
        menus.push(menu)
        return { popup: (options) => void (menu.options = options), closePopup: (w) => void closed.push(w) }
      },
      paper: () => 'A4',
      ...more,
    })
    const asker = (fetch: Asker['fetch'] = async () => ok('bytes'), over: Partial<Asker> = {}): Asker => ({ place: 'local', window, may: async () => true, fetch, ...over })
    return { sending, folder, asker, close: () => menus.at(-1)!.options!.callback!(), root: await root }
  }
  return { make, menus, closed, printed, contents, window, goTo: (next: string) => (url = next) }
}

const calls = (folder: string) => readdir(folder).catch(() => [])
const refusal = (code: string) => (error: unknown) => error instanceof Refusal && error.code === code

test('text and address go to the menu, below what was pressed; the title does not', async (t) => {
  const r = rig(t)
  const { sending, asker, close, folder } = await r.make()
  await sending.send(asker(), givenShare({ title: 'T', text: 'a', url: 'https://example.org', at })!)
  assert.deepEqual(r.menus[0]!.item, { texts: ['a'], urls: ['https://example.org/'] })
  const { x, y, window } = r.menus[0]!.options!
  assert.deepEqual([x, y, window === (r.window as unknown)], [15, 90, true])
  close()
  await sending.send(asker(), givenShare({ text: 'a', at: { x: -50, y: 5000, width: 1, height: 1 } })!)
  assert.deepEqual([r.menus[1]!.options!.x, r.menus[1]!.options!.y], [0, 600])
  assert.deepEqual(await calls(folder), [])
})

test('files are written whole, each in a folder of its own, under names that stay there', async (t) => {
  const r = rig(t)
  const { sending, asker, folder } = await r.make()
  const names = ['a.txt', 'A.txt', 'é.txt', 'é.txt', '../../escape', '.hidden', '..', '/', `${'花'.repeat(200)}.pdf`]
  const asked: string[] = []
  await sending.send(
    asker(async (path) => (asked.push(path), ok(`of ${asked.length}`))),
    { kind: 'files', at, files: names.map((name) => ({ path: file, name })) },
  )
  const paths = r.menus[0]!.item.filePaths!
  assert.equal(paths.length, names.length)
  const [call] = await calls(folder)
  assert.match(call!, /^local-[0-9a-f-]{36}$/)
  for (const [i, path] of paths.entries()) {
    assert.ok(path.startsWith(join(folder, call!, `${i}`) + '/'), path)
    const name = path.slice(join(folder, call!, `${i}`).length + 1)
    assert.ok(name !== '' && !name.startsWith('.') && !name.includes('/') && Buffer.byteLength(name) <= 255, name)
    assert.equal(await readFile(path, 'utf8'), `of ${i + 1}`)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
  }
  assert.ok(paths[8]!.endsWith('.pdf'))
  for (const made of [folder, join(folder, call!), join(folder, call!, '0')]) assert.equal((await stat(made)).mode & 0o777, 0o700)
})

test('a failed fetch leaves nothing, says why and opens no menu', async (t) => {
  const r = rig(t, { limit: 10 })
  const { sending, asker, folder } = await r.make()
  const broken = (error: Error) => {
    let n = 0
    return new ReadableStream({ pull: (c) => (n++ ? c.error(error) : c.enqueue(Buffer.from('half'))) })
  }
  const cases: [string, () => Promise<Response>, number?][] = [
    ['gone', async () => new Response('{}', { status: 404, headers: ours })],
    ['failed', async () => new Response('{}', { status: 401, headers: ours })],
    ['failed', async () => new Response('{}', { status: 500, headers: ours })],
    ['failed', async () => new Response('', { status: 302, headers: { ...ours, location: 'https://example.org' } })],
    ['failed', async () => Promise.reject(new Error("Attempted to redirect, but redirect policy was 'error'"))],
    ['failed', async () => new Response('<!doctype html>sign in', { headers: { 'content-type': 'text/html' } })],
    ['failed', async () => new Response('<html>', { status: 404 })],
    ['offline', async () => Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED'))],
    ['failed', async () => Promise.reject(new Error('net::ERR_CERT_AUTHORITY_INVALID'))],
    ['offline', async () => ok(broken(new Error('net::ERR_CONNECTION_RESET')))],
    ['offline', async () => ok('short', { 'content-length': '9' })],
    ['too_large', async () => ok('01234567890', { 'content-length': '1' })],
    // Together.
    ['too_large', async () => ok('012345'), 2],
  ]
  for (const [code, fetch, count = 1] of cases) {
    await assert.rejects(sending.send(asker(fetch), files(...Array(count).fill(file))), refusal(code), code)
    assert.deepEqual(await calls(folder), [], code)
  }
  assert.equal(r.menus.length, 0)
  await sending.send(asker(async () => ok('01234')), files(file, file))
  assert.equal(r.menus.length, 1)
})

test('a full disk is said as such', async (t) => {
  const full = async (...given: Parameters<typeof open>) => {
    const handle = await open(...given)
    handle.writeFile = async () => Promise.reject(Object.assign(new Error('no space'), { code: 'ENOSPC' }))
    return handle
  }
  const r = rig(t, { open: full })
  const { sending, asker, folder } = await r.make()
  await assert.rejects(sending.send(asker(), files(file)), refusal('disk_full'))
  assert.deepEqual(await calls(folder), [])
})

test('the page going, another page, or a sign-out ends the fetch', async (t) => {
  for (const [event, place] of [['did-navigate', 'local'], ['destroyed', 'local'], ['render-process-gone', 'local'], ['sign-out', 'account']] as const) {
    const r = rig(t)
    const { sending, asker, folder } = await r.make()
    let signal!: AbortSignal
    let canceled = false
    const endless = new ReadableStream({ start: (c) => c.enqueue(Buffer.from('a')), cancel: () => void (canceled = true) })
    const under = sending.send(asker(async (_path, s) => ((signal = s), ok(endless)), { place }), files(file))
    while (!signal) await new Promise(setImmediate)
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Listened for first: it may fail while the sign-out is still deleting.
    const ended = assert.rejects(under, refusal('failed'))
    if (event === 'sign-out') await sending.forget('account')
    else r.contents.emit(event)
    await ended
    assert.deepEqual([signal.aborted, canceled, await calls(folder), r.menus.length], [true, true, [], 0], event)
    assert.equal(r.contents.listenerCount('did-navigate'), 0)
  }
})

test('it is asked again after the fetching who may', async (t) => {
  const r = rig(t)
  const { sending, asker, folder } = await r.make()
  let asked = 0
  await assert.rejects(sending.send(asker(undefined, { may: async () => ++asked === 1 }), files(file)), refusal('denied'))
  assert.deepEqual([asked, await calls(folder), r.menus.length], [2, [], 0])
  await assert.rejects(sending.send(asker(undefined, { may: async () => false }), givenShare(words)!), refusal('denied'))
})

test('a sign-out deletes what was sent of the account, and closes its menu', async (t) => {
  const r = rig(t)
  const { sending, asker, folder, close } = await r.make()
  await sending.send(asker(), files(file))
  close()
  await sending.send(asker(undefined, { place: 'account' }), files(file))
  await sending.forget('account')
  assert.deepEqual((await calls(folder)).map((name) => name.split('-')[0]), ['local'])
  assert.deepEqual(r.closed, [r.window])
})

test('a PDF of the page is whole on disk before the answer', async (t) => {
  const r = rig(t)
  const { sending, asker } = await r.make()
  await sending.send(asker(), givenShare({ pdf: { name: 'a:b.pdf' }, at })!)
  const [path] = r.menus[0]!.item.filePaths!
  assert.ok(path!.endsWith('/0/a_b.pdf'))
  assert.equal(await readFile(path!, 'utf8'), '%PDF-1.7 whole')
  assert.equal((await stat(path!)).mode & 0o777, 0o600)
  assert.deepEqual(r.printed, [{ pageSize: 'A4', preferCSSPageSize: true, printBackground: false }])
})

test('a PDF that cannot be made, or of a page that has moved on, is failed', async (t) => {
  const r = rig(t)
  const { sending, asker, folder } = await r.make()
  const pdf = givenShare({ pdf: { name: 'a.pdf' }, at })!
  r.contents.printToPDF = async () => (r.goTo(`${origin}/s/b`), Buffer.from('%PDF'))
  await assert.rejects(sending.send(asker(), pdf), refusal('failed'))
  r.contents.printToPDF = async () => Promise.reject(new Error('no'))
  await assert.rejects(sending.send(asker(), pdf), refusal('failed'))
  assert.deepEqual([await calls(folder), r.menus.length], [[], 0])
})

test('emptied at the start, and of what is older than a day while running; no link is followed', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const r = rig(t)
  const { sending, folder, root } = await r.make()
  const outside = join(root, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'kept'), 'k')
  const name = (n: number) => `local-00000000-0000-0000-0000-00000000000${n}`
  const make = async (n: number, age: number) => {
    const call = join(folder, name(n))
    await mkdir(join(call, '0'), { recursive: true })
    await symlink(outside, join(call, '0', 'link'))
    const then = new Date(Date.now() - age)
    await utimes(call, then, then)
  }
  await make(1, 0)
  await symlink(outside, join(folder, name(2)))
  await sending.prepare()
  assert.deepEqual(await calls(folder), [])
  await make(3, 25 * 3_600_000)
  await make(4, 23 * 3_600_000)
  t.mock.timers.tick(3_600_000)
  while ((await calls(folder)).length > 1) await new Promise(setImmediate)
  assert.deepEqual(await calls(folder), [name(4)])
  assert.equal(await readFile(join(outside, 'kept'), 'utf8'), 'k')
})

test('a link in the folder’s place is left alone, and nothing is sent through it', async (t) => {
  const r = rig(t)
  const { sending, asker, folder, root } = await r.make()
  const outside = join(root, 'outside')
  await mkdir(join(outside, 'local-00000000-0000-0000-0000-000000000001'), { recursive: true })
  await symlink(outside, folder)
  await sending.prepare()
  await assert.rejects(sending.send(asker(), files(file)), refusal('failed'))
  assert.equal((await readdir(outside)).length, 1)
})

test('a file is asked for with the session of the page, and no redirect is followed', async () => {
  const asked: unknown[] = []
  const session = { fetch: async (...given: unknown[]) => (asked.push(given), ok('a')) }
  const { signal } = new AbortController()
  await fileOf(session, `${origin}${file}`, 'desktop/1.0.0 (os macos)', signal)
  assert.deepEqual(asked, [[`${origin}${file}`, { credentials: 'include', redirect: 'error', cache: 'no-store', bypassCustomProtocolHandlers: true, headers: { 'petalbook-client': 'desktop/1.0.0 (os macos)' }, signal }]])
})

test('what the server answers is said as iOS says it', async (t) => {
  const r = rig(t)
  const { sending, asker, folder } = await r.make()
  const cases: [string, number, string, Record<string, string>?][] = [
    ['too_large', 413, '{}'],
    ['offline', 503, '{"error":"not_cached"}'],
    ['failed', 503, '{"error":"unavailable"}'],
    ['failed', 503, `{"error":"not_cached","more":"${'x'.repeat(100_000)}"}`],
    ['failed', 503, 'not json'],
    ['disk_full', 507, '{}'],
    ['gone', 404, '{}'],
    ['failed', 413, '{}', {}],
    ['failed', 507, '{}', {}],
    ['failed', 503, '{"error":"not_cached"}', {}],
  ]
  for (const [code, status, body, headers = ours] of cases) {
    await assert.rejects(sending.send(asker(async () => new Response(body, { status, headers })), files(file)), refusal(code), `${status} ${code}`)
    assert.deepEqual(await calls(folder), [])
  }
})

test('only the errors of the network that are named are offline', async (t) => {
  const r = rig(t)
  const { sending, asker } = await r.make()
  const fails = (message: string) => sending.send(asker(async () => Promise.reject(new Error(message))), files(file))
  for (const name of ['INTERNET_DISCONNECTED', 'NETWORK_CHANGED', 'NAME_NOT_RESOLVED', 'CONNECTION_REFUSED', 'CONNECTION_CLOSED', 'CONNECTION_TIMED_OUT', 'ADDRESS_UNREACHABLE', 'EMPTY_RESPONSE', 'INCOMPLETE_CHUNKED_ENCODING', 'TIMED_OUT'])
    await assert.rejects(fails(`net::ERR_${name}`), refusal('offline'), name)
  for (const name of ['INVALID_URL', 'INVALID_RESPONSE', 'FAILED', 'ACCESS_DENIED', 'HTTP2_PROTOCOL_ERROR', 'CERT_DATE_INVALID']) await assert.rejects(fails(`net::ERR_${name}`), refusal('failed'), name)
})

test('a server that says nothing, or stops in the middle, is offline after a while', async (t) => {
  const r = rig(t, { idle: 100 })
  const { sending, asker, folder } = await r.make()
  const half = () => new ReadableStream({ start: (c) => c.enqueue(Buffer.from('half')) })
  for (const fetch of [() => new Promise<Response>(() => {}), async () => ok(half()), async () => new Response(half(), { status: 503, headers: ours })]) {
    await assert.rejects(sending.send(asker(fetch), files(file)), refusal('offline'))
    assert.deepEqual(await calls(folder), [])
  }
  // Each piece renews the time.
  let sent = 0
  const slow = new ReadableStream({
    async pull(c) {
      await new Promise((resolve) => setTimeout(resolve, 30))
      if (++sent > 8) c.close()
      else c.enqueue(Buffer.from('x'))
    },
  })
  await sending.send(asker(async () => ok(slow)), files(file))
  assert.equal(await readFile(r.menus[0]!.item.filePaths![0]!, 'utf8'), 'xxxxxxxx')
})

test('a new call ends the one before, of its window', async (t) => {
  const r = rig(t)
  const { sending, asker, folder } = await r.make()
  let asked = false
  const ended = assert.rejects(sending.send(asker(() => ((asked = true), new Promise<Response>(() => {}))), files(file)), refusal('failed'))
  while (!asked) await new Promise(setImmediate)
  // One that may not send ends nothing.
  await assert.rejects(sending.send(asker(undefined, { may: async () => false }), files(file)), refusal('denied'))
  assert.equal((await calls(folder)).length, 1)
  await sending.send(asker(), files(file))
  await ended
  assert.deepEqual([(await calls(folder)).length, r.menus.length], [1, 1])
})

test('a menu that never says it closed holds up nothing', async (t) => {
  const r = rig(t)
  const { sending, asker } = await r.make()
  await sending.send(asker(), givenShare(words)!)
  await sending.send(asker(), givenShare(words)!)
  assert.deepEqual([r.menus.length, r.closed], [2, [r.window]])
  // The old one's word, late, is not about the new one.
  r.menus[0]!.options!.callback!()
  await sending.send(asker(), givenShare(words)!)
  assert.deepEqual(r.closed, [r.window, r.window])
  r.menus[2]!.options!.callback!()
  await sending.send(asker(), givenShare(words)!)
  assert.equal(r.closed.length, 2)
})

test('a page that moves within the app before the PDF is made is failed', async (t) => {
  const r = rig(t)
  const { sending, asker, folder } = await r.make()
  const may = async () => (r.goTo(`${origin}/s/b`), true)
  await assert.rejects(sending.send(asker(undefined, { may }), givenShare({ pdf: { name: 'a.pdf' }, at })!), refusal('failed'))
  assert.deepEqual([await calls(folder), r.menus.length], [[], 0])
})

test('a PDF whose name begins with a dot is still a PDF, and not hidden', async (t) => {
  const r = rig(t)
  const { sending, asker } = await r.make()
  for (const [name, kept] of [['.a.pdf', 'a.pdf'], ['.pdf', 'download.pdf']]) {
    await sending.send(asker(), givenShare({ pdf: { name }, at })!)
    assert.ok(r.menus.at(-1)!.item.filePaths![0]!.endsWith(`/0/${kept}`), name)
  }
})

test('a file of the account: the server’s, or below /device the engine’s', async (t) => {
  const r = rig(t)
  const { sending, asker } = await r.make()
  const asked: string[] = []
  // An engine that answers, and one that dies in the middle of its answer.
  const engine = createServer((request, response) => {
    asked.push(`${request.url} ${request.headers.authorization}`)
    const whole = !request.url!.endsWith('/dies')
    response.writeHead(200, { ...ours, ...(request.url!.includes('chunked') ? {} : { 'content-length': '8' }) })
    if (whole) return void response.end('of it all')
    response.write('half', () => setTimeout(() => response.socket!.destroy(), 20))
  })
  t.after(() => engine.close())
  await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve))
  const { port } = engine.address() as AddressInfo
  const kept = { forPage: (request: Parameters<typeof forPage>[1]) => forPage({ port, secret: 'sec' } as Parameters<typeof forPage>[0], request) }
  let server = 0
  const fetch = (path: string, signal: AbortSignal) => accountFile(path, signal, async () => (server++, ok('of the server')), kept)
  const send = (path: string) => sending.send(asker(fetch, { place: 'account' }), files(path))
  await send(file)
  assert.deepEqual([server, asked], [1, []])
  await send('/device/api/spaces/s1/files/whole-chunked')
  assert.deepEqual([server, asked], [1, ['/device/api/spaces/s1/files/whole-chunked Bearer sec']])
  assert.equal(await readFile(r.menus[1]!.item.filePaths![0]!, 'utf8'), 'of it all')
  for (const path of ['/device/api/spaces/s1/files/dies', '/device/api/spaces/s1/files/chunked/dies']) await assert.rejects(send(path), refusal('offline'), path)
  for (const none of [null, { forPage: async () => 'closed' as const }, { forPage: async () => 'stopped' as const }])
    await assert.rejects(sending.send(asker((path, signal) => accountFile(path, signal, async () => ok(''), none)), files('/device/api/spaces/s1/files/a')), refusal('failed'))
})
