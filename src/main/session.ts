// The session of the local place: permissions denied but for copying,
// downloads through the save dialog, and a count of the writes in flight.
import { app, BrowserWindow, dialog, type Session } from 'electron'
import { join } from 'node:path'
import { cleanFileName } from './downloadName.ts'
import type { Strings } from './strings.ts'

// Copy buttons need it; nothing else is asked for by name yet.
const allowed = 'clipboard-sanitized-write'

export function configureSession(ses: Session, origin: () => string | null, s: Strings): { idle(limit: number): Promise<void> } {
  const ours = (url: string | undefined) => {
    try {
      return url !== undefined && new URL(url).origin === origin()
    } catch {
      return false
    }
  }
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => callback(permission === allowed && ours(details.requestingUrl)))
  ses.setPermissionCheckHandler((_contents, permission, requesting) => permission === allowed && ours(requesting))
  ses.setDevicePermissionHandler(() => false)
  // Elsewhere than on a Mac the spell checker downloads its dictionaries from
  // a third party; a local app does not call out.
  ses.setSpellCheckerEnabled(process.platform === 'darwin')

  ses.on('will-download', (_event, item, contents) => {
    const name = cleanFileName(item.getFilename())
    item.setSaveDialogOptions({ defaultPath: join(app.getPath('downloads'), name) })
    const opener = BrowserWindow.fromWebContents(contents)
    // A window opened only for the download has nothing to show; it goes when
    // the download ends, and the progress is on another.
    const blank = contents.getURL() === ''
    const window = blank ? BrowserWindow.getAllWindows().find((w) => w !== opener) : opener
    item.on('updated', () => {
      const total = item.getTotalBytes()
      if (window && !window.isDestroyed()) window.setProgressBar(total > 0 ? item.getReceivedBytes() / total : 2)
    })
    item.once('done', (_done, state) => {
      if (window && !window.isDestroyed()) window.setProgressBar(-1)
      if (blank) opener?.destroy()
      if (state === 'interrupted') dialog.showErrorBox(s.downloadFailed, name)
    })
  })

  const writes = new Set<number>()
  ses.webRequest.onBeforeRequest((details, callback) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(details.method) && ours(details.url)) writes.add(details.id)
    callback({})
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
