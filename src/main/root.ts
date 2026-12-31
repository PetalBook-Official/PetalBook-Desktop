// The app's data folder, set up before anything else asks for it.
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron'
import { dataRoot } from './settings.ts'

export const smokeTest = app.commandLine.hasSwitch('smoke-test')
// How long the app may take to load in it: --smoke-test=<seconds>, where the system
// first has to translate every program (scripts/smoke.ts).
export const smokeSeconds = Number(app.commandLine.getSwitchValue('smoke-test')) || 60

export let root = ''
export let rootProblem = ''
try {
  root = dataRoot({
    platform: process.platform,
    appData: app.getPath('appData'),
    home: app.getPath('home'),
    env: process.env,
    override: app.commandLine.getSwitchValue('data-root'),
    ...(__BUILD__ === 'development' ? { names: { folder: 'PetalBook Dev', linux: 'petalbook-dev' } } : {}),
  })
  // Chromium's profile is kept apart from the person's pages; it also holds the
  // single-instance lock, so it is set before that is asked for.
  mkdirSync(join(root, 'chromium'), { recursive: true, mode: 0o700 })
  accessSync(join(root, 'chromium'), constants.W_OK)
  app.setPath('userData', join(root, 'chromium'))
} catch (error) {
  rootProblem = error instanceof Error ? error.message : String(error)
  // For the message alone; never another data folder of this account.
  const profile = mkdtempSync(join(tmpdir(), 'petalbook-'))
  app.setPath('userData', profile)
  app.on('quit', () => rmSync(profile, { recursive: true, force: true }))
}
