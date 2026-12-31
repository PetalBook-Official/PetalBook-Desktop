import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fill, iconOf, leftText, quitWords, Rate, rowOf, sizeText, unfinished, wordsOf, type Entry } from '../src/main/downloadText.ts'
import { strings } from '../src/main/strings.ts'

const { en, zh } = strings
const entry = (more: Partial<Entry> = {}): Entry => ({
  id: '1', name: 'a.pdf', state: 'running', received: 1_000_000, total: 4_000_000, speed: null, restarted: false, failure: null, openable: false, problem: null, ...more,
})
const ids = (e: Entry) => rowOf(e, en, 'darwin').actions.map((a) => a.id)

test('places are filled by name, and both languages have the same places', () => {
  assert.equal(fill('{a} of {b}, {a}', { a: 1, b: 'two' }), '1 of two, 1')
  assert.equal(fill('{a}', { a: '$& {a}' }), '$& {a}')
  const places = (text: string) => [...new Set(text.match(/\{\w+\}/g))].sort()
  for (const key of Object.keys(en) as (keyof typeof en)[]) {
    // One of something needs no number in English and has one in Chinese.
    if (!key.endsWith('One')) assert.deepEqual(places(zh[key]), places(en[key]), key)
  }
})

test('sizes count in thousands, with one decimal below ten', () => {
  const cases: [number, string][] = [
    [0, '0 B'], [7, '7 B'], [999, '999 B'], [1000, '1.0 KB'], [1540, '1.5 KB'], [9949, '9.9 KB'], [9960, '10 KB'],
    [12_345, '12 KB'], [999_499, '999 KB'], [999_500, '1.0 MB'], [5_000_000, '5.0 MB'], [2_500_000_000, '2.5 GB'], [3_200_000_000_000, '3200 GB'],
  ]
  for (const [bytes, text] of cases) assert.equal(sizeText(bytes), text, String(bytes))
})

test('the speed is of the last five seconds, and unknown before two', () => {
  const rate = new Rate()
  assert.equal(rate.add(0, 0), null)
  assert.equal(rate.add(1_999, 1_999), null)
  assert.equal(rate.add(2_000, 2_000), 1_000)
  // Ten times as fast: after five seconds nothing of the slow start is left.
  for (let at = 3_000; at <= 7_000; at += 1_000) rate.add(at, 2_000 + (at - 2_000) * 10)
  assert.equal(rate.add(8_000, 62_000), 10_000)
  // Started again from the beginning.
  assert.equal(rate.add(9_000, 100), null)
  assert.equal(rate.add(11_000, 2_100), 1_000)
  rate.reset()
  assert.equal(rate.add(12_000, 5_000), null)
  // Nothing comes: no time can be told.
  assert.equal(rate.add(20_000, 5_000), null)
})

test('the time left, in seconds, minutes or hours', () => {
  assert.equal(leftText(0.2, en), 'About 1 sec left')
  assert.equal(leftText(59, en), 'About 59 sec left')
  assert.equal(leftText(61, en), 'About 1 min left')
  assert.equal(leftText(3_599, en), 'About 1 hr left')
  assert.equal(leftText(7_300, zh), '剩余约 2 小时')
  assert.equal(leftText(120, zh), '剩余约 2 分钟')
  assert.equal(leftText(5, zh), '剩余约 5 秒')
})

test('a row says where its download is', () => {
  const line = (more: Partial<Entry>, s = en) => rowOf(entry(more), s, 'darwin').line
  assert.equal(line({}), '1.0 MB of 4.0 MB')
  assert.equal(line({ speed: 100_000 }), '1.0 MB of 4.0 MB · About 30 sec left')
  assert.equal(line({ speed: 100_000 }, zh), '已下载 1.0 MB，共 4.0 MB · 剩余约 30 秒')
  assert.equal(line({ total: 0, speed: 100_000 }), '1.0 MB downloaded')
  assert.equal(line({ state: 'paused', speed: 5 }), 'Paused · 1.0 MB of 4.0 MB')
  assert.equal(line({ state: 'waiting' }), 'Waiting for the network · 1.0 MB of 4.0 MB')
  assert.equal(line({ state: 'disconnected' }), 'Connection lost')
  assert.equal(line({ state: 'disconnected', received: 0 }), 'Connection lost. Continuing starts from the beginning')
  assert.equal(line({ state: 'saving' }), 'Saving…')
  assert.equal(line({ state: 'saving' }, zh), '正在保存…')
  assert.equal(line({ state: 'done', received: 4_000_000 }), 'Done · 4.0 MB')
  assert.equal(line({ state: 'done', problem: 'missing' }), 'The file was moved or deleted')
  assert.equal(line({ state: 'done', problem: 'changed' }), 'The file has changed and cannot be opened here')
  assert.equal(line({ state: 'done', problem: 'changed' }, zh), '文件内容已更改，无法直接打开')
  assert.equal(line({ state: 'done', problem: 'system' }), 'The system could not open this file')
  assert.equal(line({ state: 'done', problem: 'system' }, zh), '系统无法打开此文件')
  assert.equal(line({ state: 'failed', failure: 'again' }), 'Cannot continue. Download it again')
  assert.equal(line({ state: 'failed', failure: 'space' }), 'Not enough disk space')
  assert.equal(line({ state: 'failed', failure: 'save' }, zh), '无法保存到所选位置')
  assert.equal(rowOf(entry(), en, 'darwin').note, undefined)
  assert.equal(rowOf(entry({ restarted: true }), en, 'darwin').note, 'This file cannot be continued, so it started again')
  // Of a file that is there it says nothing.
  for (const state of ['saving', 'done'] as const) assert.equal(rowOf(entry({ restarted: true, state }), en, 'darwin').note, undefined, state)
})

test('a bar only while there is something to measure', () => {
  const row = (more: Partial<Entry>) => rowOf(entry(more), en, 'darwin')
  for (const state of ['running', 'paused', 'waiting', 'disconnected'] as const) {
    assert.equal(row({ state }).progress, 0.25, state)
    assert.equal(row({ state, total: 0 }).progress, null, state)
  }
  assert.equal(row({ received: 5_000_000 }).progress, 1)
  assert.equal(row({ state: 'saving' }).progress, null)
  assert.equal('progress' in row({ state: 'done' }), false)
  assert.equal('progress' in row({ state: 'failed', failure: 'save' }), false)
})

test('the actions of each state, named with the file', () => {
  assert.deepEqual(ids(entry()), ['pause', 'cancel'])
  assert.deepEqual(ids(entry({ state: 'waiting' })), ['pause', 'cancel'])
  assert.deepEqual(ids(entry({ state: 'paused' })), ['resume', 'cancel'])
  assert.deepEqual(ids(entry({ state: 'disconnected' })), ['resume', 'cancel'])
  assert.deepEqual(ids(entry({ state: 'saving' })), ['cancel'])
  assert.deepEqual(ids(entry({ state: 'done' })), ['show', 'remove'])
  assert.deepEqual(ids(entry({ state: 'done', openable: true })), ['open', 'show', 'remove'])
  assert.deepEqual(ids(entry({ state: 'failed', failure: 'again' })), ['remove'])
  assert.deepEqual(rowOf(entry(), en, 'darwin').actions[0], { id: 'pause', label: 'Pause', name: 'Pause: a.pdf' })
  assert.deepEqual(rowOf(entry(), zh, 'darwin').actions[1], { id: 'cancel', label: '取消', name: '取消：a.pdf' })
  const show = (platform: NodeJS.Platform, s = en) => rowOf(entry({ state: 'done' }), s, platform).actions[0]!.label
  assert.deepEqual([show('darwin'), show('win32'), show('linux')], ['Show in Finder', 'Show in Folder', 'Show in File Manager'])
  assert.deepEqual([show('darwin', zh), show('win32', zh), show('linux', zh)], ['在访达中显示', '在文件夹中显示', '在文件管理器中显示'])
  const row = rowOf(entry(), en, 'darwin')
  assert.deepEqual([row.id, row.name, row.state], ['1', 'a.pdf', 'running'])
})

test('the icon tells the most pressing state', () => {
  const of = (list: Partial<Entry>[], seen = false) => iconOf(list.map(entry), seen)
  assert.deepEqual(of([]), { state: 'none', progress: null })
  assert.deepEqual(of([{ state: 'done' }]), { state: 'done', progress: null })
  assert.deepEqual(of([{ state: 'done' }, { state: 'done' }], true), { state: 'idle', progress: null })
  assert.deepEqual(of([], true), { state: 'none', progress: null })
  assert.equal(of([{ state: 'failed' }], true).state, 'attention')
  assert.equal(of([{ state: 'disconnected' }, {}], true).state, 'attention')
  assert.equal(of([{ state: 'paused' }, {}, { state: 'done' }], true).state, 'active')
  for (const state of ['waiting', 'saving'] as const) assert.equal(of([{ state }, { state: 'paused' }]).state, 'active')
  assert.deepEqual(of([{ state: 'paused' }, { state: 'done' }]), { state: 'paused', progress: 0.25 })
  assert.equal(of([{ received: 1, total: 10 }, { received: 29, total: 30, state: 'paused' }, { state: 'done' }, { state: 'failed', total: 0 }]).progress, 0.75)
  assert.equal(of([{}, { total: 0 }]).progress, null)
  assert.deepEqual(['running', 'paused', 'waiting', 'disconnected', 'saving', 'done', 'failed'].map((state) => unfinished(state as Entry['state'])), [true, true, true, true, true, false, false])
})

test('the fixed words of the list, and the question at quitting', () => {
  assert.deepEqual(wordsOf('zh', zh), { lang: 'zh-CN', title: '下载', empty: '没有下载', clear: '清除已完成', close: '关闭' })
  assert.deepEqual(wordsOf('en', en), { lang: 'en-US', title: 'Downloads', empty: 'No downloads', clear: 'Clear Finished', close: 'Close' })
  assert.deepEqual(quitWords(1, en), {
    message: '1 download is not finished.', detail: 'Quitting cancels it and deletes what has been downloaded.', keep: 'Keep Downloading', quit: 'Quit Anyway',
  })
  assert.equal(quitWords(3, en).message, '3 downloads are not finished.')
  assert.equal(quitWords(3, en).detail, 'Quitting cancels them and deletes what has been downloaded.')
  assert.equal(quitWords(1, zh).message, '还有 1 个下载未完成。')
  assert.equal(quitWords(2, zh).detail, '退出后，这些下载会被取消，已下载的部分会删除。')
})

test('an app folder that cannot be used, and a resume with the engine stopped, have their own words', () => {
  assert.equal(rowOf(entry({ state: 'failed', failure: 'folder' }), en, 'darwin').line, 'PetalBook cannot use its downloads folder')
  assert.equal(rowOf(entry({ state: 'failed', failure: 'folder' }), zh, 'darwin').line, 'PetalBook 无法使用自己的下载文件夹')
  const note = (more: Partial<Entry>, s = en) => rowOf(entry(more), s, 'darwin').note
  assert.equal(note({ state: 'disconnected', engineStopped: 'disconnected' }), 'PetalBook stopped on this device. Restart it to continue')
  assert.equal(note({ state: 'paused', engineStopped: 'paused' }, zh), '此设备上的 PetalBook 已停止，重新启动后才能继续')
  assert.equal(note({ state: 'running', engineStopped: 'paused' }), undefined)
})
