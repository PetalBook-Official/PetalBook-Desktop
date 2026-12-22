import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type TestContext, test } from 'node:test'
import { enterUrl } from '../src/main/enter.ts'

async function listener(t: TestContext, answer: RequestListener) {
  const seen: IncomingMessage[] = []
  const server = createServer((req, res) => {
    seen.push(req)
    answer(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => (server.closeAllConnections(), server.close()))
  return { seen, address: `127.0.0.1:${(server.address() as AddressInfo).port}` }
}

const engine = (t: TestContext) => listener(t, (_req, res) => res.end(JSON.stringify({ ticket: 'a b&c' })))
const ready = (address: string) => ({ address, port: Number(address.split(':')[1]), secret: 'launch-secret', version: 'v0' })

test('a ticket is asked for with the secret and put into the address to enter at', async (t) => {
  const { seen, address } = await engine(t)
  assert.equal(await enterUrl(ready(address)), `http://${address}/app/enter?ticket=a%20b%26c`)
  assert.deepEqual(
    seen.map((r) => [r.method, r.url, r.headers.authorization]),
    [['POST', '/app/ticket', 'Bearer launch-secret']],
  )
})

// In Electron's main process Node's own fetch has thrown this, and the start
// failed with the engine ready.
test("asking for a ticket does not depend on Node's fetch", async (t) => {
  const { address } = await engine(t)
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError("Cannot read properties of undefined (reading 'markResourceTiming')")
  })
  assert.match(await enterUrl(ready(address)), /\/app\/enter\?ticket=/)
})

test('a redirect is not followed, so the secret goes nowhere else', async (t) => {
  const other = await engine(t)
  const moved = await listener(t, (_req, res) => res.writeHead(307, { location: `http://${other.address}/app/ticket` }).end())
  await assert.rejects(enterUrl(ready(moved.address)), /refused a ticket \(HTTP 307\)/)
  assert.equal(other.seen.length, 0)
})

test('a refusal and an engine that does not answer are errors', async (t) => {
  const no = await listener(t, (_req, res) => res.writeHead(401).end())
  await assert.rejects(enterUrl(ready(no.address)), /refused a ticket \(HTTP 401\)/)
  const silent = await listener(t, () => {})
  await assert.rejects(enterUrl(ready(silent.address), 100), /abort/i)
})

// NODE_USE_ENV_PROXY makes Node send its own requests to the environment's
// proxy, also those for this computer.
test("the environment's proxy never sees the engine's address or the secret", async (t) => {
  const { address } = await engine(t)
  const proxy = await listener(t, (_req, res) => res.writeHead(502).end())
  const module = new URL('../src/main/enter.ts', import.meta.url).href
  const code = `const { enterUrl } = await import(${JSON.stringify(module)}); console.log(await enterUrl(${JSON.stringify(ready(address))}))`
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://${proxy.address}`, http_proxy: `http://${proxy.address}` }
  delete env['NO_PROXY']
  delete env['no_proxy']
  const child = spawn(process.execPath, ['--input-type=module', '--eval', code], { env })
  t.after(() => child.kill('SIGKILL'))
  let said = ''
  child.stdout.on('data', (chunk) => (said += chunk))
  child.stderr.on('data', (chunk) => (said += chunk))
  await new Promise((resolve) => child.once('close', resolve))
  assert.match(said, new RegExp(`^http://${address}/app/enter`))
  assert.equal(proxy.seen.length, 0)
})
