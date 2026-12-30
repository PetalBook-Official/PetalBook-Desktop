// The updater with Electron around it: a session of its own, which sends nothing
// but what the files need.
import { app, session } from 'electron'
import { installerHere, metered } from './here.ts'
import type { Os } from './list.ts'
import { updatesFolder } from './state.ts'
import { Updates, type UpdatesOptions } from './updates.ts'
import type { UpdateState } from '../../shared/updates.ts'

const sent = ['accept', 'accept-encoding', 'cache-control', 'host', 'pragma', 'range', 'user-agent']

// null: this build has no updater.
export async function makeUpdates(root: string, changed: (state: UpdateState) => void): Promise<Updates | null> {
  if (!__UPDATES__) return null
  const os: Os = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'
  // A Mac app for Intel that runs translated on Apple silicon becomes the one for it.
  const arch = os === 'mac' && app.runningUnderARM64Translation ? 'arm64' : process.arch
  const running = app.getVersion()
  // In memory; its cookies are neither kept nor sent.
  const ses = session.fromPartition('updates', { cache: false })
  ses.setUserAgent(`PetalBook/${running} (${os}; ${arch})`)
  ses.webRequest.onBeforeSendHeaders((details, callback) =>
    callback({ requestHeaders: Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) => sent.includes(name.toLowerCase()))) }),
  )
  const folder = updatesFolder(root)
  const installer = await installerHere(folder)
  const options: UpdatesOptions = {
    folder,
    running,
    target: { os, arch, system: process.getSystemVersion() },
    address: __UPDATES__.address,
    keys: __UPDATES__.keys,
    fetch: (url, options) => ses.fetch(url, { ...options, bypassCustomProtocolHandlers: true }),
    installer,
    metered,
    changed,
    log: (message) => console.error('updates:', message),
  }
  try {
    return new Updates(options)
  } catch (error) {
    // Its folder cannot be used. The app itself still can.
    console.error('no updates:', error instanceof Error ? error.message : error)
    return null
  }
}
