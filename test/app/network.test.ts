// What leaves the app, and to whom.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { enginePids, newPage, port, quit, skipWelcome, trial, type, until } from './helpers.ts'

async function listener(t: TestContext, at: number) {
  const seen: { line: string; cookie: string | undefined }[] = []
  const server = createServer((req: IncomingMessage, res) => {
    seen.push({ line: `${req.method} ${req.url}`, cookie: req.headers.cookie })
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(at, '127.0.0.1', resolve))
  t.after(() => (server.closeAllConnections(), server.close()))
  return { seen, port: (server.address() as AddressInfo).port }
}

test('the launch secret goes to the engine and to no other port', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  const other = await listener(t, 0)
  await run.page.evaluate((port) => {
    document.body.append(Object.assign(new Image(), { src: `http://127.0.0.1:${port}/pic.png` }))
  }, other.port)
  await until(() => other.seen.length > 0, 'the picture asked for')
  assert.deepEqual(other.seen, [{ line: 'GET /pic.png', cookie: undefined }])
  // The engine still gets it.
  assert.equal(await run.page.evaluate(async () => (await fetch('/api/spaces')).status), 200)
  await quit(run)
})

test('with no engine the page sends nothing to whoever takes its port', async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch()
  await skipWelcome(run.page)
  await newPage(run.page, 'Private title')
  const [pid] = await enginePids(run.electron)
  assert.ok(pid)
  const crash = run.electron.waitForEvent('window')
  process.kill(pid, 'SIGKILL')
  await crash
  const other = await listener(t, port(app.data))
  await type(run.page, ' Private text.')
  await run.page.waitForTimeout(6_000)
  assert.deepEqual(other.seen, [])
})

test('a first start calls no other host and fetches no dictionary', async (t) => {
  const app = trial()
  t.after(app.clean)
  const log = join(app.dir, 'net.json')
  const run = await app.launch({}, [`--log-net-log=${log}`])
  // The shell's own pages are in the default session.
  await run.electron.evaluate(({ Menu }) => {
    const edit = Menu.getApplicationMenu()?.items.find((i) => i.label === 'Edit')
    edit?.submenu?.items.find((i) => i.label.startsWith('Find'))?.click()
  })
  await run.page.waitForTimeout(8_000)
  const files = readdirSync(app.data, { recursive: true, encoding: 'utf8' })
  assert.deepEqual(files.filter((f) => f.endsWith('.bdic')), [])
  await quit(run)
  const hosts = new Set([...readFileSync(log, 'utf8').matchAll(/"url":"(?:https?|wss?):\/\/([^/:"]+)/g)].map((m) => m[1]))
  assert.deepEqual([...hosts], ['127.0.0.1'])
})
