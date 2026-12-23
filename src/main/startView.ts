// The start screen: a view of the shell's own over a window whose interface is
// not there yet. The page loads beneath it, and it goes when the page has drawn.
// When that cannot be, it says so in the same window, with Restart, Copy Report
// and Quit. Its preload and channel are out of the web content's reach.
import { BrowserWindow, ipcMain, WebContentsView } from 'electron'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Lang, Strings } from './strings.ts'
import { filledIn, webPreferences } from './windows.ts'

export interface StartHost {
  lang: Lang
  strings: Strings
  // What the window's title row takes at the top; 0 with the system's frame.
  stripHeight(window: BrowserWindow): number
  // No other window is open.
  alone(): boolean
  restart(): void
  copyDiagnostics(): void
  quit(): void
}

interface Cover {
  window: BrowserWindow
  // None once its own process has died.
  view: WebContentsView | undefined
  mode: 'starting' | 'failed'
  // Asked for with Restart: what says that it is starting is there at once.
  again: boolean
  shown: boolean
  // The page has faded out.
  gone?: () => void
  // The page beneath is drawn, and the cover fades.
  lifting: boolean
  // The process of the page beneath died once while it was waited for.
  lost: boolean
  // The empty document the window holds meanwhile: one with none at all is never
  // ready for whoever attaches to it, as the app's tests do.
  blank: Promise<void>
  // Settles when the start under way is over for this window.
  ended: Promise<void>
  end(): void
  place(): void
  focus(): void
}

// How long the page beneath may take to draw after it has loaded, and the
// start screen to fade.
const drawLimit = 5_000
const frameLimit = 100
const fadeLimit = 500

// Settles when the page has drawn its heading. It is asked from here, as the
// timers of a page that nobody can see are slowed down, and such a page draws no
// frames, so the wait for two of them ends by itself.
function drawn(window: BrowserWindow): Promise<unknown> {
  const contents = window.webContents
  const limit = Date.now() + drawLimit
  const look = async () => {
    while (Date.now() < limit && !(await contents.executeJavaScript(`document.querySelector('h1') !== null`))) await delay(30)
    const frames = contents.executeJavaScript(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))`)
    // A page in sight is waited for, however slow it is to paint.
    const seen = window.isVisible() && !window.isMinimized()
    await Promise.race([frames, delay(seen ? Math.max(frameLimit, limit - Date.now()) : frameLimit, undefined, { ref: false })])
  }
  return Promise.race([look().catch(() => {}), delay(drawLimit, undefined, { ref: false })])
}

function ending(): Pick<Cover, 'ended' | 'end'> {
  let end = () => {}
  const ended = new Promise<void>((resolve) => (end = resolve))
  return { ended, end }
}

export class StartView {
  // At most one: it is only for the window that waits for the first page.
  private cover: Cover | undefined
  private readonly host: StartHost

  constructor(host: StartHost) {
    this.host = host
    ipcMain.handle('petalbook:start', (event, action: unknown) => {
      const cover = this.cover
      if (!cover || event.sender !== cover.view?.webContents || event.senderFrame !== event.sender.mainFrame) return null
      const s = this.host.strings
      if (action === 'info')
        return {
          lang: this.host.lang === 'zh' ? 'zh-CN' : 'en',
          mode: cover.mode,
          again: cover.again,
          strip: this.host.stripHeight(cover.window),
          line: s.startingLine,
          title: s.errorTitle,
          body: s.crashBody,
          restart: s.restart,
          copy: s.copyReport,
          copied: s.copied,
          quit: this.host.alone() ? s.quitButton : s.findClose,
        }
      if (action === 'restart') this.retry()
      else if (action === 'copy') this.host.copyDiagnostics()
      else if (action === 'quit' && this.host.alone()) this.host.quit()
      else if (action === 'quit') cover.window.close()
      else if (action === 'gone') cover.gone?.()
      return null
    })
  }

  // Covers a window that is not shown yet, and shows it.
  open(window: BrowserWindow, mode: Cover['mode'] = 'starting'): void {
    this.drop()
    const place = () => {
      const [width = 0, height = 0] = window.getContentSize()
      this.cover?.view?.setBounds({ x: 0, y: 0, width, height })
    }
    const blank = window.webContents.getURL() ? Promise.resolve() : window.loadURL('about:blank').catch(() => {})
    // Windows and Linux give the keyboard to the page beneath whenever the
    // window gets it; after that, it is handed back.
    const focus = () => setImmediate(() => this.cover === cover && cover.view?.webContents.focus())
    const cover: Cover = { window, view: undefined, mode, again: false, shown: false, lifting: false, lost: false, blank, ...ending(), place, focus }
    this.cover = cover
    window.on('resize', place)
    window.on('focus', focus)
    window.once('closed', () => {
      if (this.cover === cover) this.drop()
    })
    this.make(cover)
  }

  // The window it covers.
  current(): BrowserWindow | undefined {
    return this.cover?.window
  }

  // The same, while its interface is still awaited.
  waiting(): BrowserWindow | undefined {
    return this.cover?.mode === 'starting' ? this.cover.window : undefined
  }

  // Loads the page beneath and lifts the cover when it has drawn. Returns when
  // there is nothing more to do for this window; throws when the page cannot be
  // loaded.
  async enter(url: string): Promise<void> {
    const cover = this.cover
    if (!cover) return
    const { window, ended, blank } = cover
    const load = async () => {
      try {
        // Only then: sent elsewhere while it still loads, the window's process
        // now and then crashes.
        await blank
        await window.loadURL(url).catch((error: unknown) => {
          // Another load took its place.
          if ((error as { code?: string }).code !== 'ERR_ABORTED') throw error
        })
        await drawn(window)
        return true
      } catch (error) {
        if (window.isDestroyed()) return false
        throw error
      }
    }
    // A window that closes, or an engine that stops, must not leave this waiting.
    if (!(await Promise.race([load(), ended.then(() => false)]))) return
    if (this.cover === cover && cover.mode === 'starting') await this.lift(cover)
  }

  // It cannot start: said in the same window.
  fail(): void {
    const cover = this.cover
    if (!cover || cover.mode === 'failed') return
    cover.mode = 'failed'
    cover.end()
    if (cover.view) this.load(cover)
    else this.make(cover)
  }

  // The process of the covered page died. While it is waited for there is no
  // page to ask about: the start takes it up once more, and a second time it
  // cannot start. False when the page had drawn already.
  pageLost(window: BrowserWindow): boolean {
    const cover = this.cover
    if (!cover || cover.window !== window || cover.lifting) return false
    if (cover.mode === 'failed') return true
    if (cover.lost) this.fail()
    else {
      cover.lost = true
      // Ends the load under way, so that enter() is called again.
      cover.end()
      Object.assign(cover, ending())
    }
    return true
  }

  // For a window whose own page died, or that needs no cover any more.
  drop(window?: BrowserWindow): void {
    const cover = this.cover
    if (!cover || (window && cover.window !== window)) return
    this.cover = undefined
    cover.end()
    const view = cover.view
    cover.view = undefined
    if (!cover.window.isDestroyed()) {
      this.show(cover)
      cover.window.off('resize', cover.place)
      cover.window.off('focus', cover.focus)
      if (view) cover.window.contentView.removeChildView(view)
      if (cover.window.isFocused()) cover.window.webContents.focus()
    }
    view?.webContents.close()
  }

  // For the smoke test: shows the failure and returns the label of Restart.
  async check(window: BrowserWindow): Promise<string> {
    this.open(window, 'failed')
    const label = await filledIn(this.cover!.view!.webContents, "document.getElementById('restart')?.textContent")
    this.drop()
    return label
  }

  private retry(): void {
    const cover = this.cover
    if (!cover || cover.mode !== 'failed') return
    Object.assign(cover, ending(), { mode: 'starting', again: true, lost: false })
    this.load(cover)
    this.host.restart()
  }

  private make(cover: Cover): void {
    const view = new WebContentsView({ webPreferences: webPreferences('start.cjs') })
    cover.view = view
    // The page paints its own ground, and fades to what is beneath.
    view.setBackgroundColor('#00000000')
    // Zoom is kept for all the shell's own files together.
    view.webContents.on('dom-ready', () => view.webContents.setZoomFactor(1))
    view.webContents.on('render-process-gone', (_event, { reason }) => {
      if (reason === 'clean-exit' || cover.view !== view) return
      cover.view = undefined
      this.show(cover)
      cover.window.contentView.removeChildView(view)
      view.webContents.close()
    })
    cover.window.contentView.addChildView(view)
    cover.place()
    this.load(cover)
  }

  private load(cover: Cover): void {
    const contents = cover.view!.webContents
    // Shown also when the page does not load: the window has its ground.
    void contents
      .loadFile(join(__dirname, 'pages', 'start.html'))
      .catch(() => {})
      .then(() => {
        if (this.cover !== cover || cover.view?.webContents !== contents) return
        const first = !cover.shown
        this.show(cover)
        if (first || (cover.mode === 'failed' && cover.window.isFocused())) contents.focus()
      })
  }

  // Once: it may have been minimised since.
  private show(cover: Cover): void {
    if (cover.shown || cover.window.isDestroyed()) return
    cover.shown = true
    cover.window.show()
  }

  private async lift(cover: Cover): Promise<void> {
    cover.lifting = true
    if (cover.view) {
      const gone = new Promise<void>((resolve) => (cover.gone = resolve))
      cover.view.webContents.send('petalbook:start-leave')
      await Promise.race([gone, delay(fadeLimit, undefined, { ref: false })])
    }
    // It may have failed while it faded.
    if (this.cover !== cover || cover.mode !== 'starting') return
    this.drop()
    // Nothing lies behind the first page.
    cover.window.webContents.navigationHistory.clear()
  }
}
