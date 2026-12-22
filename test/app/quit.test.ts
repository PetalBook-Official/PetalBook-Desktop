// Quit, a killed shell and a killed engine, with text just typed (apps.md §6.7).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { editorText, enginePids, listening, newPage, port, skipWelcome, trial, type, until } from './helpers.ts'

test('type and quit at once: the text is there at the next start, and no engine is left', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  const address = await newPage(run.page, 'Quitting')
  const path = new URL(address).pathname
  await type(run.page, ' Typed just before quitting.')
  const before = Date.now()
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  t.diagnostic(`quit with text just typed took ${Date.now() - before} ms`)
  assert.equal(await listening(port(app.data)), false)

  run = await app.launch()
  await run.page.goto(new URL(path, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Typed just before quitting.'), 'the typed text')

  // Closing the last window quits too.
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close()).catch(() => {})
  await run.exited
  assert.equal(await listening(port(app.data)), false)
})

test('the shell killed while typing: the engine is gone within a second', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await newPage(run.page, 'Killed shell')
  await type(run.page, ' Typing when the shell dies.')
  assert.equal(await listening(port(app.data)), true)
  run.electron.process().kill('SIGKILL')
  const ms = await until(async () => !(await listening(port(app.data))), 'the engine gone', 5_000)
  t.diagnostic(`the engine was gone after ${ms} ms`)
  assert.ok(ms < 1_000, `${ms} ms`)
})

test('the engine killed while typing: crash view, Restart, the same page with the text', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  const address = await newPage(run.page, 'Killed engine')
  await type(run.page, ' Sent to the engine.')
  // Long enough for the draft to have gone out.
  await run.page.waitForTimeout(5_000)
  const [pid] = await enginePids(run.electron)
  assert.ok(pid)
  const crash = run.electron.waitForEvent('window')
  process.kill(pid, 'SIGKILL')
  await run.page.keyboard.type(' Typed with no engine.')
  const view = await crash
  await view.locator('#restart').waitFor()
  await until(async () => (await view.locator('#title').innerText()) === 'The local engine stopped', 'the title')
  await run.page.waitForTimeout(3_000)
  const closed = view.waitForEvent('close')
  // The view goes while the click is still being confirmed.
  await view.locator('#restart').click().catch(() => {})
  await closed
  await run.page.locator('.ProseMirror').waitFor()
  assert.equal(run.page.url(), address)
  await until(async () => {
    const text = await editorText(run.page)
    return text.includes('Sent to the engine.') && text.includes('Typed with no engine.')
  }, 'both texts on screen')
  // The page is told to try again; the restarted engine takes the text.
  await until(async () => (await run.page.locator('body').innerText()).includes('Draft saved'), 'the draft saved after the restart')
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited

  run = await app.launch()
  await run.page.goto(new URL(new URL(address).pathname, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Typed with no engine.'), 'the text typed with no engine')
})

test('quit anyway with no engine: the text is offered at the next start, as the question says', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  const address = await newPage(run.page, 'Only local')
  const [pid] = await enginePids(run.electron)
  assert.ok(pid)
  const crash = run.electron.waitForEvent('window')
  process.kill(pid, 'SIGKILL')
  await type(run.page, ' Never reached an engine.')
  await crash
  await run.page.waitForTimeout(3_000)
  await run.electron
    .evaluate(({ dialog, app }) => {
      dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as never
      app.quit()
    })
    .catch(() => {})
  await run.exited

  run = await app.launch()
  await run.page.goto(new URL(new URL(address).pathname, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Never reached an engine.'), 'the local copy')
})

test('a page that will not close is asked about: keep it open, or quit anyway', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await run.page.evaluate(() => window.addEventListener('beforeunload', (e) => e.preventDefault()))
  // The page needs a gesture before its refusal counts.
  await run.page.locator('h1').first().click({ force: true })
  await run.electron.evaluate(({ dialog, app }) => {
    const seen: string[] = []
    ;(globalThis as { seen?: string[] }).seen = seen
    dialog.showMessageBox = (async (_window: unknown, options: { buttons: string[] }) => {
      seen.push(options.buttons.join('/'))
      return { response: 0, checkboxChecked: false }
    }) as never
    app.quit()
  })
  await until(async () => (await run.electron.evaluate(() => (globalThis as { seen?: string[] }).seen?.length)) === 1, 'the question')
  assert.equal(await listening(port(app.data)), true)
  assert.deepEqual(await run.electron.evaluate(() => (globalThis as { seen?: string[] }).seen), ['Keep Open/Quit Anyway'])
  await run.electron
    .evaluate(({ dialog, app }) => {
      dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as never
      app.quit()
    })
    .catch(() => {})
  await run.exited
  assert.equal(await listening(port(app.data)), false)
})

test('SIGTERM quits in the same orderly way', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  run.electron.process().kill('SIGTERM')
  await run.exited
  assert.equal(await listening(port(app.data)), false)
})
