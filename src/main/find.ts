// Find in page: a small view of the shell's own over the window, so that its
// input is not among the things searched.
import { BrowserWindow, ipcMain, WebContentsView } from 'electron'
import { join } from 'node:path'
import type { Strings } from './strings.ts'
import { findPlace } from './titleBar.ts'
import { filledIn, webPreferences } from './windows.ts'

export class FindBars {
  private readonly bars = new Map<BrowserWindow, WebContentsView>()
  private readonly strings: Strings
  private readonly stripHeight: (window: BrowserWindow) => number
  private readonly changed: (window: BrowserWindow) => void

  // stripHeight is what a window's title row takes at the top of its page;
  // changed is told when a bar has come or gone.
  constructor(strings: Strings, stripHeight: (window: BrowserWindow) => number, changed: (window: BrowserWindow) => void) {
    this.strings = strings
    this.stripHeight = stripHeight
    this.changed = changed
    ipcMain.handle('petalbook:find', (event, action: unknown, text: unknown) => {
      const found = [...this.bars].find(([, view]) => view.webContents === event.sender)
      if (!found || event.senderFrame !== event.sender.mainFrame) return null
      const [window] = found
      const query = typeof text === 'string' ? text.slice(0, 200) : ''
      if (action === 'info') {
        const s = this.strings
        return { placeholder: s.findPlaceholder, previous: s.findPrevious, next: s.findNext, close: s.findClose }
      }
      if (action === 'close') this.close(window)
      else if (!query) window.webContents.stopFindInPage('clearSelection')
      else if (action === 'search') window.webContents.findInPage(query, { findNext: true })
      else if (action === 'next' || action === 'previous') window.webContents.findInPage(query, { forward: action === 'next', findNext: false })
      return null
    })
  }

  open(window: BrowserWindow): void {
    const existing = this.bars.get(window)
    if (existing) return existing.webContents.focus()
    const view = new WebContentsView({ webPreferences: webPreferences('find.cjs') })
    this.bars.set(window, view)
    // Zoom is kept for all the shell's own files together.
    view.webContents.on('dom-ready', () => view.webContents.setZoomFactor(1))
    const place = () => this.place(window)
    place()
    window.contentView.addChildView(view)
    this.changed(window)
    const result = (_event: Electron.Event, r: Electron.Result) => {
      if (r.finalUpdate) view.webContents.send('petalbook:found', r.activeMatchOrdinal, r.matches)
    }
    window.on('resize', place)
    window.webContents.on('found-in-page', result)
    view.webContents.once('destroyed', () => {
      if (window.isDestroyed()) return
      window.off('resize', place)
      window.webContents.off('found-in-page', result)
    })
    // A window that closes does not end a view's contents. After close() the
    // view has none left, and asking it throws.
    window.once('closed', () => {
      if (this.bars.get(window) !== view) return
      this.bars.delete(window)
      view.webContents.close()
    })
    void view.webContents.loadFile(join(__dirname, 'pages', 'find.html')).then(() => view.webContents.focus())
  }

  // Puts the bar where it belongs, after a change of the window or its title row.
  place(window: BrowserWindow): void {
    this.bars.get(window)?.setBounds(findPlace(window.getContentSize()[0]!, this.stripHeight(window)))
  }

  // Where the window's bar ends; null without one.
  bottom(window: BrowserWindow): number | null {
    if (!this.bars.has(window)) return null
    const { y, height } = findPlace(window.getContentSize()[0]!, this.stripHeight(window))
    return y + height
  }

  // For the smoke test: opens the bar and returns its placeholder.
  async check(window: BrowserWindow): Promise<string> {
    this.open(window)
    const text = await filledIn(this.bars.get(window)!.webContents, "document.getElementById('text')?.placeholder")
    this.close(window)
    return text
  }

  private close(window: BrowserWindow): void {
    const view = this.bars.get(window)
    if (!view) return
    this.bars.delete(window)
    window.webContents.stopFindInPage('clearSelection')
    window.contentView.removeChildView(view)
    view.webContents.close()
    window.webContents.focus()
    this.changed(window)
  }
}
