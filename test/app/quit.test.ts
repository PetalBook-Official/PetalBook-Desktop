// Quit, a killed shell and a killed engine, with text just typed (apps.md §6.7).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { appRoot, args, editorText, enginePids, listening, newPage, port, quit, skipWelcome, trial, type, until, uncaught } from './helpers.ts'

// A process and all that came from it.
function tree(pid: number): number[] {
  const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').split(' ').filter(Boolean).map(Number)
  return [pid, ...children.flatMap(tree)]
}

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
  process.kill(run.pid, 'SIGKILL')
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
  await until(async () => (await view.locator('#title').innerText()) === 'PetalBook stopped unexpectedly', 'the title')
  // The card is in the middle of the window.
  await until(async () => {
    const content = await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getContentSize()[1]!)
    const card = await view.evaluate(() => {
      const { y, height } = document.querySelector('main')!.getBoundingClientRect()
      return y + height / 2
    })
    return Math.abs(card - content / 2) <= 1
  }, 'the card in the middle')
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

test('the engine stops in the middle of typing: the view waits, and a space does not press Restart', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await newPage(run.page, 'Typing on')
  await type(run.page, ' Before.')
  const [pid] = await enginePids(run.electron)
  assert.ok(pid)
  const crash = run.electron.waitForEvent('window')
  const views = () => run.electron.evaluate(({ webContents }) => webContents.getAllWebContents().filter((c) => c.getURL().endsWith('crash.html')).length)
  // Playwright's own keys do not pass through the shell as a keyboard's do.
  const press = (key: string) =>
    run.electron.evaluate(({ BrowserWindow }, key) => {
      const page = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith('http:'))!.webContents
      const keyCode = key === ' ' ? 'Space' : key
      page.sendInputEvent({ type: 'keyDown', keyCode })
      page.sendInputEvent({ type: 'char', keyCode: key })
      page.sendInputEvent({ type: 'keyUp', keyCode })
    }, key)
  await press('x')
  process.kill(pid, 'SIGKILL')
  for (const letter of ' and on and on and on') {
    await press(letter)
    assert.equal(await views(), 0, 'the view came while typing')
    await run.page.waitForTimeout(100)
  }
  const view = await crash
  await view.locator('#restart').waitFor()
  assert.ok((await editorText(run.page)).includes('and on and on and on'))
  await until(async () => (await view.evaluate(() => document.activeElement?.id)) === 'title', 'the title in focus')
  await view.keyboard.press('Space')
  await view.keyboard.press('Enter')
  await view.waitForTimeout(500)
  assert.equal(await view.locator('#restart').innerText(), 'Restart')
  // From there the keyboard still reaches the buttons.
  for (const id of ['quit', 'copy', 'restart']) {
    await view.keyboard.press('Tab')
    assert.equal(await view.evaluate(() => document.activeElement?.id), id)
  }
  // "Copied" is shorter; the buttons stay where they are.
  const place = async () => (await view.locator('#quit').boundingBox())!.x
  const before = await place()
  await view.locator('#copy').click()
  await until(async () => (await view.locator('#copy').innerText()) === 'Copied', 'the answer')
  assert.equal(await place(), before)
})

test('the system ends the session and waits for nothing: the text is offered at the next start', { skip: process.platform !== 'linux' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  const path = new URL(await newPage(run.page, 'Forced end')).pathname
  await type(run.page, ' Typed without a pause')
  await run.page.keyboard.type(' until the very end.')
  const all = tree(run.electron.process().pid!)
  // A forced shutdown: Windows ends the process as soon as it has been told.
  await run.electron
    .evaluate(({ BrowserWindow }, all) => {
      const window = BrowserWindow.getAllWindows()[0]!
      window.emit('query-session-end', { reasons: ['critical'], preventDefault: () => {} })
      window.emit('session-end', { reasons: ['critical'] })
      for (const pid of all.toReversed()) process.kill(pid, 'SIGKILL')
    }, all)
    .catch(() => {})
  await run.exited
  run = await app.launch()
  await run.page.goto(new URL(path, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('until the very end.'), 'the typed text')
  await quit(run)
})

test('everything ends at once in the middle of typing: all but the last seconds are offered at the next start', { skip: process.platform !== 'linux' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  const path = new URL(await newPage(run.page, 'No warning')).pathname
  await type(run.page, ' The first words')
  // Without a pause, so that nothing is sent to the engine.
  for (let i = 0; i < 40; i++) {
    await run.page.keyboard.type('.')
    await run.page.waitForTimeout(100)
  }
  const all = tree(run.electron.process().pid!)
  for (const pid of all) process.kill(pid, 'SIGSTOP')
  for (const pid of all) process.kill(pid, 'SIGKILL')
  await run.exited
  run = await app.launch()
  await run.page.goto(new URL(path, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('The first words..........'), 'the typed text')
  await quit(run)
})

test('text that stays unsent is put on disk once after the last key, not over and over', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  const path = new URL(await newPage(run.page, 'Left alone')).pathname
  await run.electron.evaluate(({ session }) => {
    const places = session.fromPartition('persist:local')
    const flush = places.flushStorageData.bind(places)
    places.flushStorageData = () => {
      ;(globalThis as { flushes?: number }).flushes = ((globalThis as { flushes?: number }).flushes ?? 0) + 1
      flush()
    }
  })
  const flushes = () => run.electron.evaluate(() => (globalThis as { flushes?: number }).flushes ?? 0)
  const [pid] = await enginePids(run.electron)
  assert.ok(pid)
  process.kill(pid, 'SIGKILL')
  let before = 0
  for (const words of [' Nobody sends this.', ' Nor these last words.']) {
    await type(run.page, words)
    await until(async () => (await flushes()) > before, `written after "${words}"`)
    // The page is asked every two seconds; the last key may be told of only then.
    await run.page.waitForTimeout(2_500)
    before = await flushes()
    await run.page.waitForTimeout(5_000)
    assert.equal(await flushes(), before, 'written again with nobody typing')
  }
  if (process.platform !== 'linux') return
  // That one time was enough.
  const all = tree(run.electron.process().pid!)
  for (const pid of all) process.kill(pid, 'SIGSTOP')
  for (const pid of all) process.kill(pid, 'SIGKILL')
  await run.exited
  run = await app.launch()
  await run.page.goto(new URL(path, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Nor these last words.'), 'the typed text')
  await quit(run)
})

test('the session ends with several windows open: the app holds it up once, not once for each', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await newPage(run.page, 'Many windows')
  for (let i = 0; i < 2; i++) {
    const opened = run.electron.waitForEvent('window')
    await run.page.evaluate(() => void window.open('/', '_blank', 'noopener'))
    await (await opened).waitForSelector('h1')
  }
  await type(run.page, ' Typed just before.')
  await run.page.waitForTimeout(100)
  const held = await run.electron.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows()
    return windows.map((window) => {
      const start = Date.now()
      window.emit('session-end', { reasons: ['critical'] })
      return Date.now() - start
    })
  })
  t.diagnostic(`held up for ${held.join(', ')} ms`)
  assert.equal(held.length, 3)
  // The first takes more than its second on a slow machine.
  assert.ok(held[0]! >= 900 && held[1]! + held[2]! < 900, `${held.join(', ')} ms`)
  await run.exited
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

test('app.json cannot be written: the window still closes, with the text', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  const path = new URL(await newPage(run.page, 'No settings')).pathname
  // A folder in the way of the file: writing fails, also for root.
  mkdirSync(join(app.data, 'app.json.tmp'))
  await run.electron.evaluate(({ BrowserWindow, dialog }) => {
    dialog.showErrorBox = () => ((globalThis as { boxes?: number }).boxes = ((globalThis as { boxes?: number }).boxes ?? 0) + 1)
    BrowserWindow.getAllWindows()[0]?.setSize(1000, 700)
  })
  await run.page.waitForTimeout(1_000)
  assert.equal(await run.electron.evaluate(() => (globalThis as { boxes?: number }).boxes ?? 0), 0)
  await type(run.page, ' Typed on a full disk.')
  await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close()).catch(() => {})
  await Promise.race([run.exited, new Promise((resolve) => setTimeout(resolve, 15_000))])
  assert.equal(await listening(port(app.data)), false, 'the engine still runs')
  await run.exited
  rmSync(join(app.data, 'app.json.tmp'), { recursive: true })
  run = await app.launch()
  await run.page.goto(new URL(path, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Typed on a full disk.'), 'the typed text')
  await quit(run)
})

test('Quit, then Keep Open, with no engine: the card is still there, and Restart works', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await newPage(run.page, 'Keep')
  const [pid] = await enginePids(run.electron)
  assert.ok(pid)
  const crash = run.electron.waitForEvent('window')
  process.kill(pid, 'SIGKILL')
  await type(run.page, ' Unsent.')
  const view = await crash
  await view.locator('#restart').waitFor()
  await run.electron.evaluate(({ dialog, app }) => {
    dialog.showMessageBox = (async () => {
      ;(globalThis as { asked?: boolean }).asked = true
      return { response: 0, checkboxChecked: false }
    }) as never
    app.quit()
  })
  await until(() => run.electron.evaluate(() => (globalThis as { asked?: boolean }).asked === true), 'the question', 10_000)
  await view.waitForTimeout(500)
  assert.equal(view.isClosed(), false)
  assert.equal(await view.locator('#title').innerText(), 'PetalBook stopped unexpectedly')
  await view.locator('#restart').click().catch(() => {})
  await until(() => view.isClosed(), 'the card gone')
  await until(async () => (await run.page.evaluate(async () => (await fetch('/api/spaces')).status).catch(() => 0)) === 200, 'the page let in again')
  // The text that only the page had is sent, and nothing is asked at the end.
  await until(async () => (await run.page.locator('body').innerText()).includes('Draft saved'), 'the draft saved')
  await quit(run)
})

test('the engine stops while the unsent text is asked about: kept open, the card is there', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await run.page.evaluate(() => window.addEventListener('beforeunload', (e) => e.preventDefault()))
  await run.page.locator('h1').first().click({ force: true })
  await run.electron.evaluate(({ dialog, app }) => {
    const held = globalThis as { asked?: boolean; keep?: () => void }
    dialog.showMessageBox = (() => ((held.asked = true), new Promise((resolve) => (held.keep = () => resolve({ response: 0, checkboxChecked: false }))))) as never
    app.quit()
  })
  await until(() => run.electron.evaluate(() => (globalThis as { asked?: boolean }).asked === true), 'the question')
  const [pid] = await enginePids(run.electron)
  process.kill(pid!, 'SIGKILL')
  await until(async () => (await enginePids(run.electron)).length === 0, 'the engine gone')
  await run.electron.evaluate(() => (globalThis as { keep?: () => void }).keep!())
  const view = () => run.electron.windows().find((w) => w.url().endsWith('crash.html') && !w.isClosed())
  await until(() => view() !== undefined, 'the card')
  await until(async () => (await view()!.locator('#title').innerText()) === 'PetalBook stopped unexpectedly', 'what it says')
  await run.electron
    .evaluate(({ dialog, app }) => {
      dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as never
      app.quit()
    })
    .catch(() => {})
  await run.exited
})

test('the system shuts down while the question is open: nobody has to answer', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await run.page.evaluate(() => window.addEventListener('beforeunload', (e) => e.preventDefault()))
  await run.page.locator('h1').first().click({ force: true })
  await run.electron.evaluate(({ dialog, app }) => {
    dialog.showMessageBox = (() => ((globalThis as { asked?: boolean }).asked = true, new Promise(() => {}))) as never
    app.quit()
  })
  await until(() => run.electron.evaluate(() => (globalThis as { asked?: boolean }).asked === true), 'the question')
  const before = Date.now()
  const held = await run.electron.evaluate(({ powerMonitor }) => {
    let held = false
    powerMonitor.emit('shutdown', { preventDefault: () => (held = true) })
    return held
  })
  assert.equal(held, true)
  await Promise.race([run.exited, new Promise((_, no) => setTimeout(() => no(new Error('still running after 12 s')), 12_000))])
  t.diagnostic(`ended ${Date.now() - before} ms after the shutdown`)
  assert.equal(await listening(port(app.data)), false)
})

test('Windows is asked to wait only for text the engine does not have', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  const path = new URL(await newPage(run.page, 'Session end')).pathname
  const ending = () =>
    run.electron.evaluate(({ BrowserWindow }) => {
      let waits = false
      BrowserWindow.getAllWindows()[0]?.emit('query-session-end', { preventDefault: () => (waits = true) })
      return waits
    })
  await type(run.page, ' Saved.')
  await until(async () => (await run.page.locator('body').innerText()).includes('Draft saved'), 'the draft saved')
  await run.page.waitForTimeout(2_500)
  assert.equal(await ending(), false, 'all is saved')
  // The app must still be there: another program may stop the shutdown.
  await run.page.waitForTimeout(500)
  assert.equal(await listening(port(app.data)), true)
  await run.page.keyboard.type(' Not yet saved.')
  await run.page.waitForTimeout(150)
  assert.equal(await ending(), true, 'text is unsent')
  await run.exited
  run = await app.launch()
  await run.page.goto(new URL(path, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Not yet saved.'), 'the text')
  await quit(run)
})

test('started again while a stuck engine holds up the quit: it comes back', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  const mark = join(app.dir, 'relaunched')
  await run.electron.evaluate(({ app }, mark) => {
    const { writeFileSync } = process.getBuiltinModule('node:fs')
    app.relaunch = () => (writeFileSync(mark, ''), true)
  }, mark)
  const [pid] = await enginePids(run.electron)
  assert.ok(pid)
  process.kill(pid, 'SIGSTOP')
  await run.electron.evaluate(({ app }) => app.quit())
  await until(async () => (await run.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 0, 'the windows closed')
  const second = spawn(createRequire(import.meta.url)('electron') as string, ['.', ...args(app.data)], { cwd: appRoot, stdio: 'ignore' })
  assert.equal(await new Promise((resolve) => second.once('exit', resolve)), 0)
  await run.exited
  assert.equal(existsSync(mark), true)
  assert.equal(await listening(port(app.data)), false)
})

test('a page whose process died is reloaded or closed, as the person says', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await run.electron.evaluate(({ BrowserWindow, dialog }) => {
    dialog.showMessageBox = (async (_window: unknown, options: { message: string }) => {
      ;(globalThis as { asked?: string }).asked = options.message
      return { response: 0, checkboxChecked: false }
    }) as never
    BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer()
  })
  await until(() => run.electron.evaluate(() => (globalThis as { asked?: string }).asked === 'This page stopped working.'), 'the message')
  await until(
    () =>
      run.electron.evaluate(async ({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0]?.webContents
        return !!contents && !contents.isCrashed() && (await contents.executeJavaScript("document.querySelector('h1') !== null"))
      }),
    'the page back',
  )
})

test('quit with the engine stopped: nothing is thrown as the windows go', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  const thrown = await uncaught(run)
  const [pid] = await enginePids(run.electron)
  assert.ok(pid)
  const crash = run.electron.waitForEvent('window')
  process.kill(pid, 'SIGKILL')
  await (await crash).waitForSelector('#restart')
  await quit(run)
  assert.deepEqual(thrown, [])
})
