// The native view of an engine that stopped with a page open, or could not be
// started again for it: a sheet or box over the page, which stays as it is, with
// Restart, Copy Report and Quit. A page of the shell's own, with a preload and
// channel the web content cannot reach.
import { BrowserWindow, ipcMain, nativeTheme } from 'electron'
import { join } from 'node:path'
import type { Lang, Strings } from './strings.ts'
import { filledIn, webPreferences } from './windows.ts'

export type CrashMode = 'startFailed' | 'crashed'

export interface CrashHost {
  lang: Lang
  strings: Strings
  // The window it belongs to, and which waits for it.
  parent(): BrowserWindow | undefined
  restart(): Promise<void>
  copyDiagnostics(): void
  quit(): void
}

// The height is the page's to say, within these.
const width = 460
const heights = { least: 100, most: 600 }

export class CrashView {
  private window: BrowserWindow | undefined
  private mode: CrashMode = 'crashed'
  private readonly host: CrashHost

  constructor(host: CrashHost) {
    this.host = host
    ipcMain.handle('petalbook:crash', async (event, action: unknown, value: unknown) => {
      if (event.sender !== this.window?.webContents || event.senderFrame !== event.sender.mainFrame) return null
      const s = this.host.strings
      if (action === 'info')
        return {
          lang: this.host.lang === 'zh' ? 'zh-CN' : 'en',
          title: this.mode === 'startFailed' ? s.errorTitle : s.crashTitle,
          body: s.crashBody,
          restart: s.restart,
          restarting: s.restarting,
          copy: s.copyReport,
          copied: s.copied,
          quit: s.quitButton,
        }
      if (action === 'restart') await this.host.restart()
      else if (action === 'copy') this.host.copyDiagnostics()
      else if (action === 'quit') this.host.quit()
      else if (action === 'height') this.fit(value)
      return null
    })
  }

  private fit(height: unknown): void {
    const window = this.window
    if (!window || typeof height !== 'number' || !(height >= heights.least && height <= heights.most)) return
    window.setContentSize(width, Math.ceil(height))
    if (!window.isVisible()) window.show()
  }

  show(mode: CrashMode): void {
    void this.load(mode)
  }

  // The view itself, for a question when the app has no other window.
  current(): BrowserWindow | undefined {
    return this.window
  }

  private load(mode: CrashMode): Promise<void> {
    this.mode = mode
    const parent = this.host.parent()
    if (this.window && !this.window.isDestroyed() && this.window.getParentWindow() === (parent ?? null)) {
      this.window.webContents.reload()
      // On macOS it is a sheet, which a try to close its parent takes away.
      this.window.show()
      return Promise.resolve()
    }
    this.destroy()
    const window = new BrowserWindow({
      width,
      height: 300,
      useContentSize: true,
      ...(parent ? { parent, modal: true } : {}),
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      autoHideMenuBar: true,
      show: false,
      title: 'PetalBook',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#171717' : '#ffffff',
      webPreferences: webPreferences('crash.cjs'),
    })
    this.window = window
    // Zoom is kept for all the shell's own files together.
    window.webContents.on('dom-ready', () => window.webContents.setZoomFactor(1))
    // Shown when the page has said how high it is; this is for one that never does.
    window.once('ready-to-show', () => setTimeout(() => !window.isDestroyed() && !window.isVisible() && window.show(), 1_000))
    window.on('close', (event) => {
      event.preventDefault()
      this.host.quit()
    })
    window.on('closed', () => {
      if (this.window === window) this.window = undefined
    })
    return window.loadFile(join(__dirname, 'pages', 'crash.html'))
  }

  // For the smoke test: shows the view and returns the label of Restart.
  async check(): Promise<string> {
    await this.load('crashed')
    const label = await filledIn(this.window!.webContents, "document.getElementById('restart')?.textContent")
    this.destroy()
    return label
  }

  destroy(): void {
    if (this.window && !this.window.isDestroyed()) this.window.destroy()
    this.window = undefined
  }
}
