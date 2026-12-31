import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { type Notice, Notices, noticesOf, often, systemShow } from '../src/main/notices.ts'

const words = (n: number) => `${n} new`
const todo = (id: string, title: string, more: object = {}) => ({ id, kind: 'todo', ref: 'S', at: '2026-12-22T09:00:00Z', payload: { title, space: 'Home', page: 'P', ...more } })
const invite = (id: string) => ({ id, kind: 'invite', ref: 'S', at: '2026-12-22T09:00:00Z', payload: { space: 'Secret' } })

function make() {
  const state = { front: '', isOpen: false, count: 0, items: [] as object[], asked: [] as string[], shown: [] as (Notice & { click(): void })[], closed: [] as string[], opened: [] as string[] }
  const notices = new Notices({
    show(notice, { clicked }) {
      state.shown.push({ ...notice, click: clicked })
      return { close: () => state.closed.push(notice.id) }
    },
    inFront: (place) => state.front === place,
    open: (place, path) => state.opened.push(`${place} ${path}`),
    isOpen: () => state.isOpen,
    ask: async (path) => {
      state.asked.push(path)
      return path.endsWith('/unread') ? { count: state.count } : { items: state.items }
    },
    words,
  })
  return { notices, state }
}
const minute = async () => {
  mock.timers.tick(often)
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => mock.timers.enable({ apis: ['setInterval'] }))
afterEach(() => mock.timers.reset())

test('a to-do is named with its space, of the rest it is said how many', () => {
  assert.deepEqual(noticesOf([invite('a'), todo('b', 'Rent'), invite('c')], 3, 7, words), [
    { id: 'b', title: 'Rent', body: 'Home', path: '/s/S/p/P' },
    { id: 'a', title: '2 new', body: '', path: '/notifications' },
  ])
  assert.deepEqual(noticesOf([todo('b', 'Rent', { pageGone: true })], 1, 1, words), [{ id: 'b', title: 'Rent', body: '', path: '/todos' }])
  assert.deepEqual(noticesOf([], 1, 4, words), [{ id: 'unread-4', title: '1 new', body: '', path: '/notifications' }])
})

test('what several windows find is shown once, and not while one of that place is in front', () => {
  const { notices, state } = make()
  const notice = { id: 'a', title: 'Rent', body: '', path: '/todos' }
  notices.show('account', notice)
  notices.show('account', notice)
  assert.equal(state.shown.length, 1)
  state.front = 'account'
  notices.show('account', { ...notice, id: 'b' })
  state.front = 'local'
  notices.show('account', { ...notice, id: 'b' })
  assert.equal(state.shown.length, 1)
  notices.show('account', { ...notice, id: 'c' })
  assert.equal(state.shown.length, 2)
  state.shown[0]!.click()
  assert.deepEqual(state.opened, ['account /todos'])
})

test('without a window the app looks itself, from what the page counted last', async () => {
  const { notices, state } = make()
  notices.watch(true, 2)
  state.isOpen = true
  await minute()
  assert.deepEqual(state.asked, [])
  state.isOpen = false
  state.count = 2
  await minute()
  assert.deepEqual(state.asked, ['/api/notifications/unread'])
  state.count = 3
  state.items = [todo('n1', 'Rent'), invite('old')]
  await minute()
  assert.deepEqual(state.shown.map((n) => [n.title, n.body]), [['Rent', 'Home']])
  await minute()
  assert.equal(state.shown.length, 1)
})

test('it asks nothing once the person turned notices off or signed out, and takes away what it showed', async () => {
  const { notices, state } = make()
  await minute()
  notices.watch(true, 0)
  notices.watch(false, 0)
  await minute()
  assert.deepEqual(state.asked, [])
  notices.watch(true, 0)
  notices.show('account', { id: 'a', title: 'Rent', body: '', path: '/todos' })
  notices.show('local', { id: 'b', title: 'Problem', body: '', path: '/todos' })
  notices.forget()
  await minute()
  assert.deepEqual(state.asked, [])
  assert.deepEqual(state.closed, ['a'])
})

test('an answer that comes after the sign-out shows nothing', async () => {
  const { notices, state } = make()
  notices.watch(true, 0)
  state.count = 1
  state.items = [todo('n1', 'Rent')]
  const looking = notices.look()
  notices.forget()
  await looking
  assert.deepEqual(state.shown, [])
})

// Also where the system has notices of the app off, or has not been asked: it shows none and says 'failed'.
test('a notice the system refuses is gone, as one that is closed; how each went is said', () => {
  for (const event of ['failed', 'close']) {
    const heard = new Map<string, (...of: unknown[]) => void>()
    const done: string[] = []
    const { close } = systemShow(
      { on: (name: string, listener: () => void) => heard.set(name, listener), show: () => done.push('show'), close: () => done.push('close') },
      { clicked: () => done.push('clicked'), gone: () => done.push('gone') },
      (shown) => done.push(`shown ${shown}`),
    )
    heard.get(event)?.({}, 'Notifications are not allowed for this application')
    heard.get('click')?.()
    close()
    assert.deepEqual(done, ['show', ...(event === 'failed' ? ['shown false'] : []), 'gone', 'clicked', 'close'], event)
  }
  const heard = new Map<string, () => void>()
  const said: boolean[] = []
  systemShow({ on: (name: string, listener: () => void) => heard.set(name, listener), show: () => {}, close: () => {} }, { clicked: () => {}, gone: () => {} }, (shown) => said.push(shown))
  heard.get('show')!()
  assert.deepEqual(said, [true])
})

test('a notice the system refuses at once is not kept', () => {
  const closed: string[] = []
  const notices = new Notices({
    show: (notice, { gone }) => {
      gone()
      return { close: () => closed.push(notice.id) }
    },
    inFront: () => false,
    open: () => {},
    isOpen: () => false,
    ask: async () => null,
    words,
  })
  notices.show('account', { id: 'a', title: 'Rent', body: '', path: '/todos' })
  notices.forget()
  assert.deepEqual(closed, [])
})
