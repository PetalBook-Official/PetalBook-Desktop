import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { BrowserWindow } from 'electron'
import { Printing } from '../src/main/printing.ts'

type Done = (success: boolean, failureReason: string) => void

// The system's dialog stays open until a job's callback is called.
function make() {
  const failed: BrowserWindow[] = []
  const printing = new Printing((window) => failed.push(window))
  const open = () => {
    const jobs: Done[] = []
    const contents = Object.assign(new EventEmitter(), { print: (_options: object, done: Done) => void jobs.push(done) })
    const window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false })
    return { jobs, contents, window: window as unknown as BrowserWindow }
  }
  return { printing, failed, open }
}

test('a print that fails is told, one that is done or cancelled is not', () => {
  const { printing, failed, open } = make()
  const { window, jobs } = open()
  for (const [success, reason] of [[true, ''], [false, 'Print job canceled'], [false, 'Invalid printer settings'], [false, 'Print job failed']] as const) {
    printing.print(window)
    jobs.at(-1)!(success, reason)
  }
  assert.equal(jobs.length, 4)
  assert.deepEqual(failed, [window, window])
})

test('a window prints again only once its print has ended, each window for itself', () => {
  const { printing, open } = make()
  const one = open()
  const two = open()
  printing.print(one.window)
  printing.print(one.window)
  printing.print(two.window)
  assert.deepEqual([one.jobs.length, two.jobs.length], [1, 1])
  one.jobs[0]!(true, '')
  printing.print(one.window)
  assert.equal(one.jobs.length, 2)
})

test('a page whose process dies, or a window that closes, does not hold Print back', () => {
  const { printing, failed, open } = make()
  const { window, contents, jobs } = open()
  for (const end of [() => contents.emit('render-process-gone'), () => window.emit('closed')]) {
    printing.print(window)
    const before = jobs.length
    end()
    printing.print(window)
    assert.equal(jobs.length, before + 1)
    // What the job given up still says ends nothing and is not told.
    jobs.at(-2)!(false, 'Print job failed')
    printing.print(window)
    assert.equal(jobs.length, before + 1)
    jobs.at(-1)!(true, '')
  }
  assert.deepEqual(failed, [])
  assert.equal(window.listenerCount('closed') + contents.listenerCount('render-process-gone'), 0)
})

// Electron sometimes never calls back, as where another print dialog is open.
test('a new document, or the focus back from elsewhere, lets the window print again', () => {
  const { printing, open } = make()
  const { window, contents, jobs } = open()
  printing.print(window)
  contents.emit('did-navigate')
  printing.print(window)
  assert.equal(jobs.length, 2)
  // A focus with no leaving before it is not the dialog's end.
  window.emit('focus')
  printing.print(window)
  assert.equal(jobs.length, 2)
  window.emit('blur')
  printing.print(window)
  assert.equal(jobs.length, 2)
  window.emit('focus')
  printing.print(window)
  assert.equal(jobs.length, 3)
})

test('a job let go of that still answers is told once, and leaves the newer one alone', () => {
  const { printing, failed, open } = make()
  const { window, contents, jobs } = open()
  // The closing dialog gives the focus back just before it answers.
  printing.print(window)
  window.emit('blur')
  window.emit('focus')
  jobs[0]!(false, 'Print job failed')
  assert.deepEqual(failed, [window])
  printing.print(window)
  contents.emit('did-navigate')
  printing.print(window)
  assert.equal(jobs.length, 3)
  jobs[1]!(false, 'Print job failed')
  jobs[1]!(false, 'Print job failed')
  assert.deepEqual(failed, [window, window])
  // The newer one is still under way.
  printing.print(window)
  assert.equal(jobs.length, 3)
  jobs[2]!(true, '')
  for (const event of ['blur', 'focus', 'closed']) assert.equal(window.listenerCount(event), 0, event)
  for (const event of ['did-navigate', 'render-process-gone']) assert.equal(contents.listenerCount(event), 0, event)
})
