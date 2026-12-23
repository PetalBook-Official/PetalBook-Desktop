// The app's windows: how they are made, where they may go and how they close.
import { app, BrowserWindow, Menu, nativeTheme, screen, type Session, shell, type WebContents, type WebPreferences } from 'electron'
import { join } from 'node:path'
import { accountArgument, eventChannel, integratedArgument } from '../shared/bridge.ts'
import { closeWindows } from './closing.ts'
import { isApi } from './carrierRules.ts'
import { classify, fileName } from './navigation.ts'
import { placeWindow, type SavedWindow } from './settings.ts'
import type { Strings } from './strings.ts'
import { buttonPosition, minWidth, overlay, stripHeight, type TitleBar, usualHeight, widened, windowOptions } from './titleBar.ts'

const minHeight = 480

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

// Whose pages a window shows: this computer's, or those of a server.
export interface Place {
  id: 'local' | 'account'
  session: Session
  // Also while what serves it is down.
  origin(): string | null
}

export interface WindowsHost {
  // The place of a window when none is named.
  place: Place
  // The server's, in a build that has one.
  account: Place | undefined
  strings: Strings
  // Whether the page draws the title row (titleBar.ts).
  integrated: boolean
  // A window's title row became higher or lower.
  titleBarMoved(window: BrowserWindow): void
  savedPlace(): SavedWindow | undefined
  savePlace(place: SavedWindow): void
  // The last window is being closed: the whole app quits.
  quit(): void
  // A window is about to be asked to close.
  closingOne(window: BrowserWindow): void
  ask(window: BrowserWindow): Promise<'keep' | 'quit'>
  // The window's own process died. 'wait': something else loads it again.
  pageGone(window: BrowserWindow): Promise<'reload' | 'close' | 'wait'>
  // A key was pressed in a page.
  typed(): void
  // Windows is about to end the session; true asks it to wait.
  sessionEnding(): boolean
  sessionEnded(): void
}

export class Windows {
  private readonly host: WindowsHost
  private readonly all = new Set<BrowserWindow>()
  private readonly places = new Map<BrowserWindow, Place>()
  private readonly closing = new Set<BrowserWindow>()
  // The last window, asked to close: the app decides whether it goes. Apart
  // from closing, which lets the next close through.
  private readonly last = new Set<BrowserWindow>()
  // The pages that said they hold text the engine does not have yet.
  private readonly unsent = new Set<WebContents>()
  // How high each window's title row is, in the window's own px.
  private readonly strips = new Map<BrowserWindow, number>()
  // Without a display Electron has no controls to draw, and none to change.
  private readonly headless = app.commandLine.getSwitchValue('ozone-platform') === 'headless'
  private main: BrowserWindow | undefined
  // The place of the window that went last.
  private lastPlace: Place

  constructor(host: WindowsHost) {
    this.host = host
    this.lastPlace = host.place
    app.on('web-contents-created', (_event, contents) => this.guard(contents))
  }

  list(place?: Place['id']): BrowserWindow[] {
    return [...this.all].filter((w) => place === undefined || this.places.get(w)?.id === place)
  }

  placeOf(contents: WebContents): Place | undefined {
    const window = this.list().find((w) => w.webContents === contents)
    return window && this.places.get(window)
  }

  owns(contents: WebContents): boolean {
    return this.list().some((w) => w.webContents === contents)
  }

  // Asked to close, and not kept open since.
  isClosing(window: BrowserWindow): boolean {
    return this.closing.has(window) || this.last.has(window)
  }

  // Closing for good unless kept: not one the app has yet to decide on.
  isBeingClosed(window: BrowserWindow): boolean {
    return this.closing.has(window)
  }

  // The app does not quit after all.
  stays(): void {
    this.last.clear()
  }

  // Shows the start page of the window's place, for one that stays although
  // what it was made for is no page.
  showStart(window: BrowserWindow): void {
    window.show()
    const url = `${this.places.get(window)?.origin()}/`
    // Not from inside the event that asks for this.
    setImmediate(() => !window.isDestroyed() && void this.show(url, window))
  }

  // In the place of the last window. One whose engine never ran has no address:
  // then the server's, if there is one.
  openStart(): BrowserWindow | undefined {
    const place = this.lastPlace.origin() ? this.lastPlace : this.host.account
    if (!place) return
    const window = this.open(`${place.origin()}/`, place)
    this.showStart(window)
    return window
  }

  setUnsent(contents: WebContents, unsent: boolean): void {
    if (unsent && this.owns(contents)) this.unsent.add(contents)
    else this.unsent.delete(contents)
  }

  hasUnsent(): boolean {
    return this.unsent.size > 0
  }

  // 0 with the system's frame, whose title bar is above the page.
  stripHeight(window: BrowserWindow): number {
    return this.strips.get(window) ?? 0
  }

  // What the page says of its title row: the controls follow it.
  setTitleBar(window: BrowserWindow, bar: TitleBar): void {
    if (!this.strips.has(window)) return
    const zoom = window.webContents.getZoomFactor()
    const strip = stripHeight(bar.height, zoom)
    if (process.platform === 'darwin') window.setWindowButtonPosition(buttonPosition(strip))
    else if (!this.headless) window.setTitleBarOverlay(overlay(bar, zoom))
    this.keepWide(window, zoom)
    if (strip === this.strips.get(window)) return
    this.strips.set(window, strip)
    this.host.titleBarMoved(window)
  }

  // A zoomed page needs a wider window for its row.
  private keepWide(window: BrowserWindow, zoom: number): void {
    const bounds = window.getBounds()
    const area = screen.getDisplayMatching(bounds).workArea
    const width = minWidth(true, zoom, area.width)
    if (width === window.getMinimumSize()[0]) return
    window.setMinimumSize(width, minHeight)
    if (bounds.width < width && !window.isMaximized() && !window.isFullScreen()) window.setBounds(widened(bounds, width, area))
  }

  // The window a menu command is meant for.
  current(): BrowserWindow | undefined {
    const focused = BrowserWindow.getFocusedWindow()
    return focused && this.all.has(focused) ? focused : (this.main ?? this.list()[0])
  }

  // The name of the file a window shows, or null when it shows a page.
  file(window: BrowserWindow | undefined): string | null {
    if (!window || window.isDestroyed()) return null
    // The stopped view closes while the window under it is on its way out: not
    // destroyed yet, but its contents gone or destroyed.
    const contents = window.webContents as WebContents | null
    const place = this.places.get(window)
    return contents && !contents.isDestroyed() && place ? fileName(contents.getURL(), place.origin()) : null
  }

  // Asked of the session: the engine serves a file as a sandboxed document,
  // which may not start a download itself.
  saveFile(window = this.current()): void {
    if (window && this.file(window)) this.places.get(window)?.session.downloadURL(window.webContents.getURL())
  }

  // A window that cannot load stays as it is; a download is not a page.
  show(url: string, window = this.open(url)): Promise<void> {
    return window.loadURL(url).catch(() => {})
  }

  focus(window = this.current()): void {
    if (!window) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }

  // url: what it is made for. A file is a bare document, which draws no title row,
  // so its window keeps the system's frame.
  // covered: the start screen lies over it and shows it (startView.ts).
  open(url = '', place = this.host.place, covered = false): BrowserWindow {
    const isMain = !this.main
    const spot = isMain
      ? placeWindow(this.host.savedPlace(), [screen.getPrimaryDisplay(), ...screen.getAllDisplays()].map((d) => d.workArea))
      : { width: 900, height: 700, maximized: false }
    const { maximized, ...bounds } = spot
    const integrated = this.host.integrated && fileName(url, place.origin()) === null
    const window = new BrowserWindow({
      ...bounds,
      // It may have been saved narrower, with the system's frame.
      width: Math.max(bounds.width, minWidth(integrated)),
      ...windowOptions(process.platform, { integrated, dark: nativeTheme.shouldUseDarkColors, headless: this.headless }),
      minHeight,
      show: false,
      title: 'PetalBook',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#ffffff',
      webPreferences: {
        ...webPreferences('app.cjs'),
        session: place.session,
        additionalArguments: [...(integrated ? [integratedArgument] : []), ...(place.id === 'account' ? [accountArgument] : [])],
      },
    })
    this.all.add(window)
    this.places.set(window, place)
    if (integrated) this.strips.set(window, usualHeight)
    if (isMain) this.main = window
    if (maximized) window.maximize()
    if (!covered) window.once('ready-to-show', () => window.show())
    if (isMain) this.keepPlace(window)

    const contents = window.webContents
    const tellFocus = () => {
      if (!contents.isDestroyed()) contents.send(eventChannel, 'app.focus', { focused: window.isFocused() })
    }
    window.on('focus', tellFocus)
    window.on('blur', tellFocus)
    // A page takes its window to be the one in use until it hears otherwise.
    contents.on('did-finish-load', () => {
      if (window.isVisible() && !window.isFocused()) tellFocus()
    })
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
      if (this.all.size > 1) return void this.closeOne(window)
      this.last.add(window)
      this.host.closingOne(window)
      this.host.quit()
    })
    window.on('closed', () => {
      this.all.delete(window)
      this.lastPlace = place
      this.places.delete(window)
      this.closing.delete(window)
      this.last.delete(window)
      this.strips.delete(window)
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
    if (!closed) {
      this.closing.clear()
      this.stays()
    }
    return closed
  }

  private async closeOne(window: BrowserWindow): Promise<void> {
    this.closing.add(window)
    this.host.closingOne(window)
    if (!(await closeWindows([window], { ask: () => this.host.ask(window) }))) this.closing.delete(window)
  }

  private async pageGone(window: BrowserWindow): Promise<void> {
    // It may have died before it was first shown.
    window.show()
    const answer = await this.host.pageGone(window)
    if (window.isDestroyed()) return
    if (answer === 'reload') window.webContents.reload()
    else if (answer === 'close') window.close()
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
      const place = this.placeOf(contents)
      if (!place) return false
      const destination = classify(url, place.origin())
      if (destination === 'external') void shell.openExternal(url)
      if (destination !== 'inside') return false
      // A published page is for anyone: it is not shown in the app.
      if (place.id === 'account' && new URL(url).pathname.startsWith('/p/')) {
        void shell.openExternal(url)
        return false
      }
      return true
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
      const place = this.placeOf(contents)
      if (!go(url)) return { action: 'deny' }
      // An answer of a server's API is a file, never a page (carrier.ts): it
      // is downloaded here, and no window is made that would stay empty.
      if (place?.id === 'account' && isApi(url)) contents.downloadURL(url)
      else setImmediate(() => void this.show(url, this.open(url, place)))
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
