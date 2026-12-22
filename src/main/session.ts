// The session of the local place: permissions denied but for copying,
// downloads through the save dialog, what may be sent where, and a count of the
// writes in flight.
import { app, BrowserWindow, dialog, type Session } from 'electron'
import { join } from 'node:path'
import { cleanFileName } from './downloadName.ts'
import { blank } from './storage.ts'
import type { Strings } from './strings.ts'

// Copy buttons need it; nothing else is asked for by name yet.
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

// What every place's session has: permissions denied but for copying, and
// downloads through the save dialog.
export function configurePlace(ses: Session, ours: (url: string | undefined) => boolean, s: Strings): void {
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => callback(permission === allowed && ours(details.requestingUrl)))
  ses.setPermissionCheckHandler((_contents, permission, requesting) => permission === allowed && ours(requesting))
  ses.setDevicePermissionHandler(() => false)

  // contents is null for a download the shell itself asks for.
  ses.on('will-download', (_event, item, contents: Electron.WebContents | null) => {
    const name = cleanFileName(item.getFilename())
    item.setSaveDialogOptions({ title: s.saveTitle, defaultPath: join(app.getPath('downloads'), name) })
    const opener = contents ? BrowserWindow.fromWebContents(contents) : BrowserWindow.getFocusedWindow()
    // A window opened only for the download has nothing to show; it goes when
    // the download ends, and the progress is on another.
    const blank = contents?.getURL() === ''
    const window = blank ? BrowserWindow.getAllWindows().find((w) => w !== opener) : opener
    // Only for a download that takes a while: on macOS each change waits for the
    // system's icon service, and the whole app with it.
    const started = Date.now()
    let shown = false
    let ended = false
    const end = (failed: boolean) => {
      if (ended) return
      ended = true
      if (shown && window && !window.isDestroyed()) window.setProgressBar(-1)
      if (blank) opener?.destroy()
      if (!failed) return
      // Not showErrorBox: it stops this process, and the pages with it, until
      // somebody answers.
      const box = { type: 'error', message: s.downloadFailed, detail: name } as const
      void (window && !window.isDestroyed() ? dialog.showMessageBox(window, box) : dialog.showMessageBox(box))
    }
    item.on('updated', (_updated, state) => {
      // A dropped connection or a full disk: Chromium has tried again by itself
      // and waits to be told to resume, which nothing here offers.
      if (state === 'interrupted') {
        end(true)
        return item.cancel()
      }
      if (ended || Date.now() - started < 1_000 || !window || window.isDestroyed()) return
      const total = item.getTotalBytes()
      window.setProgressBar(total > 0 ? item.getReceivedBytes() / total : 2)
      shown = true
    })
    item.once('done', (_done, state) => end(state === 'interrupted'))
  })
}

export function configureSession(ses: Session, place: () => Place, s: Strings): { idle(limit: number): Promise<void> } {
  const origin = () => (place().running ? place().origin : null)
  const ours = (url: string | undefined) => {
    try {
      return url !== undefined && new URL(url).origin === origin()
    } catch {
      return false
    }
  }
  configurePlace(ses, ours, s)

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
