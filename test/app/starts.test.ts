import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { quit, trial } from './helpers.ts'

test('starts', async () => {
  const end = Date.now() + Number(process.env['LOOP_MS'] ?? 60_000)
  let count = 0
  let gone = 0
  let failed = 0
  while (Date.now() < end) {
    const app = trial()
    const log = join(app.dir, 'events.log')
    const first = join(app.dir, 'first.cjs')
    writeFileSync(log, '')
    writeFileSync(
      first,
      `const { app } = require('electron')
      const began = Date.now()
      const note = (text) => require('node:fs').appendFileSync(${JSON.stringify(log)}, (Date.now() - began) + ' ' + text + '\\n')
      app.on('child-process-gone', (_event, details) => note('child gone ' + JSON.stringify(details)))
      app.on('web-contents-created', (_event, contents) => {
        const id = contents.id
        for (const name of ['did-start-navigation', 'did-navigate', 'did-fail-load', 'did-finish-load', 'dom-ready', 'destroyed'])
          contents.on(name, (event, a, b) => note(id + ' ' + name + ' ' + String(event?.url ?? a ?? '').replace(/ticket=.*/, 'ticket') + ' ' + (name === 'did-fail-load' ? b : '') + ' pid ' + (contents.isDestroyed() ? 0 : contents.getOSProcessId())))
        contents.on('render-process-gone', (_event, details) => note(id + ' GONE ' + JSON.stringify(details)))
      })`,
    )
    count++
    let trouble = ''
    try {
      await quit(await app.launch({}, [], first))
    } catch (error) {
      failed++
      trouble = String((error as Error).message).slice(0, 3_000)
    }
    const events = readFileSync(log, 'utf8')
    if (events.includes('GONE')) gone++
    if (trouble || events.includes('GONE')) console.log(`START ${count}\n${trouble}\n${events}`)
    try {
      app.clean()
    } catch {
      // The next one has a folder of its own.
    }
  }
  console.log(`STARTS ${count}, a page's process gone in ${gone}, failed ${failed}`)
})
