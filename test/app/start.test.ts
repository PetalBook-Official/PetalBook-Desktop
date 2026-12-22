// Starts that do not go straight through.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { _electron } from 'playwright-core'
import { appRoot, args, port, trial, until } from './helpers.ts'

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
  assert.deepEqual(saved.previousPorts, [first])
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
  const opened = electron.waitForEvent('window')
  await view.locator('#restart').click().catch(() => {})
  const page = await opened
  await page.waitForSelector('h1')
  await electron.close()
})
