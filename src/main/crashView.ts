// The native view of an engine that is not there: slow to start, or stopped,
// with Restart, Copy report and Quit. A page of the shell's own, with a preload and channel the web content cannot reach.
import { BrowserWindow, ipcMain, nativeTheme } from 'electron'
import { join } from 'node:path'
import type { Lang, Strings } from './strings.ts'
import { filledIn, webPreferences } from './windows.ts'

export type CrashMode = 'starting' | 'startFailed' | 'crashed'

export interface CrashHost {
  lang: Lang
  strings: Strings
  // The window it belongs to, and which waits for it.
  parent(): BrowserWindow | undefined
  // The app has something else to show: the view is closed by itself, and
  // closing it does not quit.
  closable(): boolean
  restart(): Promise<void>
  copyDiagnostics(): void
  quit(): void
}

export class CrashView {
  private window: BrowserWindow | undefined
  private mode: CrashMode = 'crashed'
  private readonly host: CrashHost

  constructor(host: CrashHost) {
    this.host = host
    ipcMain.handle('petalbook:crash', async (event, action: unknown) => {
      if (event.sender !== this.window?.webContents || event.senderFrame !== event.sender.mainFrame) return null
      const s = this.host.strings
      if (action === 'info')
        return {
          lang: this.host.lang === 'zh' ? 'zh-CN' : 'en',
          title: this.mode === 'starting' ? s.startingTitle : this.mode === 'startFailed' ? s.startFailedTitle : s.crashTitle,
          body: this.mode === 'starting' ? s.startingBody : s.crashBody,
          // An empty label hides its button.
          restart: this.mode === 'starting' ? '' : s.restart,
          restarting: s.restarting,
          copy: this.mode === 'starting' ? '' : s.copyReport,
          copied: s.copied,
          quit: this.host.closable() ? s.findClose : s.quitButton,
        }
      if (action === 'restart') await this.host.restart()
      else if (action === 'copy') this.host.copyDiagnostics()
      else if (action === 'quit' && this.host.closable()) this.window?.close()
      else if (action === 'quit') this.host.quit()
      return null
    })
  }

  show(mode: CrashMode): void {
    void this.load(mode)
  }

  focus(): void {
    this.window?.show()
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
      width: 460,
      height: 280,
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
    window.once('ready-to-show', () => window.show())
    window.on('close', (event) => {
      if (this.host.closable()) return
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
