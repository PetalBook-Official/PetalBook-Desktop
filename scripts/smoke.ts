// Checks the packaged app where it was built:
//   node scripts/smoke.ts [--arch x64|arm64] [--exe an installed app]
// It starts with --smoke-test and a data root of its own, loads the engine's
// page, quits and leaves no engine; it refuses to run without the sandbox; the
// git it uses clones over https with the environment the engine would give it;
// on macOS the signature is whole.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { engineEnv, enginePaths, shippedGit, systemGit } from '../src/main/engineEnv.ts'
import { readPins } from './pins.ts'

const { values } = parseArgs({ options: { arch: { type: 'string', default: process.arch }, exe: { type: 'string' } } })
const out = fileURLToPath(new URL('../out', import.meta.url))
const platform = process.platform

function packaged(): { exe: string; resources: string; bundle?: string } {
  // An installed app, elsewhere than where it was built.
  if (values.exe) return { exe: values.exe, resources: path.join(path.dirname(values.exe), 'resources') }
  if (platform === 'darwin') {
    const bundle = path.join(out, values.arch === 'x64' ? 'mac' : `mac-${values.arch}`, 'PetalBook.app')
    return { bundle, exe: path.join(bundle, 'Contents/MacOS/PetalBook'), resources: path.join(bundle, 'Contents/Resources') }
  }
  const dir = path.join(out, `${platform === 'win32' ? 'win' : 'linux'}${values.arch === 'x64' ? '' : `-${values.arch}`}-unpacked`)
  return { exe: path.join(dir, platform === 'win32' ? 'PetalBook.exe' : 'petalbook'), resources: path.join(dir, 'resources') }
}

const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.once('connect', () => (socket.destroy(), resolve(true)))
    socket.once('error', () => resolve(false))
  })

const app = packaged()
assert.ok(existsSync(app.exe), `${app.exe}: run "npm run package" first`)
const temp = mkdtempSync(path.join(tmpdir(), 'pb-smoke-'))
const headless = platform === 'linux' ? ['--ozone-platform=headless'] : []
const env = { ...process.env, ...(platform === 'linux' ? { HOME: temp, XDG_CONFIG_HOME: path.join(temp, 'config') } : {}) }
const start = (data: string, extra: string[]) =>
  spawnSync(app.exe, [...headless, '--smoke-test', `--data-root=${path.join(temp, data)}`, ...extra], { env, encoding: 'utf8', timeout: 120_000 })

try {
  for (const run of ['first', 'second']) {
    const result = start('data', [])
    const report = path.join(temp, 'data', 'smoke.json')
    assert.equal(result.status, 0, `the app ended with ${result.status ?? result.signal}: ${result.stderr}`)
    const said = JSON.parse(readFileSync(report, 'utf8'))
    assert.equal(said.ok, true)
    assert.equal(said.engine, readPins().core.core)
    console.log(`${run} start: ${JSON.stringify(said)}`)
    const { port } = JSON.parse(readFileSync(path.join(temp, 'data', 'app.json'), 'utf8'))
    assert.equal(await listening(port), false, 'an engine is left')
  }

  const refused = start('nosandbox', ['--no-sandbox'])
  assert.notEqual(refused.status, 0)
  assert.match(readFileSync(path.join(temp, 'nosandbox', 'smoke.json'), 'utf8'), /sandbox/i)
  console.log('refuses to run without the sandbox')

  const where = enginePaths({ packaged: true, resources: app.resources, appRoot: '', platform, arch: values.arch, path })
  const git =
    platform === 'linux'
      ? systemGit(process.env, (p) => {
          try {
            accessSync(p, constants.X_OK)
            return true
          } catch {
            return false
          }
        })
      : shippedGit(platform as 'darwin' | 'win32', values.arch, where.git, path)
  assert.ok(git, 'no git')
  // What of its environment the engine passes on to git.
  const passed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TMP', 'TEMP', 'TZ', 'SYSTEMROOT', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GIT_SSL_CAINFO']
  const given = engineEnv(platform, process.env, 'en', git)
  const gitEnv = {
    ...Object.fromEntries(Object.entries(given).filter(([name]) => passed.includes(name) || /_proxy$/i.test(name))),
    GIT_CONFIG_NOSYSTEM: '1',
    // As the engine writes it: git does not open Node's name of it, \\.\nul.
    GIT_CONFIG_GLOBAL: platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
  const run = (args: string[]) => execFileSync(git.program, args, { env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 })
  console.log(run(['version']).trim())
  run(['clone', '--quiet', '--depth', '1', 'https://github.com/octocat/Hello-World.git', path.join(temp, 'clone')])
  assert.ok(existsSync(path.join(temp, 'clone', 'README')))
  console.log('clone over https: ok')

  if (app.bundle) {
    execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app.bundle], { stdio: 'inherit' })
    console.log('codesign: ok')
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
