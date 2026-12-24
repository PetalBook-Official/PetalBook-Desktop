// Builds dist/. With --dev, the development app for the server named by
// PETALBOOK_DEV_SERVER or build/dev-server.json; without it neither is read.
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { bundle } from './bundle.ts'
import { devServer } from './server.ts'
import { type UpdateSource, updateSource } from './updateSource.ts'

const { values } = parseArgs({ options: { dev: { type: 'boolean', default: false } } })
let server: string | null = null
let updates: UpdateSource | null = null
try {
  if (values.dev) server = devServer(process.env, new URL('../build/dev-server.json', import.meta.url))
  updates = updateSource(process.env, new URL('../build/updates.json', import.meta.url))
  // The development app is another app, which the releases would replace.
  if (values.dev && !updates?.trial) updates = null
} catch (error) {
  console.error((error as Error).message)
  process.exit(1)
}
await bundle({ server, updates, out: fileURLToPath(new URL('../dist', import.meta.url)) })
