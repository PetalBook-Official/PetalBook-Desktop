// Moves what the page stored (text not sent yet, preferences) when the engine's
// port changes: the storage belongs to the address, port included, so under a
// new port the page would not find it (apps.md §6.4).
import { BrowserWindow, type Session } from 'electron'

export const blank = '/petalbook-storage'

// from: the old origins, the newest first. What the new one has already stays.
export async function moveStorage(ses: Session, from: string[], to: string): Promise<void> {
  // Answered here, as another program may listen on the old port. Nothing else
  // is let through in the meantime.
  ses.protocol.handle('http', (request) =>
    new URL(request.url).pathname === blank
      ? new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } })
      : Response.error(),
  )
  const window = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } })
  try {
    const found = new Map<string, string>()
    for (const origin of from) {
      await window.loadURL(origin + blank)
      const items = (await window.webContents.executeJavaScript('Object.entries(localStorage)')) as [string, string][]
      for (const [key, value] of items) if (!found.has(key)) found.set(key, value)
    }
    await window.loadURL(to + blank)
    await window.webContents.executeJavaScript(
      `for (const [key, value] of ${JSON.stringify([...found])}) if (localStorage.getItem(key) === null) localStorage.setItem(key, value)`,
    )
    ses.flushStorageData()
  } finally {
    window.destroy()
    ses.protocol.unhandle('http')
  }
}
