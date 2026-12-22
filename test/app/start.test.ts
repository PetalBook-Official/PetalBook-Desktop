// Starts that do not go straight through.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { _electron } from 'playwright-core'
import { appRoot, args, editorText, enginePids, newPage, placePage, port, quit, skipWelcome, trial, type, until } from './helpers.ts'

const engine = join(
  appRoot,
  'vendor-bin',
  `${process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'}-${process.arch}`,
  'engine',
  process.platform === 'win32' ? 'petalbook-engine.exe' : 'petalbook-engine',
)

test('a port that another program took is given up for a new one, which is kept', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  const first = port(app.data)
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  const other = createServer()
  await new Promise<void>((resolve) => other.listen(first, '127.0.0.1', resolve))
  t.after(() => other.close())
  run = await app.launch()
  const saved = JSON.parse(readFileSync(join(app.data, 'app.json'), 'utf8'))
  assert.notEqual(saved.port, first)
  assert.equal(saved.previousPorts, undefined)
  assert.match(run.page.url(), new RegExp(`:${saved.port}/`))
})

test('an engine that cannot start: the crash view, a report without data paths, then Restart', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await run.electron.evaluate(({ app }) => app.quit()).catch(() => {})
  await run.exited
  // Another engine holds the data directory.
  const holder = spawn(engine, ['serve', '--data', app.data, '--listen', '127.0.0.1:0', '--app-launch'], { stdio: 'pipe' })
  t.after(() => holder.kill('SIGKILL'))
  holder.stdin.write(`${randomBytes(32).toString('base64url')}\n`)
  await new Promise((resolve) => holder.stdout.once('data', resolve))

  const electron = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron') as string,
    cwd: appRoot,
    chromiumSandbox: true,
    args: ['.', ...args(app.data)],
  })
  const child = electron.process()
  t.after(() => child.kill('SIGKILL'))
  const view = await electron.firstWindow()
  await until(async () => (await view.locator('#title').innerText()) === 'The local engine could not start', 'the crash view', 60_000)
  await view.locator('#copy').click()
  await until(async () => (await view.locator('#copy').innerText()) === 'Copied', 'copied')
  const report = await electron.evaluate(({ clipboard }) => clipboard.readText())
  t.diagnostic(report)
  assert.match(report, /^PetalBook /)
  assert.match(report, /State: crashed/)
  assert.equal(report.includes(app.dir), false, 'a data path in the report')

  holder.stdin.end()
  await new Promise((resolve) => holder.once('exit', resolve))
  await view.locator('#restart').click().catch(() => {})
  await placePage(electron)
  await electron.close()
})

test('what the page kept under the old port is there under the new one', async (t) => {
  const app = trial()
  t.after(app.clean)
  let run = await app.launch()
  await skipWelcome(run.page)
  const path = new URL(await newPage(run.page, 'Moving')).pathname
  const [pid] = await enginePids(run.electron)
  assert.ok(pid)
  const crash = run.electron.waitForEvent('window')
  process.kill(pid, 'SIGKILL')
  await type(run.page, ' Kept in the page only.')
  await crash
  await run.page.waitForTimeout(2_000)
  const first = port(app.data)
  // The port goes to another program before the restart: the open page moves.
  const seen: string[] = []
  const other = createHttpServer((req, res) => (seen.push(`${req.method} ${req.url}`), res.end()))
  await new Promise<void>((resolve) => other.listen(first, '127.0.0.1', resolve))
  t.after(() => (other.closeAllConnections(), other.close()))
  const view = run.electron.windows().find((w) => w.url().endsWith('crash.html'))!
  await view.locator('#restart').click().catch(() => {})
  await until(() => port(app.data) !== first && run.page.url().includes(`:${port(app.data)}/`), 'the page at the new port', 30_000)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Kept in the page only.'), 'the text at the new port')
  await run.page.evaluate(() => localStorage.setItem('pb.trial', 'kept'))
  await quit(run)

  // And at a fresh start.
  const second = port(app.data)
  const third = createHttpServer((req, res) => (seen.push(`${req.method} ${req.url}`), res.end()))
  await new Promise<void>((resolve) => third.listen(second, '127.0.0.1', resolve))
  t.after(() => (third.closeAllConnections(), third.close()))
  run = await app.launch()
  assert.notEqual(port(app.data), second)
  assert.equal(await run.page.evaluate(() => localStorage.getItem('pb.trial')), 'kept')
  await run.page.goto(new URL(path, run.page.url()).href)
  await run.page.locator('.ProseMirror').waitFor()
  await until(async () => (await editorText(run.page)).includes('Kept in the page only.'), 'the text after the second move')
  assert.deepEqual(seen, [], 'nothing was sent to the program on the old port')
  await quit(run)
})

test('a data folder that cannot be made: the message, and no process left (Linux)', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  // A file where the folder should be.
  writeFileSync(app.data, '')
  const child = spawn(createRequire(import.meta.url)('electron') as string, ['.', ...args(join(app.data, 'inside'))], {
    cwd: appRoot,
    env: { ...process.env, TMPDIR: app.dir, ELECTRON_ENABLE_LOGGING: '1' },
  })
  t.after(() => child.kill('SIGKILL'))
  let said = ''
  child.stderr.on('data', (chunk) => (said += chunk))
  if (process.platform === 'linux') {
    const code = await new Promise((resolve, reject) => {
      child.once('exit', (code, signal) => resolve(code ?? signal))
      setTimeout(() => reject(new Error(`still running after 15 s: ${said}`)), 15_000).unref()
    })
    t.diagnostic(`ended with ${code}`)
  } else {
    // The box waits for a person, whom there is none of here: that the app ends
    // after it is in docs/checklist.md.
    await until(() => said.includes('cannot use its data folder'), 'the message')
  }
  assert.match(said, /cannot use its data folder/)
  assert.equal(said.includes('JavaScript error'), false)
})

test('a slow start says that it is starting', { skip: process.platform === 'win32' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  await quit(await app.launch())
  // Another engine holds the data directory; the shell tries for a while.
  const holder = spawn(engine, ['serve', '--data', app.data, '--listen', '127.0.0.1:0', '--app-launch'], { stdio: 'pipe' })
  t.after(() => holder.kill('SIGKILL'))
  holder.stdin.write(`${randomBytes(32).toString('base64url')}\n`)
  await new Promise((resolve) => holder.stdout.once('data', resolve))
  const electron = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron') as string,
    cwd: appRoot,
    chromiumSandbox: true,
    args: ['.', ...args(app.data)],
  })
  const child = electron.process()
  t.after(() => child.kill('SIGKILL'))
  const view = await electron.firstWindow()
  await until(async () => (await view.locator('#title').innerText()) === 'Starting PetalBook…', 'the starting view')
  assert.equal(await view.locator('#restart').isVisible(), false)
  assert.equal(await view.locator('#quit').isVisible(), true)
  holder.stdin.end()
  await placePage(electron)
  await until(async () => (await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 1, 'the starting view gone')
  await electron.close()
})
