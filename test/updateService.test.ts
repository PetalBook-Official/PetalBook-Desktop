// The updater as the app makes it, with Electron and the installer stood in for.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import { publicHalf, signList } from '../scripts/updateList.ts'
import type { Package } from '../src/main/updates/list.ts'

const key = generateKeyPairSync('ed25519').privateKey
const asked: string[] = []
let agent = ''
const packages = (['arm64', 'x64'] as const).map((arch): Package => ({ os: 'mac', arch, name: `PetalBook-1.1.0-mac-${arch}.zip`, size: 10, sha512: 'a'.repeat(128) }))
const list = signList({ v: 1, channel: 'stable', serial: 1, releases: [{ version: '1.1.0', date: '2027-01-01', packages }] }, key)
const app = { runningUnderARM64Translation: false, getVersion: () => '1.0.0' }
const session = {
  fromPartition: () => ({
    setUserAgent: (text: string) => void (agent = text),
    webRequest: { onBeforeSendHeaders: () => {} },
    fetch: async (url: string) => (asked.push(url.split('/').at(-1)!), url.endsWith('.json') ? new Response(list) : new Response(null, { status: 404 })),
  }),
}
const installer = { extension: 'zip', current: async () => null, prepare: async () => {}, install: async () => true, back: async () => true, forget: () => {} }
Object.assign(globalThis, { serviceStub: { app, session, installer }, __UPDATES__: { address: 'https://updates.example', keys: [publicHalf(key)] } })
const stubs: Record<string, string> = {
  electron: 'export const { app, session } = globalThis.serviceStub',
  './here.ts': 'export const installerHere = async () => globalThis.serviceStub.installer\nexport const metered = async () => false',
}
registerHooks({
  resolve: (specifier, context, next) => (specifier in stubs ? { url: `stub:${specifier}`, shortCircuit: true } : next(specifier, context)),
  load: (url, context, next) => (url.startsWith('stub:') ? { format: 'module', source: stubs[url.slice(5)]!, shortCircuit: true } : next(url, context)),
})

test('macOS: an app that runs translated on Apple silicon takes the arm64 package', async (t) => {
  const { makeUpdates } = await import('../src/main/updates/service.ts')
  const own = { platform: process.platform, arch: process.arch }
  const be = (value: object) => Object.entries(value).forEach(([name, each]) => Object.defineProperty(process, name, { value: each, configurable: true }))
  const real = Object.getOwnPropertyDescriptor(process, 'getSystemVersion')
  Object.defineProperty(process, 'getSystemVersion', { value: () => '15.0', configurable: true })
  t.after(() => (be(own), real ? Object.defineProperty(process, 'getSystemVersion', real) : Reflect.deleteProperty(process, 'getSystemVersion')))
  const takes = async (platform: string, arch: string, translated: boolean) => {
    const root = mkdtempSync(join(tmpdir(), 'pb-svc-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    be({ platform, arch })
    app.runningUnderARM64Translation = translated
    asked.length = 0
    const updates = await makeUpdates(root, () => {})
    be(own)
    await updates!.check()
    await updates!.settled()
    updates!.end(() => false)
    return [agent, ...asked.filter((name) => name.endsWith('.zip'))]
  }
  assert.deepEqual(await takes('darwin', 'x64', true), ['PetalBook/1.0.0 (mac; arm64)', 'PetalBook-1.1.0-mac-arm64.zip'])
  assert.deepEqual(await takes('darwin', 'x64', false), ['PetalBook/1.0.0 (mac; x64)', 'PetalBook-1.1.0-mac-x64.zip'])
  assert.deepEqual(await takes('darwin', 'arm64', false), ['PetalBook/1.0.0 (mac; arm64)', 'PetalBook-1.1.0-mac-arm64.zip'])
  // There is no Windows package for arm64.
  assert.deepEqual(await takes('win32', 'x64', true), ['PetalBook/1.0.0 (win; x64)'])
})
