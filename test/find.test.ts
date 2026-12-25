import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrowserWindow } from 'electron'
import type { Strings } from '../src/main/strings.ts'
import { fakes, settled, stubElectron } from './electronStub.ts'

const { log, views, children, window, electron } = fakes()
stubElectron(electron)
const { FindBars } = await import('../src/main/find.ts')

let changed = 0
const bars = new FindBars({} as Strings, () => 0, () => void changed++)
const open = () => bars.open(window as unknown as BrowserWindow)
const last = () => views.at(-1)!

test('closing gives the page the focus at once, and the view goes after its fade', async () => {
  open()
  assert.equal(last().ground, '#00000000', 'a box would show behind the fade')
  log.length = 0
  last().say('petalbook:find', 'close')
  assert.deepEqual(log, ['page focus', 'view 1 petalbook:find-leave'])
  assert.equal(bars.bottom(window as unknown as BrowserWindow), null, 'the bar still takes its place')
  await settled()
  assert.equal(children.length, 1, 'the view went before the fade')
  last().say('petalbook:find', 'gone')
  await settled()
  assert.deepEqual(log.slice(2), ['view 1 removed', 'view 1 closed'])
})

test('opening again during the fade leaves one bar', async () => {
  open()
  const first = last()
  first.say('petalbook:find', 'close')
  log.length = 0
  open()
  assert.deepEqual(children, [last()])
  assert.notEqual(last(), first)
  // The old one's page answers late, and nothing happens to the new one.
  first.say('petalbook:find', 'gone')
  await settled()
  assert.deepEqual(children, [last()])
})

test('a bar closed before its page had loaded does not take the focus back', async () => {
  last().say('petalbook:find', 'close')
  last().say('petalbook:find', 'gone')
  open()
  const view = last()
  view.say('petalbook:find', 'close')
  log.length = 0
  view.loaded()
  await settled()
  assert.equal(log.includes(`${view.webContents.name} focus`), false)
})

test('a page that says nothing is not waited for long', async () => {
  open()
  last().say('petalbook:find', 'close')
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.equal(children.length, 0)
})
