// The session of the local place: permissions denied but for copying,
// downloads kept by the app (downloads.ts), what may be sent where, and a count
// of the writes in flight.
import { app, type Session } from 'electron'
import type { Downloads, Source } from './downloads.ts'
import { blank } from './storage.ts'

// Copy buttons need it; nothing else is asked for by name yet. Notices go by the
// bridge (notices.ts), not by the page's own.
const allowed = 'clipboard-sanitized-write'

// Elsewhere than on a Mac the spell checker downloads its dictionaries from a
// third party; a local app does not call out. It has to be told as each session
// is made, the default one of the shell's own pages too: a session that has a
// language fetches its dictionary even while the checker is off.
export function noDictionaryDownloads(): void {
  if (process.platform === 'darwin') return
  app.on('session-created', (ses) => {
    ses.setSpellCheckerLanguages([])
    ses.setSpellCheckerEnabled(false)
  })
}

export interface Place {
  // The place's origin, also while its engine is down; null before the first start.
  origin: string | null
  running: boolean
}

// What every place's session has: permissions denied but for copying, and its
// downloads in the app's list.
export function configurePlace(ses: Session, ours: (url: string | undefined) => boolean, source: Source, downloads: Downloads): void {
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => callback(permission === allowed && ours(details.requestingUrl)))
  ses.setPermissionCheckHandler((_contents, permission, requesting) => permission === allowed && ours(requesting))
  ses.setDevicePermissionHandler(() => false)
  ses.on('will-download', (_event, item, contents: Electron.WebContents | null) => downloads.begin(item, contents, source))
}

export function configureSession(ses: Session, place: () => Place, downloads: Downloads): { idle(limit: number): Promise<void> } {
  const origin = () => (place().running ? place().origin : null)
  const ours = (url: string | undefined) => {
    try {
      return url !== undefined && new URL(url).origin === origin()
    } catch {
      return false
    }
  }
  configurePlace(ses, ours, { place: 'local', origin: () => place().origin, running: () => place().running }, downloads)

  // The origins this place had since the app started. With no engine behind one
  // of them, whatever program takes its port next must not get the page's text.
  const known = new Set<string>()
  const abandoned = (url: string) => {
    const { origin, running } = place()
    if (origin) known.add(origin)
    const to = new URL(url)
    // The blank page moveStorage() answers itself.
    return known.has(to.origin) && !(running && to.origin === origin) && to.pathname !== blank
  }

  const writes = new Set<number>()
  ses.webRequest.onBeforeRequest((details, callback) => {
    if (abandoned(details.url)) return callback({ cancel: true })
    if (!['GET', 'HEAD', 'OPTIONS'].includes(details.method) && ours(details.url)) writes.add(details.id)
    callback({})
  })
  // The launch secret is a cookie, and cookies do not tell ports apart: a
  // picture at another port of 127.0.0.1 would be asked for with it.
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    if (ours(details.url)) return callback({})
    const requestHeaders = Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) => name.toLowerCase() !== 'cookie'))
    callback({ requestHeaders })
  })
  const done = (details: { id: number }) => void writes.delete(details.id)
  ses.webRequest.onCompleted(done)
  ses.webRequest.onErrorOccurred(done)

  return {
    async idle(limit) {
      for (let waited = 0; writes.size > 0 && waited < limit; waited += 50) await new Promise((r) => setTimeout(r, 50))
    },
  }
}
