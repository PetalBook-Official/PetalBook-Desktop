// The app's windows: how they are made, where they may go and how they close.
import { app, BrowserWindow, Menu, nativeTheme, screen, type Session, shell, type WebContents, type WebPreferences } from 'electron'
import { join } from 'node:path'
import { closeWindows } from './closing.ts'
import { classify, fileName } from './navigation.ts'
import { placeWindow, type SavedWindow } from './settings.ts'
import type { Strings } from './strings.ts'

export function webPreferences(preload: string): WebPreferences {
  return {
    preload: join(__dirname, 'preload', preload),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    webviewTag: false,
    devTools: !app.isPackaged,
  }
}

// What a page of the shell's own shows once its script has filled it in, for
// the smoke test: packaged, its files load under other rules than here.
export function filledIn(contents: WebContents, expression: string): Promise<string> {
  return contents.executeJavaScript(`new Promise((resolve) => {
    const look = () => { const value = ${expression}; value ? resolve(value) : setTimeout(look, 50) }
    look()
  })`)
}

export interface WindowsHost {
  session: Session
  strings: Strings
  // The place's origin, also while its engine is down.
  origin(): string | null
  savedPlace(): SavedWindow | undefined
  savePlace(place: SavedWindow): void
  // The last window is being closed: the whole app quits.
  quit(): void
  ask(window: BrowserWindow): Promise<'keep' | 'quit'>
  // The window's own process died.
  pageGone(window: BrowserWindow): Promise<'reload' | 'close'>
  // A key was pressed in a page.
  typed(): void
  // Windows is about to end the session; true asks it to wait.
  sessionEnding(): boolean
  sessionEnded(): void
}

export class Windows {
  private readonly host: WindowsHost
  private readonly all = new Set<BrowserWindow>()
  private readonly closing = new Set<BrowserWindow>()
  // The pages that said they hold text the engine does not have yet.
  private readonly unsent = new Set<WebContents>()
  private main: BrowserWindow | undefined

  constructor(host: WindowsHost) {
    this.host = host
    app.on('web-contents-created', (_event, contents) => this.guard(contents))
  }

  list(): BrowserWindow[] {
    return [...this.all]
  }

  owns(contents: WebContents): boolean {
    return this.list().some((w) => w.webContents === contents)
  }

  setUnsent(contents: WebContents, unsent: boolean): void {
    if (unsent && this.owns(contents)) this.unsent.add(contents)
    else this.unsent.delete(contents)
  }

  hasUnsent(): boolean {
    return this.unsent.size > 0
  }

  // The window a menu command is meant for.
  current(): BrowserWindow | undefined {
    const focused = BrowserWindow.getFocusedWindow()
    return focused && this.all.has(focused) ? focused : (this.main ?? this.list()[0])
  }

  // The name of the file a window shows, or null when it shows a page.
  file(window: BrowserWindow | undefined): string | null {
    if (!window || window.isDestroyed()) return null
    // Windows closes the stopped view while the window under it is on its way
    // out: not destroyed yet, but with no contents any more.
    const contents = window.webContents as WebContents | null
    return contents ? fileName(contents.getURL(), this.host.origin()) : null
  }

  // Asked of the session: the engine serves a file as a sandboxed document,
  // which may not start a download itself.
  saveFile(window = this.current()): void {
    if (window && this.file(window)) this.host.session.downloadURL(window.webContents.getURL())
  }

  // A window that cannot load stays as it is; a download is not a page.
  show(url: string, window = this.open()): Promise<void> {
    return window.loadURL(url).catch(() => {})
  }

  focus(): void {
    const window = this.current()
    if (!window) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }

  open(): BrowserWindow {
    const isMain = !this.main
    const place = isMain
      ? placeWindow(this.host.savedPlace(), [screen.getPrimaryDisplay(), ...screen.getAllDisplays()].map((d) => d.workArea))
      : { width: 900, height: 700, maximized: false }
    const { maximized, ...bounds } = place
    const window = new BrowserWindow({
      ...bounds,
      minWidth: 360,
      minHeight: 480,
      show: false,
      title: 'PetalBook',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#ffffff',
      webPreferences: { ...webPreferences('app.cjs'), session: this.host.session },
    })
    this.all.add(window)
    if (isMain) this.main = window
    if (maximized) window.maximize()
    window.once('ready-to-show', () => window.show())
    if (isMain) this.keepPlace(window)

    const contents = window.webContents
    contents.on('did-navigate', () => {
      this.unsent.delete(contents)
      const file = this.file(window)
      if (file) window.setTitle(file)
    })
    contents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown') this.host.typed()
    })
    contents.on('render-process-gone', (_event, { reason }) => {
      this.unsent.delete(contents)
      if (reason !== 'clean-exit' && !this.closing.has(window)) void this.pageGone(window)
    })

    window.on('close', (event) => {
      if (this.closing.has(window)) return
      event.preventDefault()
      if (this.all.size === 1) this.host.quit()
      else void this.closeOne(window)
    })
    window.on('closed', () => {
      this.all.delete(window)
      this.closing.delete(window)
      this.unsent.delete(contents)
      if (this.main === window) this.main = undefined
      // Not reached by closing the last window, which quits first.
      if (this.all.size === 0) this.host.quit()
    })
    // Windows: the person logs out or shuts down.
    window.on('query-session-end', (event) => {
      if (this.host.sessionEnding()) event.preventDefault()
    })
    window.on('session-end', () => this.host.sessionEnded())
    return window
  }

  // Closes every window, waiting for unsaved typing; false when the person
  // keeps them open.
  async closeAll(options: { hurry: AbortSignal; deadline?: number }): Promise<boolean> {
    const windows = this.list()
    for (const w of windows) this.closing.add(w)
    const first = windows[0]
    const closed = await closeWindows(windows, {
      ask: async () => (first && !first.isDestroyed() ? this.host.ask(this.current() ?? first) : 'quit'),
      ...options,
    })
    if (!closed) this.closing.clear()
    return closed
  }

  private async closeOne(window: BrowserWindow): Promise<void> {
    this.closing.add(window)
    if (!(await closeWindows([window], { ask: () => this.host.ask(window) }))) this.closing.delete(window)
  }

  private async pageGone(window: BrowserWindow): Promise<void> {
    // It may have died before it was first shown.
    window.show()
    const answer = await this.host.pageGone(window)
    if (window.isDestroyed()) return
    if (answer === 'reload') window.webContents.reload()
    else window.close()
  }

  private keepPlace(window: BrowserWindow): void {
    let timer: NodeJS.Timeout | undefined
    const save = () => {
      clearTimeout(timer)
      if (!window.isDestroyed()) this.host.savePlace({ ...window.getNormalBounds(), maximized: window.isMaximized() })
    }
    const later = () => {
      clearTimeout(timer)
      timer = setTimeout(save, 500)
    }
    window.on('resize', later)
    window.on('move', later)
    window.on('maximize', later)
    window.on('unmaximize', later)
    window.on('close', save)
    window.on('closed', () => clearTimeout(timer))
  }

  // Applies to every web contents, the shell's own pages too: those may go
  // nowhere.
  private guard(contents: WebContents): void {
    const go = (url: string): boolean => {
      if (!this.owns(contents)) return false
      const destination = classify(url, this.host.origin())
      if (destination === 'external') void shell.openExternal(url)
      return destination === 'inside'
    }
    contents.on('will-navigate', (event) => {
      if (!go(event.url)) event.preventDefault()
    })
    contents.on('will-redirect', (event) => {
      if (event.isMainFrame && !go(event.url)) event.preventDefault()
    })
    contents.on('will-attach-webview', (event) => event.preventDefault())
    contents.setWindowOpenHandler(({ url }) => {
      // Deferred, so that no window is made inside the handler.
      if (go(url)) setImmediate(() => void this.show(url))
      return { action: 'deny' }
    })
    contents.on('context-menu', (_event, params) => {
      const s = this.host.strings
      // The window clicked: on macOS another one may keep the focus.
      const window = BrowserWindow.fromWebContents(contents) ?? undefined
      const isFile = this.file(window) !== null
      if (!this.owns(contents) || (!params.isEditable && !params.selectionText && !isFile)) return
      Menu.buildFromTemplate([
        { label: s.saveFile, visible: isFile, click: () => this.saveFile(window) },
        ...params.dictionarySuggestions.map((word) => ({ label: word, click: () => contents.replaceMisspelling(word) })),
        { role: 'cut', label: s.cut, visible: params.isEditable },
        { role: 'copy', label: s.copy },
        { role: 'paste', label: s.paste, visible: params.isEditable },
        { role: 'pasteAndMatchStyle', label: s.pasteAndMatch, visible: params.isEditable },
        { role: 'selectAll', label: s.selectAll },
      ]).popup()
    })
  }
}
