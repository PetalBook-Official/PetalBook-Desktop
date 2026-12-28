// An engine that stopped with a page open, or could not be started again for
// it: a card in the middle of each window of this computer's pages, over the
// page, which stays as it is, with Restart, Copy Report and Quit. A page of the
// shell's own, with a preload and channel the web content cannot reach.
import { BrowserWindow, ipcMain } from 'electron'
import { Layer } from './layer.ts'
import type { Lang, Strings } from './strings.ts'
import { filledIn } from './windows.ts'

export type CrashMode = 'startFailed' | 'crashed'

// The light blur of the app's own dialogs. A view cannot blur what lies beneath
// it, so the page does it, for as long as it is covered.
const blur = `html::after {
  content: '';
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  pointer-events: none;
  backdrop-filter: blur(4px);
  animation: petalbook-blur 200ms ease-out;
}
@keyframes petalbook-blur {
  from {
    backdrop-filter: blur(0);
  }
}
@media (prefers-reduced-motion: reduce) {
  html::after {
    animation: none;
  }
}`

// Added over it while the card fades.
const unblurring = `@media (prefers-reduced-motion: no-preference) {
  html::after {
    animation: petalbook-unblur 150ms ease-out forwards;
  }
}
@keyframes petalbook-unblur {
  to {
    backdrop-filter: blur(0);
  }
}`

// How long until a card whose process died again is made anew.
const againAfter = 1_000

export interface CrashHost {
  lang: Lang
  strings: Strings
  // Those whose pages need the engine, without one that shows its start screen.
  windows(): BrowserWindow[]
  // What the window's title row takes at the top; 0 with the system's frame.
  stripHeight(window: BrowserWindow): number
  // A window is covered, or no longer.
  changed(): void
  restart(): void
  copyDiagnostics(): void
  quit(): void
}

interface Cover {
  window: BrowserWindow
  layer: Layer
  // It fades, and the page is as good as uncovered.
  leaving: boolean
  blur: Blur
  // Made in place of one whose own process died.
  remade: boolean
  closed(): void
}

interface Blur {
  // Lets the blur go over the time the card takes to fade.
  fade(): void
  // Takes it away.
  remove(): void
}

// Blurs the page, also one loaded meanwhile.
function blurred(contents: Electron.WebContents): Blur {
  const added: Promise<string | undefined>[] = []
  const insert = (css: string) => contents.insertCSS(css, { cssOrigin: 'user' }).catch(() => undefined)
  const add = () => void (added[0] = insert(blur))
  add()
  contents.on('dom-ready', add)
  return {
    fade() {
      if (contents.isDestroyed()) return
      // A page loaded from now on is not blurred anew.
      contents.off('dom-ready', add)
      added[1] = insert(unblurring)
    },
    remove() {
      if (contents.isDestroyed()) return
      contents.off('dom-ready', add)
      // The blur itself first: without the other it would be there in full.
      for (const one of added)
        void one.then(async (key) => {
          if (key && !contents.isDestroyed()) await contents.removeInsertedCSS(key).catch(() => {})
        })
    },
  }
}

export class CrashView {
  private mode: CrashMode = 'crashed'
  // Restart was asked for, and has not said how it went.
  private restarting = false
  // The engine is not back: every window of its pages is to have a card.
  private wanted = false
  private readonly all = new Set<Cover>()
  private readonly host: CrashHost

  constructor(host: CrashHost) {
    this.host = host
    ipcMain.handle('petalbook:crash', (event, action: unknown) => {
      const cover = [...this.all].find((c) => c.layer.contents === event.sender)
      if (!cover || event.senderFrame !== event.sender.mainFrame) return null
      const s = this.host.strings
      if (action === 'info')
        return {
          lang: this.host.lang === 'zh' ? 'zh-CN' : 'en',
          strip: this.host.stripHeight(cover.window),
          busy: this.restarting,
          title: this.mode === 'startFailed' ? s.errorTitle : s.crashTitle,
          body: s.crashBody,
          restart: s.restart,
          restarting: s.restarting,
          copy: s.copyReport,
          copied: s.copied,
          quit: s.quitButton,
        }
      if (action === 'restart') this.restart()
      else if (action === 'copy') this.host.copyDiagnostics()
      else if (action === 'quit') this.host.quit()
      else if (action === 'gone') cover.layer.left()
      return null
    })
  }

  // Covers every window that needs it, and tells the cards there are. Safe to
  // call again.
  show(mode: CrashMode = this.mode): void {
    this.mode = mode
    this.wanted = true
    this.restarting = false
    this.tell()
    for (const window of this.host.windows()) if (!this.of(window)) this.cover(window)
  }

  // Puts back the card a window has lost.
  mend(window: BrowserWindow): void {
    if (this.wanted && !window.isDestroyed() && !this.of(window) && this.host.windows().includes(window)) this.cover(window, true)
  }

  // The window's page lies under a card.
  covers(window: BrowserWindow): boolean {
    return this.of(window) !== undefined
  }

  // A view was added to the window: the card stays above it.
  raise(window: BrowserWindow): void {
    this.of(window)?.layer.raise()
  }

  // The engine is back: the cards fade.
  drop(): void {
    this.mode = 'crashed'
    this.wanted = false
    this.restarting = false
    for (const cover of this.all) {
      if (cover.leaving) continue
      cover.leaving = true
      cover.blur.fade()
      void cover.layer.leave().then(() => this.remove(cover))
    }
    this.host.changed()
  }

  // For the smoke test: covers the window and returns the label of Restart.
  async check(window: BrowserWindow): Promise<string> {
    const cover = this.cover(window)
    const label = await filledIn(cover.layer.contents, "document.getElementById('restart')?.textContent")
    this.remove(cover)
    return label
  }

  private restart(): void {
    if (this.restarting) return
    this.restarting = true
    this.tell()
    this.host.restart()
  }

  private of(window: BrowserWindow): Cover | undefined {
    return [...this.all].find((c) => c.window === window && !c.leaving)
  }

  private tell(): void {
    for (const cover of this.all) {
      if (cover.leaving) continue
      cover.layer.contents.send('petalbook:crash-changed')
      // The page beneath may have taken the keyboard as it loaded again.
      if (!this.restarting && cover.window.isFocused()) cover.layer.contents.focus()
    }
  }

  private cover(window: BrowserWindow, remade = false): Cover {
    // Loading would otherwise take the keyboard, and bring the window forward.
    const layer = new Layer(window, 'crash', { focusOnNavigation: false }, this.host.stripHeight(window) > 0, () => this.lost(cover))
    const cover: Cover = { window, layer, blur: blurred(window.webContents), leaving: false, remade, closed: () => this.remove(cover) }
    this.all.add(cover)
    this.host.changed()
    window.once('closed', cover.closed)
    void layer.load().then(() => {
      if (this.all.has(cover) && !cover.leaving && !window.isDestroyed() && window.isFocused()) layer.contents.focus()
    })
    return cover
  }

  // The card's own process died: it is made anew, after a pause when it has
  // happened before. The window is never left without one.
  private lost(cover: Cover): void {
    this.remove(cover)
    if (cover.leaving) return
    if (cover.remade) setTimeout(() => this.mend(cover.window), againAfter).unref()
    else this.cover(cover.window, true)
  }

  private remove(cover: Cover): void {
    if (!this.all.delete(cover)) return
    if (!cover.window.isDestroyed()) cover.window.off('closed', cover.closed)
    // Not when a new card has taken its place meanwhile.
    cover.layer.remove(!this.of(cover.window))
    cover.blur.remove()
  }
}
