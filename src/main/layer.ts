// A page of the shell's own that lies over all of a window: the start screen
// and the card of a stop. What is beneath stays as it is, and neither the mouse
// nor the keyboard reaches it.
import { type BrowserWindow, WebContentsView, type WebPreferences } from 'electron'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { cornerRadius } from './titleBar.ts'
import { webPreferences } from './windows.ts'

// How long its page has to fade.
const fadeLimit = 500
// What changes the window's size or its corners.
const reshaped = ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'] as const

export class Layer {
  readonly contents: Electron.WebContents
  private readonly view: WebContentsView
  private readonly window: BrowserWindow
  private readonly name: 'start' | 'crash'
  private readonly integrated: boolean
  private removed = false
  // The page has faded out.
  private faded?: () => void
  private readonly place = () => {
    const [width = 0, height = 0] = this.window.getContentSize()
    this.view.setBounds({ x: 0, y: 0, width, height })
    this.view.setBorderRadius(cornerRadius(process.platform, this.integrated, this.window.isMaximized() || this.window.isFullScreen()))
  }
  // Windows and Linux give the keyboard to the page beneath whenever the window
  // gets it; after that, it is handed back.
  private readonly focus = () => setImmediate(() => !this.removed && this.contents.focus())

  // integrated: the window has no frame. died: its own process has ended.
  constructor(window: BrowserWindow, name: 'start' | 'crash', prefs: WebPreferences, integrated: boolean, died: () => void) {
    this.window = window
    this.name = name
    this.integrated = integrated
    this.view = new WebContentsView({ webPreferences: { ...webPreferences(`${name}.cjs`), ...prefs } })
    this.contents = this.view.webContents
    // The page paints its own ground, and lets through what it does not.
    this.view.setBackgroundColor('#00000000')
    // Zoom is kept for all the shell's own files together.
    this.contents.on('dom-ready', () => this.contents.setZoomFactor(1))
    this.contents.on('render-process-gone', (_event, { reason }) => {
      if (reason !== 'clean-exit' && !this.removed) died()
    })
    this.raise()
    this.place()
    for (const event of reshaped) window.on(event as 'resize', this.place)
    window.on('focus', this.focus)
  }

  // Also when its page does not load: the caller goes on.
  load(): Promise<void> {
    return this.contents.loadFile(join(__dirname, 'pages', `${this.name}.html`)).catch(() => {})
  }

  // Above every other view of the window, also one that came later.
  raise(): void {
    if (!this.removed) this.window.contentView.addChildView(this.view)
  }

  // Asks its page to fade, and waits for it a while.
  async leave(): Promise<void> {
    const faded = new Promise<void>((resolve) => (this.faded = resolve))
    this.contents.send(`petalbook:${this.name}-leave`)
    await Promise.race([faded, delay(fadeLimit, undefined, { ref: false })])
  }

  // The page has said that it is gone.
  left(): void {
    this.faded?.()
  }

  // keyboard: give it to the page beneath, if the window has it.
  remove(keyboard = true): void {
    if (this.removed) return
    this.removed = true
    if (!this.window.isDestroyed()) {
      for (const event of reshaped) this.window.off(event as 'resize', this.place)
      this.window.off('focus', this.focus)
      this.window.contentView.removeChildView(this.view)
      if (keyboard && this.window.isFocused()) this.window.webContents.focus()
    }
    // A window that closes does not end a view's contents.
    this.contents.close()
  }
}
