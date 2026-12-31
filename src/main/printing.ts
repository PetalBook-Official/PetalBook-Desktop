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
    // left: something took the focus, as the dialog does.
    let held = true
    let left = false
    let dead = false
    let answered = false
    const release = () => {
      if (!held) return
      held = false
      this.busy.delete(window)
      contents.off('did-navigate', release)
      contents.off('render-process-gone', end)
      window.off('closed', end)
      window.off('blur', blur)
      window.off('focus', focus)
    }
    // Its page's process or its window is gone, which is said elsewhere.
    const end = () => {
      dead = true
      release()
    }
    const blur = () => {
      left = true
    }
    const focus = () => {
      if (left) release()
    }
    // Electron does not always call back: not where another print dialog is
    // open, there is nothing to print, or the page was replaced meanwhile.
    contents.on('did-navigate', release)
    contents.on('render-process-gone', end)
    window.on('closed', end)
    window.on('blur', blur)
    window.on('focus', focus)
    contents.print({}, (success, reason) => {
      if (answered) return
      answered = true
      release()
      if (!dead && !success && reason !== cancelled && !window.isDestroyed()) this.failed(window)
    })
  }
}
