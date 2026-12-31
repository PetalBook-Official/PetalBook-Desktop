// File > Print…: the system's dialog, one job at a time for each window.
import type { BrowserWindow } from 'electron'

// What Electron says of a job the person cancelled.
const cancelled = 'Print job canceled'

export class Printing {
  private readonly failed: (window: BrowserWindow) => void
  // The windows with a job under way: a second one may make the first be lost.
  private readonly busy = new WeakSet<BrowserWindow>()

  constructor(failed: (window: BrowserWindow) => void) {
    this.failed = failed
  }

  // As the page's own window.print() would: with its print styles.
  print(window: BrowserWindow): void {
    if (this.busy.has(window)) return
    this.busy.add(window)
    const contents = window.webContents
    let over = false
    // Also where the job never answers: its page's process or its window is gone.
    const end = () => {
      over = true
      this.busy.delete(window)
      contents.off('render-process-gone', end)
      window.off('closed', end)
    }
    contents.on('render-process-gone', end)
    window.on('closed', end)
    contents.print({}, (success, reason) => {
      if (over) return
      end()
      if (!success && reason !== cancelled && !window.isDestroyed()) this.failed(window)
    })
  }
}
