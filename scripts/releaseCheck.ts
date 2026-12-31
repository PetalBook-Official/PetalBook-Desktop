// What a release must not be. Run by the workflow on a version tag:
//   node scripts/releaseCheck.ts before   what the build would be made from
//   node scripts/releaseCheck.ts after    what was packaged, in out/
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { developmentMark } from './bundle.ts'
import { type CorePin, hasOfficialWeb } from './pins.ts'
import { checkOrigin, serverFor } from './server.ts'
import { updateSource } from './updateSource.ts'
import { isOfficial } from './web.ts'

export const official = 'https://web.petalbook.app'
const carrierMark = 'petalbook-carrier'

type Env = Record<string, string | undefined>
const read = <T>(root: string, ...file: string[]) => JSON.parse(readFileSync(join(root, ...file), 'utf8')) as T

// What the release is and speaks to, by package.json and the environment. No message
// repeats the address of a candidate.
export function released(root: string, env: Env): { version: string; server: string } {
  const { version } = read<{ version: string }>(root, 'package.json')
  return { version, server: serverFor(version, env, join(root, 'build', 'server.json')).server }
}

export function checkSources(root: string, env: Env): void {
  for (const name of ['PETALBOOK_DEV_SERVER', 'PETALBOOK_DEV_WEB', 'PETALBOOK_DEV_ENGINE']) if (env[name] !== undefined) throw new Error(`${name} is set: a release is never a development build`)
  if (existsSync(join(root, 'build', 'dev-server.json'))) throw new Error('build/dev-server.json exists: a release is never a development build')
  const given = read<{ origin?: unknown }>(root, 'build', 'server.json').origin
  if (checkOrigin(given, { dev: false }) !== official) throw new Error(`build/server.json is not ${official}`)
  released(root, env)
  const core = read<CorePin>(root, 'core.json')
  if (!hasOfficialWeb(core)) throw new Error(`core.json names no petalbook-web-official-${core.core}.tar.gz: a release needs a Core that has the interface with the official server's defaults`)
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

export function checkPackaged(out: string, { version, server }: { version: string; server: string }): number {
  const archives = readdirSync(out, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name === 'app.asar')
    .map((e) => join(e.parentPath, e.name))
  if (archives.length === 0) throw new Error('no packaged app to check')
  for (const file of archives) {
    const archive = readFileSync(file)
    const said = JSON.parse(asarFile(archive, 'package.json')) as { name?: string; productName?: string; version?: string }
    if (said.name !== 'petalbook-desktop' || said.productName !== 'PetalBook') throw new Error(`${file}: not the app "PetalBook"`)
    if (said.version !== version) throw new Error(`${file}: its version is not ${version}`)
    const main = asarFile(archive, 'dist/main.cjs')
    if (main.includes(developmentMark)) throw new Error(`${file}: a development or trial build`)
    if (!main.includes(carrierMark)) throw new Error(`${file}: it has no account`)
    if (!main.includes(JSON.stringify(server))) throw new Error(`${file}: another server is compiled in`)
    const engine = ['petalbook-engine', 'petalbook-engine.exe'].map((name) => join(dirname(file), 'engine', name)).find(existsSync)
    if (!engine) throw new Error(`${file}: no engine beside it`)
    const web = join(dirname(file), 'web')
    if (!existsSync(join(web, 'index.html'))) throw new Error(`${file}: no interface beside it`)
    if (!isOfficial(web)) throw new Error(`${web}: built without VITE_PETALBOOK_OFFICIAL=1`)
  }
  return archives.length
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const when = process.argv[2]
  try {
    if (when === 'before') checkSources(root, process.env)
    else if (when === 'after') checkPackaged(join(root, 'out'), released(root, process.env))
    else throw new Error('say "before" or "after"')
    console.log(`release check ${when}: ok`)
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}
