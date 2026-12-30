// The start screen: a view of the shell's own over a window whose interface is
// not there yet. The page loads beneath it, and it goes when the page has drawn.
// When that cannot be, it says so in the same window, with Restart, Copy Report
// and Quit. Its preload and channel are out of the web content's reach.
import { BrowserWindow, ipcMain } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import { Layer } from './layer.ts'
import type { Lang, Strings } from './strings.ts'
import { filledIn } from './windows.ts'

export interface StartHost {
  lang: Lang
  strings: Strings
  // What the window's title row takes at the top; 0 with the system's frame.
  stripHeight(window: BrowserWindow): number
  // A window is covered, or no longer.
  changed(): void
  // Shows the window for the first time.
  reveal(window: BrowserWindow): void
  // Makes another window in the place of one that can load nothing any more.
  anew(window: BrowserWindow): BrowserWindow
  // No other window is open.
  alone(): boolean
  restart(): void
  copyDiagnostics(): void
  quit(): void
}

interface Cover {
  window: BrowserWindow
  // None once its own process has died.
  layer: Layer | undefined
  mode: 'starting' | 'failed'
  // Asked for with Restart: what says that it is starting is there at once.
  again: boolean
  shown: boolean
  // The page beneath is drawn, and the cover fades.
  lifting: boolean
  // The process of the page beneath died once while it was waited for.
  lost: boolean
  // Its view was made anew after one whose own process died.
  remade: boolean
  // The empty document the window holds meanwhile: one with none at all is never
  // ready for whoever attaches to it, as the app's tests do.
  blank: Promise<void>
  // Settles when the start under way is over for this window.
  ended: Promise<void>
  end(): void
}

// How long the page beneath may take to draw after it has loaded.
const drawLimit = 5_000
// How long one that waits for a server is waited for in full.
const wholeLimit = 1_000
const frameLimit = 100
// How long after a load that failed its process may still be told to have died.
const deathLimit = 1_000
// How long until a view whose process died again is made anew.
const againAfter = 1_000

// How long a page may take until the first of it is there, and at a second try.
const beginLimit = 10_000
const againLimit = 30_000

// The load has not begun. Its process may have died just before, and now and then nobody
// is told: Chromium goes on with that process, and the window loads nothing any more.
export class NotBegun extends Error {}

// Loads a page; one that itself went elsewhere meanwhile is no failure.
export async function loaded(window: BrowserWindow, url: string, limit = againLimit): Promise<void> {
  const contents = window.webContents
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_resolve, reject) => (timer = setTimeout(() => reject(new NotBegun('the page did not begin to load')), limit)))
  const begun = () => clearTimeout(timer)
  contents.once('did-navigate', begun)
  const load = window.loadURL(url).catch((error: unknown) => {
    // Another load took its place.
    if ((error as { code?: string }).code !== 'ERR_ABORTED') throw error
  })
  try {
    await Promise.race([load, late])
  } finally {
    begun()
    contents.off('did-navigate', begun)
  }
}

// Settles when the page has drawn its heading, or later what partly names: a page
// that waits for a server draws what it can until then. It is asked from here, as the
// timers of a page that nobody can see are slowed down, and such a page draws no
// frames, so the wait for two of them ends by itself.
export function drawn(window: BrowserWindow, partly?: string): Promise<unknown> {
  const contents = window.webContents
  const began = Date.now()
  const limit = began + drawLimit
  const look = async () => {
    const sign = partly && Date.now() - began >= wholeLimit ? `h1, ${partly}` : 'h1'
    if (!(await contents.executeJavaScript(`document.querySelector(${JSON.stringify(sign)}) !== null`))) return false
    const frames = contents.executeJavaScript(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))`)
    // A page in sight is waited for, however slow it is to paint.
    const seen = window.isVisible() && !window.isMinimized()
    await Promise.race([frames, delay(seen ? Math.max(frameLimit, limit - Date.now()) : frameLimit, undefined, { ref: false })])
    return true
  }
  // A page that cannot be asked has not drawn: its process may have died, which
  // is told a moment later.
  const wait = async () => {
    while (Date.now() < limit && !window.isDestroyed() && !(await look().catch(() => false))) await delay(30)
  }
  return Promise.race([wait(), delay(drawLimit, undefined, { ref: false })])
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
      if (!cover || event.sender !== cover.layer?.contents || event.senderFrame !== event.sender.mainFrame) return null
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
      else if (action === 'gone') cover.layer?.left()
      return null
    })
  }

  // Covers a window that is not shown yet, and shows it.
  open(window: BrowserWindow, mode: Cover['mode'] = 'starting'): void {
    this.drop()
    const blank = window.webContents.getURL() ? Promise.resolve() : window.loadURL('about:blank').catch(() => {})
    const cover: Cover = { window, layer: undefined, mode, again: false, shown: false, lifting: false, lost: false, remade: false, blank, ...ending() }
    this.cover = cover
    window.once('closed', () => {
      if (this.cover === cover) this.drop()
    })
    this.make(cover)
    this.host.changed()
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
  // loaded. address: asked again for a second try. partly: a selector of what will do
  // after a while (drawn() above).
  async enter(address: () => string | Promise<string>, partly?: string): Promise<void> {
    const cover = this.cover
    if (!cover) return
    const { window, ended, blank } = cover
    const load = async () => {
      try {
        // Only then: sent elsewhere while it still loads, the window's process
        // now and then crashes.
        await Promise.race([blank, delay(beginLimit, undefined, { ref: false })])
        await loaded(window, await address(), cover.lost ? againLimit : beginLimit)
        await drawn(window, partly)
        return true
      } catch (error) {
        // A process that dies fails its load first. Told of that, pageLost() ends this
        // one, and the page is loaded once more.
        if ((error as { code?: string }).code === 'ERR_FAILED') await delay(deathLimit)
        if (window.isDestroyed()) return false
        // As when it is told: once more, and then no further.
        if (error instanceof NotBegun && this.cover === cover && !cover.lost) return 'again'
        throw error
      }
    }
    // A window that closes, or an engine that stops, must not leave this waiting.
    const is = await Promise.race([load(), ended.then(() => false)])
    if (!is) return
    if (is === 'again') {
      this.open(this.host.anew(window))
      this.cover!.lost = true
      window.destroy()
      return this.enter(address, partly)
    }
    if (this.cover === cover && cover.mode === 'starting') await this.lift(cover)
  }

  // It cannot start: said in the same window.
  fail(): void {
    const cover = this.cover
    if (!cover || cover.mode === 'failed') return
    cover.mode = 'failed'
    cover.end()
    if (cover.layer) this.load(cover)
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
    const layer = cover.layer
    cover.layer = undefined
    this.show(cover)
    layer?.remove()
    this.host.changed()
  }

  // For the smoke test: shows the failure and returns the label of Restart.
  async check(window: BrowserWindow): Promise<string> {
    this.open(window, 'failed')
    const label = await filledIn(this.cover!.layer!.contents, "document.getElementById('restart')?.textContent")
    this.drop()
    return label
  }

  private retry(): void {
    const cover = this.cover
    if (!cover || cover.mode !== 'failed') return
    Object.assign(cover, ending(), { mode: 'starting', again: true, lifting: false, lost: false })
    this.load(cover)
    this.host.restart()
  }

  private make(cover: Cover): void {
    const layer: Layer = new Layer(cover.window, 'start', {}, this.host.stripHeight(cover.window) > 0, () => {
      if (cover.layer !== layer) return
      cover.layer = undefined
      this.show(cover)
      layer.remove()
      // When it cannot start, nothing else says so: the view is made anew,
      // after a pause when it has happened before.
      if (cover.mode !== 'failed') return
      if (cover.remade) setTimeout(() => this.mend(cover), againAfter).unref()
      else this.mend(cover)
    })
    cover.layer = layer
    this.load(cover)
  }

  private mend(cover: Cover): void {
    if (this.cover !== cover || cover.layer || cover.mode !== 'failed') return
    cover.remade = true
    this.make(cover)
  }

  private load(cover: Cover): void {
    const layer = cover.layer!
    // Shown also when the page does not load: the window has its ground.
    void layer.load().then(() => {
      if (this.cover !== cover || cover.layer !== layer) return
      const first = !cover.shown
      this.show(cover)
      if (first || (cover.mode === 'failed' && cover.window.isFocused())) layer.contents.focus()
    })
  }

  // Once: it may have been minimised since.
  private show(cover: Cover): void {
    if (cover.shown || cover.window.isDestroyed()) return
    cover.shown = true
    this.host.reveal(cover.window)
  }

  private async lift(cover: Cover): Promise<void> {
    cover.lifting = true
    const { ended } = cover
    await cover.layer?.leave()
    // It may have failed while it faded, and been started again.
    if (this.cover !== cover || cover.mode !== 'starting' || cover.ended !== ended) return
    this.drop()
    // Nothing lies behind the first page.
    cover.window.webContents.navigationHistory.clear()
  }
}
