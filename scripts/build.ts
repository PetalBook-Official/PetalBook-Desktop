// Builds dist/. With --dev, the development app for the server named by
// PETALBOOK_DEV_SERVER or build/dev-server.json; without it neither is read.
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { bundle } from './bundle.ts'
import { devServer } from './server.ts'

const { values } = parseArgs({ options: { dev: { type: 'boolean', default: false } } })
let server: string | null = null
if (values.dev) {
  try {
    server = devServer(process.env, new URL('../build/dev-server.json', import.meta.url))
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}
await bundle({ server, out: fileURLToPath(new URL('../dist', import.meta.url)) })
