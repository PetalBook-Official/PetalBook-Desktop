import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrowserWindow } from 'electron'
import type { CrashHost } from '../src/main/crashView.ts'
import { fakes, settled, stubElectron } from './electronStub.ts'

const { log, views, window, electron } = fakes()
stubElectron(electron)
const { CrashView } = await import('../src/main/crashView.ts')

test('the blur fades with the card, and is taken away once the card has left', async () => {
  const crash = new CrashView({ windows: () => [window as unknown as BrowserWindow], stripHeight: () => 0, changed: () => {} } as unknown as CrashHost)
  crash.show('crashed')
  await settled()
  log.length = 0
  crash.drop()
  await settled()
  assert.deepEqual(log, ['page unblurring', 'view 1 petalbook:crash-leave'])
  views[0]!.say('petalbook:crash', 'gone')
  await settled()
  assert.ok(log.includes('view 1 removed'))
  // Both rules: the one that blurred and the one that faded it.
  assert.equal(log.filter((l) => l === 'page blur removed').length, 2)
  assert.ok(log.indexOf('page blur removed') > log.indexOf('view 1 removed'), log.join(', '))
})
