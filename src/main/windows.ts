// The app's windows: how they are made, where they may go and how they close.
import { app, BrowserWindow, Menu, nativeTheme, screen, type Session, shell, type WebContents, type WebPreferences } from 'electron'
import { join } from 'node:path'
import { accountArgument, copiesArgument, eventChannel, integratedArgument, twoPlacesArgument } from '../shared/bridge.ts'
import { type Closable, closeWindows } from './closing.ts'
import { isApi } from './carrierRules.ts'
import { classify, enginePath, fileName } from './navigation.ts'
import { contextTemplate } from './menu.ts'
import { cascadeWindow, maxWindows, placeWindow, type SavedWindow } from './settings.ts'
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

// Asks a page as Chromium does before it closes, with the same event. The page may take
// its time, and need not have been clicked for its refusal to count.
const mayGo = `(() => {
  const event = new Event('beforeunload', { cancelable: true })
  dispatchEvent(event)
  return !event.defaultPrevented
})()`

// Whose pages a window shows: this computer's, or those of a server.
export interface Place {
  id: 'local' | 'account'
  session: Session
  // Also while what serves it is down.
  origin(): string | null
  // Its spaces can be kept on this device.
  keepsSpaces?: boolean
}

export interface WindowsHost {
  // The place of a window when none is named.
  place: Place
  // The server's, in a build that has one.
  account: Place | undefined
  strings: Strings
  // Whether the page draws the title row (titleBar.ts).
  integrated(place: Place['id']): boolean
  // A window's title row became higher or lower.
  titleBarMoved(window: BrowserWindow): void
  // Where the windows were, the one last used first.
  savedPlaces(): SavedWindow[]
  // last: whose window was used last.
  savePlaces(places: SavedWindow[], last: Place['id']): void
  // The app goes on without a window (closing.ts).
  staysOpen: boolean
  // The last window has gone, and the app goes on.
  emptied(): void
  // The last window is being closed: the whole app quits.
  quit(): void
  // A window is about to be asked to close.
  closingOne(window: BrowserWindow): void
  // silent: its page gave no answer, and had not told of text before.
  ask(window: BrowserWindow, silent: boolean): Promise<'keep' | 'quit'>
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
  // Of those, the ones whose page has let them go: the next close goes through.
  private readonly going = new Set<BrowserWindow>()
  // The questions that are open, each on its window.
  private readonly questions = new Map<BrowserWindow, Promise<'keep' | 'quit'>>()
  // The pages that have not answered yet whether their window may go.
  private readonly silent = new Set<WebContents>()
  // All are being closed; true once they are.
  private closingAll: Promise<boolean> | undefined
  // The last window, asked to close: the app decides whether it goes.
  private readonly last = new Set<BrowserWindow>()
  // The pages that said they hold text the engine does not have yet.
  private readonly unsent = new Set<WebContents>()
  // How high each window's title row is, in the window's own px.
  private readonly strips = new Map<BrowserWindow, number>()
  // Without a display Electron has no controls to draw, and none to change.
  private readonly headless = app.commandLine.getSwitchValue('ozone-platform') === 'headless'
  // The one last used first.
  private recent: BrowserWindow[] = []
  // Of an earlier run, not brought back yet.
  private earlier: SavedWindow[]
  // Where a window is to open its page again; until it has.
  private readonly paths = new Map<BrowserWindow, string>()
  // To be maximized when they are first shown.
  private readonly toMaximize = new WeakSet<BrowserWindow>()
  // The app starts again at once: the pages are kept with the places.
  private withPages = false
  // While the app closes its windows, what was saved stays.
  private frozen = false
  private saving: NodeJS.Timeout | undefined
  // The window each one was asked from.
  private readonly openers = new WeakMap<BrowserWindow, BrowserWindow>()
  // The place of the window used last. Of several that close together it is known as the
  // first begins to: which of them is gone last says nothing.
  private lastPlace: Place

  constructor(host: WindowsHost) {
    this.host = host
    this.lastPlace = host.place
    this.earlier = host.savedPlaces()
    app.on('web-contents-created', (_event, contents) => this.guard(contents))
  }

  list(place?: Place['id']): BrowserWindow[] {
    return [...this.all].filter((w) => place === undefined || this.places.get(w)?.id === place)
  }

  // The one last used of a place.
  lastUsed(place: Place['id']): BrowserWindow | undefined {
    return this.recent.find((w) => this.places.get(w)?.id === place)
  }

  // Brings back the further windows an earlier run had on a place, once that
  // place serves its pages.
  restore(place: Place): void {
    const mine = this.earlier.filter((w) => (w.account ? 'account' : 'local') === place.id)
    this.earlier = this.earlier.filter((w) => !mine.includes(w))
    const url = `${place.origin()}/`
    for (const saved of mine) {
      const window = this.open(url, place, false, undefined, saved)
      void this.show(this.pageOf(window) ?? url, window)
    }
  }

  // The page a window showed when the app was started again for an update.
  pageOf(window: BrowserWindow): string | null {
    const path = this.paths.get(window)
    const origin = this.places.get(window)?.origin()
    return path !== undefined && origin ? enginePath(path, origin) : null
  }

  // Nothing of a person who has signed out of a place is opened again.
  forgetPages(place: Place['id']): void {
    for (const window of this.list(place)) this.paths.delete(window)
    for (const saved of this.earlier) if ((saved.account ? 'account' : 'local') === place) delete saved.path
    this.savePlaces()
  }

  // A window of a place, from the one it is asked from.
  openFrom(url: string, place: Place, from: BrowserWindow | undefined): void {
    const window = this.open(url, place, false, from)
    if (from) this.openers.set(window, from)
    void this.show(url, window)
  }

  openerOf(window: BrowserWindow): BrowserWindow | undefined {
    const opener = this.openers.get(window)
    return opener && !opener.isDestroyed() ? opener : undefined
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
  showStart(window: BrowserWindow, path = '/'): void {
    window.show()
    const url = `${this.places.get(window)?.origin()}${path}`
    // Not from inside the event that asks for this.
    setImmediate(() => !window.isDestroyed() && void this.show(url, window))
  }

  placeUsedLast(): Place['id'] {
    return this.lastPlace.id
  }

  // The place of the last window. One whose engine never ran has no address: then
  // the server's, if there is one.
  startPlace(): Place | undefined {
    return this.lastPlace.origin() ? this.lastPlace : this.host.account
  }

  openStart(path = '/'): BrowserWindow | undefined {
    const place = this.startPlace()
    if (!place) return
    const window = this.open(`${place.origin()}${path}`, place)
    this.showStart(window, path)
    return window
  }

  // Shows a covered window for the first time, once its start screen is there.
  reveal(window: BrowserWindow): void {
    if (!this.toMaximize.delete(window)) return window.show()
    // This shows it, and leaves the keyboard where it was.
    window.maximize()
    window.focus()
  }

  // Whether a window shows this path of the interface, whatever follows it.
  isAt(window: BrowserWindow, path: string): boolean {
    const url = URL.parse(window.webContents.getURL())
    return url !== null && url.origin === this.places.get(window)?.origin() && url.pathname === new URL(path, url).pathname
  }

  isUnsent(window: BrowserWindow): boolean {
    return this.unsent.has(window.webContents)
  }

  // Shows a window made over another (open()), which then closes: like any other, so
  // one that holds text stays until the person has said what becomes of it. goes: false
  // when that one is to stay after all.
  replace(over: BrowserWindow, window: BrowserWindow, goes: boolean): void {
    if (over.isFullScreen()) window.setFullScreen(true)
    this.recent = [window, ...this.recent.filter((w) => w !== window)]
    this.reveal(window)
    if (goes) void this.closeOne(over)
  }

  // Another window for one under its start screen, at the same place and for the same page.
  anew(over: BrowserWindow): BrowserWindow {
    const window = this.open('', this.places.get(over), true, undefined, undefined, over)
    const path = this.paths.get(over)
    if (path !== undefined) this.paths.set(window, path)
    return window
  }

  // Closes a window whose place another one that is open has taken.
  leave(window: BrowserWindow): void {
    if (!this.closing.has(window)) void this.closeOne(window)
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
    return focused && this.all.has(focused) ? focused : this.recent[0]
  }

  // The name of the file a window shows, or null when it shows a page.
  file(window: BrowserWindow | undefined): string | null {
    if (!window || window.isDestroyed()) return null
    // A window on its way out: not destroyed yet, but its contents gone or
    // destroyed.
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
  // from: the window it comes from. saved: where an earlier run had it, which
  // leaves the keyboard where it is.
  // over: the window whose place on the screen it takes; it stays out of sight until
  // it does (replace()).
  open(url = '', place = this.host.place, covered = false, from = this.current(), saved?: SavedWindow, over?: BrowserWindow): BrowserWindow {
    // The first of a place takes where an earlier run had one, whatever else is
    // open: it would otherwise be brought back beside it.
    const earlier = saved ?? (this.lastUsed(place.id) ? undefined : this.takeEarlier(place))
    const before = over ? undefined : earlier
    const source = !before && from && !from.isDestroyed() ? from : undefined
    const { maximized, ...bounds } = over ? { ...over.getNormalBounds(), maximized: over.isMaximized() } : source ? this.beside(source) : this.placed(before ?? this.host.savedPlaces()[0])
    const integrated = this.host.integrated(place.id) && fileName(url, place.origin()) === null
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
        additionalArguments: [...(integrated ? [integratedArgument] : []), ...(place.id === 'account' ? [accountArgument] : []), ...(place.keepsSpaces ? [copiesArgument] : []), ...(place.id === 'local' && this.host.account ? [twoPlacesArgument] : [])],
      },
    })
    this.all.add(window)
    this.places.set(window, place)
    if (saved || over) this.recent.push(window)
    else this.recent.unshift(window)
    if (integrated) this.strips.set(window, usualHeight)
    if (before?.path !== undefined) this.paths.set(window, before.path)
    // Maximizing shows a window: one that may yet go without a page waits, and so
    // does one whose start screen is not there yet.
    if (maximized && (covered || over)) this.toMaximize.add(window)
    else if (maximized && source) window.once('ready-to-show', () => window.maximize())
    else if (maximized) window.maximize()
    if (!covered && !over)
      window.once('ready-to-show', () => {
        if (!saved) return window.show()
        window.showInactive()
        // It lies on top all the same, over the one that has the keyboard.
        this.current()?.moveTop()
      })
    this.keepPlace(window)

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
    contents.on('did-navigate', (_event, url) => {
      this.unsent.delete(contents)
      if (this.hasPage(url, place)) this.paths.delete(window)
      const file = this.file(window)
      if (file) window.setTitle(file)
    })
    contents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown') this.host.typed()
    })
    contents.on('render-process-gone', (_event, { reason, exitCode }) => {
      if (reason !== 'clean-exit') console.error(`the process of a page is gone: ${reason} (${exitCode})`)
      this.unsent.delete(contents)
      if (reason !== 'clean-exit' && !this.closing.has(window)) void this.pageGone(window)
    })

    // Something was typed after all.
    contents.on('will-prevent-unload', () => this.going.delete(window))
    window.on('close', (event) => {
      if (this.going.has(window)) return
      event.preventDefault()
      // Pressed again while its page is still being asked.
      if (this.closing.has(window)) return
      if (this.all.size > 1) return void this.closeOne(window)
      this.savePlaces()
      if (this.host.staysOpen) return void this.closeOne(window)
      this.last.add(window)
      this.host.closingOne(window)
      this.host.quit()
    })
    window.on('closed', () => {
      this.all.delete(window)
      if (!this.closing.has(window)) this.lastPlace = place
      this.places.delete(window)
      this.closing.delete(window)
      this.going.delete(window)
      this.last.delete(window)
      this.strips.delete(window)
      this.paths.delete(window)
      this.unsent.delete(contents)
      this.silent.delete(contents)
      this.recent = this.recent.filter((w) => w !== window)
      // Not at once: a taskbar or a dock closes all one after the other, and then
      // they are all to come back.
      this.saveSoon(1_000)
      if (this.all.size > 0) return
      if (this.host.staysOpen) this.host.emptied()
      // Not reached by closing the last window, which quits first.
      else this.host.quit()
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
  // pages: they are to be opened again.
  closeAll(options: { hurry: AbortSignal; deadline?: number; pages?: boolean }): Promise<boolean> {
    return (this.closingAll = this.closeEach(options).finally(() => (this.closingAll = undefined)))
  }

  private async closeEach({ pages = false, ...options }: { hurry: AbortSignal; deadline?: number; pages?: boolean }): Promise<boolean> {
    this.withPages = pages
    this.savePlaces()
    this.frozen = true
    const windows = this.list()
    for (const w of windows) this.closing.add(w)
    const closed = await closeWindows(windows.map((w) => this.closable(w)), {
      // On one that still holds: the others have gone.
      ask: async () => {
        // One that was closed by itself just before may have its question open. The
        // answer is for that window alone.
        for (const [window, answer] of this.questions) {
          if ((await answer) === 'keep') return 'keep'
          if (!window.isDestroyed()) window.destroy()
        }
        const holding = this.list()
        const current = this.current()
        const window = current && holding.includes(current) ? current : holding[0]
        return window ? this.ask(window) : 'quit'
      },
      ...options,
    })
    if (!closed) {
      this.closing.clear()
      this.going.clear()
      this.stays()
      this.frozen = false
      this.withPages = false
      this.savePlaces()
    }
    return closed
  }

  private async closeOne(window: BrowserWindow): Promise<void> {
    if (this.closing.size === 0) this.lastPlace = this.places.get(this.recent[0] ?? window) ?? this.lastPlace
    this.closing.add(window)
    this.host.closingOne(window)
    const ask = async () => {
      // All are being closed by now: that has a question of its own, and one answer.
      if (this.closingAll) return (await this.closingAll) ? 'quit' : 'keep'
      return this.closing.has(window) ? this.ask(window) : 'keep'
    }
    if (await closeWindows([this.closable(window)], { ask })) return
    this.closing.delete(window)
    this.going.delete(window)
  }

  private ask(window: BrowserWindow): Promise<'keep' | 'quit'> {
    const answer = this.host.ask(window, this.silent.has(window.webContents) && !this.isUnsent(window)).finally(() => this.questions.delete(window))
    this.questions.set(window, answer)
    return answer
  }

  private closable(window: BrowserWindow): Closable {
    return {
      isDestroyed: () => window.isDestroyed(),
      mayGo: () => this.mayGo(window),
      close: () => {
        this.going.add(window)
        window.close()
      },
      destroy: () => window.destroy(),
    }
  }

  // Without a page, or with a file, there is nothing to ask for.
  private mayGo(window: BrowserWindow): Promise<boolean> {
    const contents = window.webContents
    if (contents.isCrashed() || contents.getURL() === '' || this.file(window) !== null) return Promise.resolve(true)
    this.silent.add(contents)
    return new Promise((resolve) => {
      const answer = (may: boolean) => {
        this.silent.delete(contents)
        contents.off('render-process-gone', gone)
        contents.off('did-navigate', moved)
        resolve(may)
      }
      const gone = () => answer(true)
      // The next page is asked.
      const moved = () => answer(false)
      contents.on('render-process-gone', gone)
      contents.on('did-navigate', moved)
      // At once: as the session ends, this process stands still right after.
      try {
        contents.mainFrame.executeJavaScript(mayGo).then((may) => answer(may !== false), gone)
      } catch {
        gone()
      }
    })
  }

  private async pageGone(window: BrowserWindow): Promise<void> {
    // It may have died before it was first shown.
    window.show()
    const answer = await this.host.pageGone(window)
    if (window.isDestroyed()) return
    if (answer === 'reload') window.webContents.reload()
    else if (answer === 'close') window.close()
  }

  private workAreas() {
    return [screen.getPrimaryDisplay(), ...screen.getAllDisplays()].map((d) => d.workArea)
  }

  private placed(saved: SavedWindow | undefined) {
    return placeWindow(saved, this.workAreas())
  }

  private beside(from: BrowserWindow) {
    const bounds = from.getNormalBounds()
    return { ...cascadeWindow(bounds, screen.getDisplayMatching(bounds).workArea), maximized: from.isMaximized() }
  }

  // Where a window of this place was in an earlier run, if not brought back yet.
  private takeEarlier(place: Place): SavedWindow | undefined {
    const at = this.earlier.findIndex((w) => (w.account ? 'account' : 'local') === place.id)
    return at < 0 ? undefined : this.earlier.splice(at, 1)[0]
  }

  private saveSoon(ms: number): void {
    clearTimeout(this.saving)
    this.saving = setTimeout(() => this.savePlaces(), ms)
  }

  // A window showing a file is not brought back.
  private savePlaces(): void {
    clearTimeout(this.saving)
    if (this.frozen) return
    const open = this.recent.filter((w) => !w.isDestroyed())
    const pages = open.filter((w) => this.file(w) === null)
    const places = (pages.length > 0 ? pages : open).map((w): SavedWindow => ({
      ...w.getNormalBounds(),
      maximized: w.isMaximized(),
      ...(this.places.get(w)?.id === 'account' ? { account: true } : {}),
      ...this.pathOf(w),
    }))
    if (places.length > 0) this.host.savePlaces([...places, ...this.earlier].slice(0, maxWindows), this.places.get(open[0]!)?.id ?? 'local')
  }

  private pathOf(window: BrowserWindow): { path?: string } {
    const asked = this.paths.get(window)
    if (asked !== undefined) return { path: asked }
    const place = this.places.get(window)
    const url = window.webContents.getURL()
    if (!this.withPages || !place || !this.hasPage(url, place) || this.file(window) !== null) return {}
    const { pathname, search, hash } = new URL(url)
    const path = pathname + search + hash
    return enginePath(path, `${place.origin()}`) ? { path } : {}
  }

  private keepPlace(window: BrowserWindow): void {
    const later = () => this.saveSoon(500)
    window.on('resize', later)
    window.on('move', later)
    window.on('maximize', later)
    window.on('unmaximize', later)
    window.on('focus', () => {
      this.recent = [window, ...this.recent.filter((w) => w !== window)]
      later()
    })
  }

  // Whether an address is one a window of the app can show for this place: not
  // another site, nor what is shown or saved elsewhere (go() below).
  private hasPage(url: string, place: Place): boolean {
    if (classify(url, place.origin()) !== 'inside') return false
    return place.id !== 'account' || (!isApi(url) && !new URL(url).pathname.startsWith('/p/'))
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
      const from = BrowserWindow.fromWebContents(contents) ?? undefined
      // An answer of a server's API is a file, never a page (carrier.ts): it
      // is downloaded here, and no window is made that would stay empty.
      if (place?.id === 'account' && isApi(url)) contents.downloadURL(url)
      else if (place) setImmediate(() => this.openFrom(url, place, from))
      return { action: 'deny' }
    })
    contents.on('context-menu', (_event, params) => {
      const s = this.host.strings
      // The window clicked: on macOS another one may keep the focus.
      const window = BrowserWindow.fromWebContents(contents) ?? undefined
      const place = this.placeOf(contents)
      if (!place) return
      const link = params.linkURL
      const template = contextTemplate(
        s,
        {
          link: this.hasPage(link, place),
          file: this.file(window) !== null,
          editable: params.isEditable,
          selection: params.selectionText !== '',
          suggestions: params.dictionarySuggestions,
        },
        {
          openLink: () => this.openFrom(link, place, window),
          saveFile: () => this.saveFile(window),
          replace: (word) => contents.replaceMisspelling(word),
        },
      )
      if (template) Menu.buildFromTemplate(template).popup()
    })
  }
}
