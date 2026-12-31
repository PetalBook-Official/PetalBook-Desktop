import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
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
  const { file, told, open } = make(t)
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
  const state = new NoticeState({ file: join(file, 'under-a-file'), platform: 'darwin', supported: () => true, changed: (s) => told.push(s) })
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
