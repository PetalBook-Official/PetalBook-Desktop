// The updater with Electron around it: a session of its own, which sends nothing
// but what the files need.
import { app, type Session, session } from 'electron'
import type { Fetch } from './fetch.ts'
import { installerHere, metered } from './here.ts'
import { archHere, type Os } from './list.ts'
import { updatesFolder } from './state.ts'
import { Updates, type UpdatesOptions } from './updates.ts'
import type { UpdateState } from '../../shared/updates.ts'

const sent = ['accept', 'accept-encoding', 'cache-control', 'host', 'pragma', 'range', 'user-agent']

// In memory; its cookies are neither kept nor sent.
function quietSession(name: string, agent: string): Session {
  const ses = session.fromPartition(name, { cache: false })
  ses.setUserAgent(agent)
  ses.webRequest.onBeforeSendHeaders((details, callback) =>
    callback({ requestHeaders: Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) => sent.includes(name.toLowerCase()))) }),
  )
  return ses
}

// The requests to each source. Ours may lead nowhere. The second may, as GitHub gives its
// files from another host; its session asks nobody but the hosts named, whoever leads there.
export function sourcesOf({ address, second }: Pick<NonNullable<typeof __UPDATES__>, 'address' | 'second'>, agent: string): Pick<UpdatesOptions, 'address' | 'fetch' | 'second'> {
  const ours = quietSession('updates', agent)
  const fetch: Fetch = (url, options) => ours.fetch(url, { ...options, bypassCustomProtocolHandlers: true })
  if (!second) return { address, fetch, second: null }
  const github = quietSession('updates-second', agent)
  // Asked before each request goes out, also for one that a redirect leads to.
  github.webRequest.onBeforeRequest(({ url }, callback) => callback({ cancel: !second.origins.includes(URL.parse(url)?.origin ?? '') }))
  return { address, fetch, second: { address: second.address, fetch: (url, options) => github.fetch(url, { ...options, redirect: 'follow', bypassCustomProtocolHandlers: true }) } }
}

// null: this build has no updater.
export async function makeUpdates(root: string, changed: (state: UpdateState) => void): Promise<Updates | null> {
  if (!__UPDATES__) return null
  const os: Os = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'
  const arch = archHere(os, process.arch, app.runningUnderARM64Translation)
  const running = app.getVersion()
  const folder = updatesFolder(root)
  const installer = await installerHere(folder)
  const options: UpdatesOptions = {
    folder,
    running,
    target: { os, arch, system: process.getSystemVersion() },
    ...sourcesOf(__UPDATES__, `PetalBook/${running} (${os}; ${arch})`),
    keys: __UPDATES__.keys,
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
