// The page of the list of downloads, as built and in the running app. What the
// shell would say to it is said by the test, so that every state is at hand.
import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import type { Page } from 'playwright-core'
import { type List, listChanged, listChannel, listClosing, type Row, type RowAction } from '../../src/shared/downloads.ts'
import { trial, until } from './helpers.ts'

const words = { lang: 'en-US', title: 'Downloads', empty: 'No downloads', clear: 'Clear Finished', close: 'Close' }
const labels: Record<RowAction, string> = { pause: 'Pause', resume: 'Resume', cancel: 'Cancel', open: 'Open', show: 'Show in Finder', remove: 'Remove' }

function row(id: string, name: string, state: Row['state'], line: string, actions: RowAction[], more: Partial<Row> = {}): Row {
  return { id, name, state, line, actions: actions.map((a) => ({ id: a, label: labels[a], name: `${labels[a]}: ${name}` })), ...more }
}
const running = (id: string, name: string, progress: number | null = 0.25) => row(id, name, 'running', '50 KB of 200 KB', ['pause', 'cancel'], { progress })
const done = (id: string, name: string, line = 'Done · 200 KB') => row(id, name, 'done', line, ['open', 'show', 'remove'])
const failed = (id: string, name: string) => row(id, name, 'failed', 'Cannot continue. Download it again', ['remove'])
const listOf = (rows: Row[]): List => ({ rows, clearable: rows.some((r) => r.state === 'done') })

// The app with its list open on these rows; change() is the shell's next word,
// after which what was pressed is done. later: the first words wait for answer().
async function open(t: TestContext, rows: Row[], later = false) {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await run.electron.evaluate(
    ({ ipcMain, Menu }, [channel, answer, later]) => {
      // As the shell: a press is answered with its row, as it then is.
      const state = { held: [] as (() => void)[], pressed: 0, rows: (answer as { list: { rows: { id: string }[] } }).list.rows }
      Object.assign(globalThis, state, { state })
      ipcMain.removeHandler(channel as string)
      ipcMain.handle(channel as string, (_event, ask, value) => {
        if (ask === 'info') return later ? new Promise((resolve) => Object.assign(globalThis, { answer: () => resolve(answer) })) : answer
        if (ask !== 'act') return null
        state.pressed++
        return new Promise((resolve) => state.held.push(() => resolve(state.rows.find((r) => r.id === (value as string[])[0]) ?? null)))
      })
      const items = Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? [])
      items.find((i) => i.label === 'Downloads')!.click()
    },
    [listChannel, { words, list: listOf(rows) }, later] as const,
  )
  const find = () => run.electron.windows().find((w) => w.url().endsWith('downloads.html'))
  await until(() => find() !== undefined, 'the list')
  const page = find()!
  if (!later) {
    await page.locator('#card.ready').waitFor()
    // Places and sizes are asked about once the card has its own.
    await page.locator('#card').evaluate((card) => Promise.all(card.getAnimations().map((a) => a.finished)).then(() => {}))
  } else {
    // The page is there before it has asked, which on a busy computer takes a while.
    await until(() => run.electron.evaluate(() => 'answer' in globalThis), 'the page asked')
  }
  const change = (rows: Row[]) =>
    run.electron.evaluate(
      ({ webContents }, [channel, list]) => {
        webContents
          .getAllWebContents()
          .find((c) => c.getURL().endsWith('downloads.html'))!
          .send(channel as string, list)
        const { state } = globalThis as unknown as { state: { held: (() => void)[]; rows: unknown[] } }
        state.rows = (list as { rows: unknown[] }).rows
        for (const done of state.held.splice(0)) done()
      },
      [listChanged, listOf(rows)] as const,
    )
  // The shell has heard of so many presses.
  const arrived = (presses: number) => until(() => run.electron.evaluate((_electron, presses) => (globalThis as unknown as { state: { pressed: number } }).state.pressed === presses, presses), `press ${presses}`)
  // What was pressed is done, with nothing new to say of the rows.
  const done = async (presses: number) => {
    await arrived(presses)
    await run.electron.evaluate(() => {
      for (const done of (globalThis as unknown as { state: { held: (() => void)[] } }).state.held.splice(0)) done()
    })
  }
  const answer = () => run.electron.evaluate(() => (globalThis as unknown as { answer(): void }).answer())
  return { page, change, arrived, done, answer, run }
}

// Everything put into the live region from now on, each time as one.
const listen = (page: Page) =>
  page.evaluate(() => {
    const said: string[][] = []
    Object.assign(window, { said })
    new MutationObserver((changes) => {
      const added = changes.flatMap((c) => [...c.addedNodes].map((n) => n.textContent!))
      if (added.length) said.push(added)
    }).observe(document.getElementById('news')!, { childList: true })
  })
const heard = (page: Page) => page.evaluate(() => (window as unknown as { said: string[][] }).said)
const hears = (page: Page, expected: string[][]) =>
  until(async () => JSON.stringify(await heard(page)) === JSON.stringify(expected), `heard: ${JSON.stringify(expected)}`, 5_000).catch(async () => assert.deepEqual(await heard(page), expected))

const item = (page: Page, id: string) => page.locator(`li[data-id="${id}"]`)
const news = (page: Page) => page.locator('#news p').allInnerTexts()
const spoken = async (page: Page, expected: string[]) => {
  await until(async () => JSON.stringify(await news(page)) === JSON.stringify(expected), `spoken: ${expected.join('; ')}`, 5_000).catch(async () => assert.deepEqual(await news(page), expected))
}
const active = (page: Page) => page.evaluate(() => document.activeElement!.getAttribute('aria-label') ?? (document.activeElement as HTMLElement).dataset.id ?? document.activeElement!.tagName)

test('the list and its bars are named for a screen reader', async (t) => {
  const { page } = await open(t, [running('1', 'one.zip'), running('2', 'two.zip', null)])
  assert.equal(await page.getByRole('list').count(), 1)
  assert.equal(await page.getByRole('listitem').count(), 2)
  // Said outright, as the styling takes the list's marks away.
  assert.deepEqual(await page.locator('ul, li').evaluateAll((all) => all.map((e) => e.getAttribute('role'))), ['list', 'listitem', 'listitem'])
  const bar = page.getByRole('progressbar', { name: 'one.zip' })
  assert.equal(await bar.getAttribute('aria-valuenow'), '25')
  // A length that is not known has no value.
  assert.equal(await page.getByRole('progressbar', { name: 'two.zip' }).getAttribute('aria-valuenow'), null)
  assert.equal(await page.locator('#news').getAttribute('aria-live'), 'polite')
})

test('a row that goes leaves the keyboard on the next one', async (t) => {
  const [a, b] = [running('1', 'one.zip'), running('2', 'two.zip')]
  const { page, change } = await open(t, [a, b])
  await page.getByRole('button', { name: 'Cancel: one.zip' }).focus()
  await change([b])
  await until(async () => (await item(page, '1').count()) === 0, 'the row gone')
  assert.equal(await active(page), '2')
  await change([])
  await until(async () => (await active(page)) === 'Close', 'the keyboard on Close')
})

test('the list comes out of its button and goes back in 150 ms, and a row leaves as fast', async (t) => {
  const [a, b] = [running('1', 'one.zip'), running('2', 'two.zip')]
  const { page, change, answer, run } = await open(t, [a, b], true)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.evaluate(() => {
    const moved: unknown[] = []
    Object.assign(window, { moved })
    const animate = Element.prototype.animate
    Element.prototype.animate = function (frames, options) {
      const { duration, easing } = options as KeyframeAnimationOptions
      moved.push([this.tagName, duration, easing, JSON.stringify(frames).includes('scale(0.95)')])
      return animate.call(this, frames, options)
    }
  })
  const moved = () => page.evaluate(() => (window as unknown as { moved: unknown[] }).moved)
  await answer()
  await page.locator('#card.ready').waitFor()
  assert.deepEqual(await moved(), [['MAIN', 150, 'cubic-bezier(.22,1,.36,1)', true]])
  // Its button is at the right, above it.
  assert.match(await page.locator('#card').evaluate((e) => getComputedStyle(e).transformOrigin), /^\d+(\.\d+)?px -6px$/)
  await change([a])
  await until(async () => (await item(page, '2').count()) === 0, 'the row gone')
  await run.electron.evaluate(({ webContents }, channel) => {
    webContents.getAllWebContents().find((c) => c.getURL().endsWith('downloads.html'))!.send(channel)
  }, listClosing)
  await until(async () => (await moved()).length === 3, 'the list leaving')
  assert.deepEqual((await moved()).slice(1), [['LI', 150, 'ease-in', false], ['MAIN', 150, 'ease-out', true]])
})

test('reduced motion: rows come and go at once', async (t) => {
  const [a, b] = [running('1', 'one.zip'), running('2', 'two.zip')]
  const { page, change } = await open(t, [a])
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const moving = () => page.evaluate(() => document.getAnimations().filter((x) => (x as Animation & { effect: KeyframeEffect }).effect.target!.tagName === 'LI').length)
  await change([b, a])
  await item(page, '2').waitFor()
  assert.equal(await moving(), 0)
  await change([a])
  // Nothing to wait for: the row is away with the message that says so.
  await page.evaluate(() => new Promise(requestAnimationFrame))
  assert.equal(await item(page, '2').count(), 0)
})

test('an end is spoken: a row that finishes, one that arrives failed, and a file found gone', async (t) => {
  const a = running('1', 'one.pdf')
  const { page, change } = await open(t, [a])
  await change([{ ...a, line: '60 KB of 200 KB' }])
  await change([done('1', 'one.pdf')])
  await spoken(page, ['one.pdf, Done · 200 KB'])
  // Refused while its place was being chosen.
  await change([failed('2', 'two.pdf'), done('1', 'one.pdf')])
  await spoken(page, ['two.pdf, Cannot continue. Download it again'])
  // Open was pressed, and the file is not there: the state stays.
  await change([failed('2', 'two.pdf'), done('1', 'one.pdf', 'The file was moved or deleted')])
  await spoken(page, ['one.pdf, The file was moved or deleted'])
  // Two at once are both told.
  await change([failed('3', 'three.pdf'), failed('4', 'four.pdf')])
  await spoken(page, ['three.pdf, Cannot continue. Download it again', 'four.pdf, Cannot continue. Download it again'])
})

test('a list that opens with a failed row says it, and leaves the finished ones be', async (t) => {
  const { page } = await open(t, [failed('2', 'two.pdf'), done('1', 'one.pdf')])
  await spoken(page, ['two.pdf, Cannot continue. Download it again'])
})

test('Resume that cannot be carried out: the reason is spoken', async (t) => {
  const lost = row('1', 'one.zip', 'disconnected', 'Connection lost', ['resume', 'cancel'], { progress: 0.5 })
  const { page, change, arrived } = await open(t, [lost])
  await page.getByRole('button', { name: 'Resume: one.zip' }).click()
  await arrived(1)
  await change([{ ...lost, note: 'PetalBook stopped on this device. Restart it to continue' }])
  await spoken(page, ['one.zip, PetalBook stopped on this device. Restart it to continue'])
})

test('two words directly after one another are both told, together', async (t) => {
  const [a, b] = [running('1', 'one.pdf'), running('2', 'two.pdf')]
  const { page, change } = await open(t, [a, b])
  // Past the wait for the first words.
  await page.waitForTimeout(400)
  await listen(page)
  await change([a, done('2', 'two.pdf')])
  await change([done('1', 'one.pdf'), done('2', 'two.pdf')])
  await hears(page, [['two.pdf, Done · 200 KB', 'one.pdf, Done · 200 KB']])
})

test('Open that ends with the same line as before says it again', async (t) => {
  const { page, done: finish } = await open(t, [{ ...done('1', 'one.pdf', 'The file was moved or deleted'), note: 'This file cannot be continued, so it started again' }])
  await listen(page)
  await page.getByRole('button', { name: 'Open: one.pdf' }).click()
  await finish(1)
  await hears(page, [['one.pdf, The file was moved or deleted']])
  await page.getByRole('button', { name: 'Show in Finder: one.pdf' }).click()
  await finish(2)
  await hears(page, [['one.pdf, The file was moved or deleted'], ['one.pdf, The file was moved or deleted']])
})

test('a second press of Resume says the reason again', async (t) => {
  const lost = row('1', 'one.zip', 'disconnected', 'Connection lost', ['resume', 'cancel'], { progress: 0.5 })
  const why = 'one.zip, PetalBook stopped on this device. Restart it to continue'
  const { page, change, arrived, done: finish } = await open(t, [lost])
  await listen(page)
  await page.getByRole('button', { name: 'Resume: one.zip' }).click()
  await arrived(1)
  await change([{ ...lost, note: 'PetalBook stopped on this device. Restart it to continue' }])
  await hears(page, [[why]])
  await page.getByRole('button', { name: 'Resume: one.zip' }).click()
  await finish(2)
  await hears(page, [[why], [why]])
})

test('the first words wait until the page has been there a moment', async (t) => {
  const { page, answer } = await open(t, [failed('2', 'two.pdf')], true)
  await page.evaluate(() => {
    const news = document.getElementById('news')!
    // Taken before the page has its answer, so before it begins to wait.
    const at: { asked: number; empty?: boolean; said?: number } = { asked: performance.now() }
    Object.assign(window, { at })
    new MutationObserver(() => (at.empty ??= news.childNodes.length === 0)).observe(document.getElementById('card')!, { attributeFilter: ['class'] })
    new MutationObserver(() => (at.said ??= performance.now())).observe(news, { childList: true })
  })
  await answer()
  const at = () => page.evaluate(() => (window as unknown as { at: { asked: number; empty?: boolean; said?: number } }).at)
  await until(async () => (await at()).said !== undefined, 'said')
  const { asked, empty, said } = await at()
  assert.equal(empty, true, 'something was said as the page became ready')
  assert.ok(said! - asked >= 199, `${said! - asked} ms`)
})

test('a compressed archive with a name written from the right keeps both its extensions, in order', async (t) => {
  const name = 'نسخة احتياطية'
  const { page } = await open(t, [done('1', `${name}.tar.gz`)])
  const tail = item(page, '1').locator('.tail')
  assert.deepEqual([await item(page, '1').locator('.stem').textContent(), await tail.textContent()], [name, '.tar.gz'])
  // Drawn from the left as written.
  const lefts = await tail.evaluate((span) =>
    Array.from({ length: span.textContent!.length }, (_, i) => {
      const range = document.createRange()
      range.setStart(span.firstChild!, i)
      range.setEnd(span.firstChild!, i + 1)
      return range.getBoundingClientRect().left
    }),
  )
  assert.deepEqual(lefts, lefts.toSorted((a, b) => a - b))
  const stem = await item(page, '1').locator('.stem').evaluate((s) => s.getBoundingClientRect().right)
  assert.ok(lefts[0]! >= stem - 1, 'after the name')
})

test('a name in Arabic is read in its order; a long one keeps its extension in sight', async (t) => {
  const name = 'تقرير الميزانية السنوية للشركة'
  const long = `${name} ${name} ${name}`
  const { page } = await open(t, [done('1', `${name}.pdf`), done('2', `${long}.pdf`)])
  const parts = (id: string) =>
    item(page, id)
      .locator('.name > span')
      .evaluateAll((spans) => spans.map((s) => ({ text: s.textContent, dir: s.getAttribute('dir'), left: s.getBoundingClientRect().left, right: s.getBoundingClientRect().right, cut: s.scrollWidth > s.clientWidth })))
  for (const [id, stem] of [['1', name], ['2', long]] as const) {
    const [first, last] = await parts(id)
    // Cut nowhere but before the extension: letters stay joined and in order.
    assert.deepEqual([first!.text, first!.dir, last!.text, last!.dir], [stem, 'auto', '.pdf', 'auto'])
    assert.ok(last!.left >= first!.right - 1, `.pdf after the name: ${JSON.stringify([first, last])}`)
    assert.equal(first!.cut, id === '2')
    const edge = await item(page, id).locator('.name').evaluate((n) => n.getBoundingClientRect().right)
    assert.ok(last!.right <= edge + 1, 'the extension in sight')
  }
})

test('forced colours: the progress bar is still there', async (t) => {
  const paused = row('2', 'two.zip', 'paused', 'Paused', ['resume', 'cancel'], { progress: 0.5 })
  const { page } = await open(t, [running('1', 'one.zip'), paused])
  await page.emulateMedia({ forcedColors: 'active' })
  const seen = await page.locator('.bar').evaluateAll((bars) =>
    bars.map((bar) => ({
      border: getComputedStyle(bar).borderTopStyle,
      fill: getComputedStyle(bar.firstElementChild!).backgroundColor,
      ground: getComputedStyle(document.getElementById('card')!).backgroundColor,
      height: bar.firstElementChild!.getBoundingClientRect().height,
    })),
  )
  assert.equal(seen.length, 2)
  for (const bar of seen) {
    assert.equal(bar.border, 'solid')
    assert.notEqual(bar.fill, bar.ground)
    assert.notEqual(bar.fill, 'rgba(0, 0, 0, 0)')
    assert.ok(bar.height >= 4, `${bar.height}`)
  }
})

test('Tab meets Open and Show before Remove, as the shell gives them', async (t) => {
  const { page } = await open(t, [done('1', 'one.pdf')])
  await page.locator('#close').focus()
  const met: string[] = []
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Tab')
    met.push(await active(page))
  }
  assert.deepEqual(met, ['Open: one.pdf', 'Show in Finder: one.pdf', 'Remove: one.pdf'])
})
