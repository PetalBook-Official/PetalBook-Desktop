// The native view of a stopped engine: Restart, Copy report, Quit. A page of
// the shell's own, with a preload and channel the web content cannot reach.
import { BrowserWindow, ipcMain, nativeTheme } from 'electron'
import { join } from 'node:path'
import type { Lang, Strings } from './strings.ts'
import { webPreferences } from './windows.ts'

export interface CrashHost {
  lang: Lang
  strings: Strings
  parent(): BrowserWindow | undefined
  restart(): Promise<void>
  copyDiagnostics(): void
  quit(): void
}

export class CrashView {
  private window: BrowserWindow | undefined
  private startFailed = false
  private readonly host: CrashHost

  constructor(host: CrashHost) {
    this.host = host
    ipcMain.handle('petalbook:crash', async (event, action: unknown) => {
      if (event.sender !== this.window?.webContents || event.senderFrame !== event.sender.mainFrame) return null
      const s = this.host.strings
      if (action === 'info')
        return {
          lang: this.host.lang === 'zh' ? 'zh-CN' : 'en',
          title: this.startFailed ? s.startFailedTitle : s.crashTitle,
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
      return null
    })
  }

  show(startFailed: boolean): void {
    this.startFailed = startFailed
    if (this.window) {
      void this.window.webContents.reload()
      return
    }
    const parent = this.host.parent()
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
    window.once('ready-to-show', () => window.show())
    window.on('close', (event) => {
      event.preventDefault()
      this.host.quit()
    })
    void window.loadFile(join(__dirname, 'pages', 'crash.html'))
  }

  destroy(): void {
    this.window?.destroy()
    this.window = undefined
  }
}
