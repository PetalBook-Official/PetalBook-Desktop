// What is sent to another app, on macOS. The system's menu never opens: what it
// would be given is written down in its place.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { skipWelcome, trial } from './helpers.ts'

test('text and a PDF of the page go to the menu, and the PDF is whole', { skip: process.platform !== 'darwin' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  // Before the app's own code, which then gets this ShareMenu for Electron's.
  const stand = join(app.dir, 'shareMenu.cjs')
  writeFileSync(stand, `
    const Module = require('node:module')
    const load = Module._load
    globalThis.given = []
    class ShareMenu {
      constructor(item) { this.item = item }
      popup(options) { globalThis.given.push(this.item); options.callback() }
      closePopup() {}
    }
    Module._load = function (request, ...rest) {
      const got = load.call(this, request, ...rest)
      if (request !== 'electron') return got
      const all = Object.getOwnPropertyDescriptors(got)
      all.ShareMenu = { enumerable: true, value: ShareMenu }
      return Object.defineProperties({}, all)
    }
  `)
  const run = await app.launch({}, [], stand)
  await skipWelcome(run.page)
  await run.electron.evaluate(({ BrowserWindow }) => {
    // The window need not be in front of whoever's screen this is.
    for (const window of BrowserWindow.getAllWindows()) window.isFocused = () => true
  })
  const call = (payload: object) =>
    run.page.evaluate((payload) => (window as unknown as { petalbookShell: { call(name: string, payload: object): Promise<unknown> } }).petalbookShell.call('share.open', payload), payload)
  const at = { x: 10, y: 10, width: 20, height: 20 }
  await call({ text: 'hello', at })
  await call({ text: 'with a link', url: 'https://example.org', at })
  await call({ pdf: { name: 'page.pdf' }, at })

  const given = await run.electron.evaluate(() => (globalThis as unknown as { given: { filePaths?: string[] }[] }).given)
  const folder = join(app.data, 'sending')
  const [made] = readdirSync(folder)
  const path = join(folder, made!, '0', 'page.pdf')
  assert.deepEqual(given.slice(0, 2), [{ texts: ['hello'] }, { texts: ['with a link'], urls: ['https://example.org/'] }])
  assert.equal(given.length, 3)
  assert.deepEqual(given[2]!.filePaths!.map((p) => realpathSync(p)), [realpathSync(path)])
  const pdf = readFileSync(path)
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
  assert.match(pdf.subarray(-32).toString(), /%%EOF/)
})
