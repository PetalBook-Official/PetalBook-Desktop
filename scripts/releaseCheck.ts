// What a release must not be. Run by the workflow on a version tag:
//   node scripts/releaseCheck.ts before   what the build would be made from
//   node scripts/releaseCheck.ts after    what was packaged, in out/
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { developmentMark } from './bundle.ts'
import { checkOrigin } from './server.ts'
import { updateSource } from './updateSource.ts'

export const official = 'https://web.petalbook.app'
const carrierMark = 'petalbook-carrier'
// What Core compiles into an interface built with VITE_PETALBOOK_OFFICIAL=1 alone
// (its web/src/lib/officialDefaults.ts).
export const officialMark = 'https://petalbook.app/docs/content-rules/'

export function checkSources(root: string, env: Record<string, string | undefined>): void {
  if (env['PETALBOOK_DEV_SERVER'] !== undefined) throw new Error('PETALBOOK_DEV_SERVER is set: a release is never a development build')
  if (existsSync(join(root, 'build', 'dev-server.json'))) throw new Error('build/dev-server.json exists: a release is never a development build')
  const given = (JSON.parse(readFileSync(join(root, 'build', 'server.json'), 'utf8')) as { origin?: unknown }).origin
  if (checkOrigin(given, { dev: false }) !== official) throw new Error(`build/server.json is not ${official}`)
  if (env['PETALBOOK_UPDATES'] !== undefined) throw new Error('PETALBOOK_UPDATES is set: a release takes its updates from build/updates.json')
  // Such a version would stay behind for good.
  if (!updateSource({}, join(root, 'build', 'updates.json'))) throw new Error('build/updates.json has no address yet: a release must be able to update itself')
}

// One file of an app.asar: a header of JSON, then the files one after another.
function asarFile(archive: Buffer, path: string): string {
  const start = 8 + archive.readUInt32LE(4)
  let entry = JSON.parse(archive.subarray(16, 16 + archive.readUInt32LE(12)).toString('utf8'))
  for (const part of path.split('/')) entry = entry?.files?.[part]
  if (typeof entry?.offset !== 'string') throw new Error(`the package holds no ${path}`)
  const at = start + Number(entry.offset)
  return archive.subarray(at, at + entry.size).toString('utf8')
}

export function checkPackaged(out: string): number {
  const archives = readdirSync(out, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name === 'app.asar')
    .map((e) => join(e.parentPath, e.name))
  if (archives.length === 0) throw new Error('no packaged app to check')
  for (const file of archives) {
    const archive = readFileSync(file)
    const said = JSON.parse(asarFile(archive, 'package.json')) as { name?: string; productName?: string }
    if (said.name !== 'petalbook-desktop' || said.productName !== 'PetalBook') throw new Error(`${file}: not the app "PetalBook"`)
    const main = asarFile(archive, 'dist/main.cjs')
    if (main.includes(developmentMark)) throw new Error(`${file}: a server is compiled in`)
    if (main.includes(carrierMark)) throw new Error(`${file}: it holds the development build's carrier`)
    const engine = ['petalbook-engine', 'petalbook-engine.exe'].map((name) => join(dirname(file), 'engine', name)).find(existsSync)
    if (!engine) throw new Error(`${file}: no engine beside it`)
    if (!readFileSync(engine).includes(officialMark)) throw new Error(`${engine}: its interface was built without VITE_PETALBOOK_OFFICIAL=1`)
    if (existsSync(join(dirname(file), 'web'))) throw new Error(`${file}: the development build's interface is beside it`)
  }
  return archives.length
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const when = process.argv[2]
  try {
    if (when === 'before') checkSources(root, process.env)
    else if (when === 'after') checkPackaged(join(root, 'out'))
    else throw new Error('say "before" or "after"')
    console.log(`release check ${when}: ok`)
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}
