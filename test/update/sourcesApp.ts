// Run by sources.test.ts in Electron: one look of the updater with the app's own
// requests, and an installer that does nothing. Writes down how it ended.
import { writeFileSync } from 'node:fs'
import { app } from 'electron'
import { limits } from '../../src/main/updates/fetch.ts'
import { sourcesOf } from '../../src/main/updates/service.ts'
import { Updates } from '../../src/main/updates/updates.ts'

const given = JSON.parse(process.env['SOURCES']!) as { folder: string; result: string; address: string; second: { address: string; origins: string[] } | null; keys: string[]; limits: Partial<typeof limits> }
Object.assign(limits, given.limits)

void app.whenReady().then(async () => {
  const log: string[] = []
  const updates = new Updates({
    folder: given.folder,
    running: '1.0.0',
    target: { os: 'linux', arch: 'x64', system: '6.8' },
    keys: given.keys,
    ...sourcesOf(given, 'PetalBook/1.0.0 (linux; x64)'),
    installer: { extension: 'AppImage', prepare: async () => {}, current: async () => null, install: async () => true, back: async () => true, forget: () => {} },
    metered: async () => false,
    changed: () => {},
    log: (message) => void log.push(message),
  })
  await updates.check()
  await updates.settled()
  writeFileSync(given.result, JSON.stringify({ state: updates.state(), log }))
  app.exit(0)
})
