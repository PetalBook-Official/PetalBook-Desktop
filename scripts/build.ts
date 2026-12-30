// Builds dist/. With --dev, the development app for the server named by
// PETALBOOK_DEV_SERVER or build/dev-server.json; without it neither is read. With
// PETALBOOK_DEV_ENGINE set, its engine is one that keeps spaces of the server. The
// interface of that engine, and one named in PETALBOOK_DEV_WEB, draw the window's title row.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { bundle } from './bundle.ts'
import { readPins } from './pins.ts'
import { devServer } from './server.ts'
import { channelAddress, type UpdateSource, updateSource } from './updateSource.ts'

const { values } = parseArgs({ options: { dev: { type: 'boolean', default: false } } })
let server: string | null = null
let updates: UpdateSource | null = null
try {
  if (values.dev) server = devServer(process.env, new URL('../build/dev-server.json', import.meta.url))
  updates = updateSource(process.env, new URL('../build/updates.json', import.meta.url))
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  if (updates) updates = { ...updates, address: channelAddress(updates, version) }
  // The development app is another app, which the releases would replace.
  if (values.dev && !updates?.trial) updates = null
} catch (error) {
  console.error((error as Error).message)
  process.exit(1)
}
const ownWeb = Boolean(process.env['PETALBOOK_DEV_WEB'])
const ownEngine = Boolean(process.env['PETALBOOK_DEV_ENGINE'])
const keepsSpaces = readPins().core.accountEngine || ownEngine
await bundle({ server, keepsSpaces, ownWeb, ownEngine, updates, out: fileURLToPath(new URL('../dist', import.meta.url)) })
