// Runs before the rest of the app: counts the starts of a new version, and
// brings the one before back when it has failed twice (docs/updates.md). On Windows
// it also gives way to an installer that is still at work. Keep what it needs
// small: whatever fails here cannot be mended by it.
import { app } from 'electron'
import { root, rootProblem, smokeTest } from '../root.ts'
import { installerHere, relaunch } from './here.ts'
import { givesWay } from './install.ts'
import { begin, loadRecord, saveRecord, updatesFolder } from './state.ts'
import { goBack } from './updates.ts'

function count(): boolean {
  if (!__UPDATES__ || !app.isPackaged || smokeTest || rootProblem) return false
  try {
    const folder = updatesFolder(root)
    const record = loadRecord(folder)
    if (!record.trial) return false
    if (process.platform === 'win32' && givesWay(folder, record, app.getVersion())) {
      app.exit(0)
      return true
    }
    // A second run of the app is no start. Asked again later, the answer is the
    // same.
    if (!app.requestSingleInstanceLock()) return false
    const say = begin(record, app.getVersion())
    saveRecord(folder, record)
    if (say === 'go') return false
    // Nothing of this version may hold it up.
    process.on('uncaughtException', () => {})
    void app
      .whenReady()
      .then(() => installerHere(folder))
      .then((installer) => goBack(folder, record, installer, console.error))
      .catch(() => false)
      // Not brought back: this version is tried once more.
      .then((done) => {
        if (!done) relaunch()
        app.exit(0)
      })
    return true
  } catch (error) {
    console.error('could not count this start:', error instanceof Error ? error.message : error)
    return false
  }
}

export const goingBack = count()
