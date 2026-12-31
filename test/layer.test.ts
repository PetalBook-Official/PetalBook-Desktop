import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrowserWindow } from 'electron'
import { fakes, stubElectron } from './electronStub.ts'

const { views, window, electron } = fakes()
stubElectron(electron)
const { Layer } = await import('../src/main/layer.ts')

// The corners of a window without a frame are the system's on macOS and
// Windows, which cut all that is in it. On Linux only the page is cut.
test('a layer has the corners of its window, in every state of it', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  t.after(() => Object.defineProperty(process, 'platform', platform))
  for (const [name, integrated, round] of [['linux', true, 8], ['linux', false, 0], ['darwin', true, 0], ['win32', true, 0]] as const) {
    Object.defineProperty(process, 'platform', { value: name })
    const state = { maximized: false, full: false }
    const heard = new Map<string, () => void>()
    const own = {
      ...window,
      isMaximized: () => state.maximized,
      isFullScreen: () => state.full,
      on: (event: string, handler: () => void) => void heard.set(event, handler),
    }
    new Layer(own as unknown as BrowserWindow, 'start', {}, integrated, () => {})
    const radius = () => views.at(-1)!.radius
    assert.equal(radius(), round, name)
    state.maximized = true
    heard.get('maximize')!()
    assert.equal(radius(), 0, `${name} maximized`)
    state.maximized = false
    heard.get('unmaximize')!()
    assert.equal(radius(), round, `${name} as before`)
    state.full = true
    heard.get('enter-full-screen')!()
    assert.equal(radius(), 0, `${name} in full screen`)
    state.full = false
    heard.get('leave-full-screen')!()
    assert.equal(radius(), round, `${name} after full screen`)
  }
})
