import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, type TestContext, test } from 'node:test'
import { NoticeState } from '../src/main/noticeState.ts'

function make(t: TestContext, platform: NodeJS.Platform = 'darwin', supported = true) {
  const dir = mkdtempSync(join(tmpdir(), 'notice-state-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'notices.json')
  const told: string[] = []
  const open = () => new NoticeState({ file, platform, supported: () => supported, changed: (state) => told.push(state) })
  return { file, told, open }
}

test('unknown before any notice, then as the last one went; told only as it changes', (t) => {
  const { told, open } = make(t)
  const state = open()
  assert.equal(state.state(), 'unknown')
  for (const shown of [true, true, false, false, true]) state.took(shown)
  assert.equal(state.state(), 'on')
  assert.deepEqual(told, ['on', 'off', 'on'])
})

test('it is there after a restart; a damaged or missing file is unknown', (t) => {
  const { file, told, open } = make(t, 'win32')
  open().took(false)
  assert.equal(open().state(), 'off')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { v: 1, state: 'off' })
  open().took(false)
  assert.deepEqual(told, ['off'])
  for (const damaged of ['', 'nonsense', 'null', '{"v":2,"state":"on"}', '{"v":1,"state":"maybe"}']) {
    writeFileSync(file, damaged)
    assert.equal(open().state(), 'unknown', damaged)
  }
  rmSync(file)
  assert.equal(open().state(), 'unknown')
})

test('a result that cannot be kept is still answered and told', (t) => {
  const { file, told, open } = make(t)
  writeFileSync(file, '')
  const state = new NoticeState({ file: join(file, 'under-a-file'), platform: 'win32', supported: () => true, changed: (s) => told.push(s) })
  state.took(false)
  assert.equal(state.state(), 'off')
  assert.deepEqual(told, ['off'])
  assert.equal(open().state(), 'unknown')
})

// There, that the desktop's service took a notice does not say that it showed it.
test('Linux never says on, and a notice that was taken ends off', (t) => {
  const { told, open } = make(t, 'linux')
  const state = open()
  state.took(true)
  assert.equal(state.state(), 'unknown')
  state.took(false)
  assert.equal(state.state(), 'off')
  state.took(true)
  assert.equal(state.state(), 'unknown')
  assert.deepEqual(told, ['off', 'unknown'])
})

test('where the system has no notices it is off', (t) => {
  const { told, open } = make(t, 'linux', false)
  assert.equal(open().state(), 'off')
  assert.deepEqual(told, [])
})

test('a result that could not be written is written at the next notice', (t) => {
  const { file, told } = make(t)
  writeFileSync(file, '')
  const under = join(file, 'notices.json')
  const state = new NoticeState({ file: under, platform: 'darwin', supported: () => true, changed: (s) => told.push(s) })
  state.took(false)
  rmSync(file)
  state.took(false)
  assert.deepEqual(JSON.parse(readFileSync(under, 'utf8')), { v: 1, state: 'off' })
  assert.deepEqual(told, ['off'])
})

// There 'show' comes as soon as the call was taken, and 'failed' may follow it.
test('Windows counts a notice as shown once it has not failed for a moment', (t) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => mock.timers.reset())
  const { told, open } = make(t, 'win32')
  const state = open()
  state.took(true)
  assert.equal(state.state(), 'unknown')
  mock.timers.tick(1999)
  assert.deepEqual(told, [])
  mock.timers.tick(1)
  assert.equal(state.state(), 'on')
  state.took(false)
  // Each refused one: show, then failed. Off throughout.
  for (let i = 0; i < 3; i++) {
    state.took(true)
    mock.timers.tick(100)
    state.took(false)
    mock.timers.tick(5000)
  }
  assert.deepEqual(told, ['on', 'off'])
  // The moment is counted from the newest one.
  state.took(true)
  mock.timers.tick(1500)
  state.took(true)
  mock.timers.tick(1500)
  assert.equal(state.state(), 'off')
  mock.timers.tick(500)
  assert.equal(state.state(), 'on')
})

test('waiting for that moment does not keep the app alive', (t) => {
  const { open } = make(t, 'win32')
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
  const before = timers()
  const state = open()
  state.took(true)
  assert.equal(timers(), before)
  state.took(false)
})

// Its first notice makes macOS ask the person, and fails while they are asked.
test('on macOS the first notice that fails says nothing, also after a restart; the second does', (t) => {
  const { file, told, open } = make(t)
  open().took(false)
  assert.equal(open().state(), 'unknown')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { v: 1, state: 'unknown', failed: true })
  assert.deepEqual(told, [])
  const state = open()
  state.took(false)
  assert.equal(state.state(), 'off')
  state.took(true)
  // Known to have worked: the next failure counts at once.
  state.took(false)
  assert.deepEqual(told, ['off', 'on', 'off'])
})

test('on macOS a first notice that fails and then one that is shown say on alone', (t) => {
  const { told, open } = make(t)
  const state = open()
  state.took(false)
  state.took(true)
  assert.equal(open().state(), 'on')
  assert.deepEqual(told, ['on'])
})

// The person may have turned them on in the system's settings meanwhile, which nothing says.
test('off is unknown once the app comes to the front again, until the next notice', (t) => {
  const { file, told, open } = make(t)
  const state = open()
  state.cameBack()
  assert.deepEqual(told, [])
  state.took(true)
  state.cameBack()
  assert.equal(state.state(), 'on')
  state.took(false)
  state.cameBack()
  state.cameBack()
  assert.equal(state.state(), 'unknown')
  assert.deepEqual(told, ['on', 'off', 'unknown'])
  // Not macOS's first question any more: the next failure counts, also after a restart.
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { v: 1, state: 'unknown', failed: true })
  const again = open()
  again.took(false)
  assert.equal(again.state(), 'off')
})

test('where the system has no notices it stays off as the app comes to the front', (t) => {
  const { told, open } = make(t, 'linux', false)
  const state = open()
  state.cameBack()
  assert.equal(state.state(), 'off')
  assert.deepEqual(told, [])
})
