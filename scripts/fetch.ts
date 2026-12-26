// Fetches the pinned engine and git for one target into vendor-bin/<os>-<arch>.
//   node scripts/fetch.ts [--os mac|win|linux] [--arch x64|arm64]
// PETALBOOK_DEV_ENGINE names an engine that is taken instead of the pinned one;
// or, with --web, the pinned interface into vendor-bin/web; PETALBOOK_DEV_WEB
// names a folder with another one, which is copied there instead.
import { copyFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { download, unpack } from './archive.ts'
import { engineAsset, gitAsset, keepEngine, keepGit, parseTarget, readPins, webAsset } from './pins.ts'
import { placeWeb } from './web.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const { values } = parseArgs({
  options: {
    web: { type: 'boolean', default: false },
    os: { type: 'string', default: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux' },
    arch: { type: 'string', default: process.arch },
  },
})
if (values.web) {
  const dir = join(root, 'vendor-bin', 'web')
  const placed = await placeWeb(dir, process.env['PETALBOOK_DEV_WEB'], async () => {
    const web = webAsset(readPins().core)
    const data = await download(web.url, web.sha256, join(root, '.cache'))
    rmSync(dir, { recursive: true, force: true })
    unpack(data, web.sha256, dir, keepEngine)
    return web.name
  })
  console.log(`${dir}: ${placed}`)
  process.exit(0)
}
const target = parseTarget(values.os, values.arch)
const { core, git } = readPins()
const out = join(root, 'vendor-bin', `${target.os}-${target.arch}`)
const cache = join(root, '.cache')

const engine = engineAsset(core, target)
const engineData = await download(engine.url, engine.sha256, cache)
const gitPin = gitAsset(git, target)
const gitData = gitPin && (await download(gitPin.url, gitPin.sha256, cache))

rmSync(out, { recursive: true, force: true })
unpack(engineData, engine.sha256, join(out, 'engine'), keepEngine)
const own = process.env['PETALBOOK_DEV_ENGINE']
if (own) copyFileSync(own, join(out, 'engine', target.os === 'win' ? 'petalbook-engine.exe' : 'petalbook-engine'))
if (gitPin && gitData) unpack(gitData, gitPin.sha256, join(out, 'git'), (n) => keepGit(n, target))
console.log(`${out}: ${own || engine.name}${gitPin ? `, ${gitPin.name}` : ''}`)
