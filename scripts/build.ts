// Builds dist/: the app for the server in build/server.json, or, for a candidate, in
// PETALBOOK_ORIGIN. With --dev, the development app for the server named by
// PETALBOOK_DEV_SERVER or build/dev-server.json; without it neither is read. With
// --without-server the app has this computer's pages alone, as test/app runs it. With
// PETALBOOK_DEV_ENGINE set, its engine is one that keeps spaces of the server. The
// interface of that engine, and one named in PETALBOOK_DEV_WEB, draw the window's title row.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { bundle, type Build } from './bundle.ts'
import { readPins } from './pins.ts'
import { devServer, serverFor } from './server.ts'
import { channelAddress, type UpdateSource, updateSource } from './updateSource.ts'
import { isOfficial } from './web.ts'

const { values } = parseArgs({ options: { dev: { type: 'boolean', default: false }, 'without-server': { type: 'boolean', default: false } } })
let server: string | null = null
let build: Build = 'development'
let updates: UpdateSource | null = null
try {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  updates = updateSource(process.env, new URL('../build/updates.json', import.meta.url))
  if (values.dev) server = devServer(process.env, new URL('../build/dev-server.json', import.meta.url))
  else if (!values['without-server']) ({ server, build } = serverFor(version, process.env, new URL('../build/server.json', import.meta.url), updates?.trial))
  if (updates) updates = { ...updates, address: channelAddress(updates, version) }
  // The development app is another app, which the releases would replace.
  if (build === 'development' && !updates?.trial) updates = null
  const web = fileURLToPath(new URL('../vendor-bin/web', import.meta.url))
  if (server !== null && !existsSync(join(web, 'index.html'))) throw new Error('vendor-bin/web has no interface: run "npm run fetch" first')
  if (build === 'test' && !isOfficial(web)) throw new Error('the interface in vendor-bin/web was built without VITE_PETALBOOK_OFFICIAL=1: a candidate needs a Core with petalbook-web-official in core.json')
} catch (error) {
  console.error((error as Error).message)
  process.exit(1)
}
const ownWeb = Boolean(process.env['PETALBOOK_DEV_WEB'])
const ownEngine = Boolean(process.env['PETALBOOK_DEV_ENGINE'])
const keepsSpaces = readPins().core.accountEngine || ownEngine
await bundle({ server, build, keepsSpaces, ownWeb, ownEngine, updates, out: fileURLToPath(new URL('../dist', import.meta.url)) })
