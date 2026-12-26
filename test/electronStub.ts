// Stands in for Electron, and for what of the shell needs a running app, so that
// the order of the calls of a view can be asked about. A test calls stubElectron
// before it loads the module under test.
import { registerHooks } from 'node:module'

export function stubElectron(electron: { ipcMain: unknown; WebContentsView: unknown; BrowserWindow?: unknown }): void {
  const stubs: Record<string, string> = {
    'stub:electron': 'export const { BrowserWindow, ipcMain, WebContentsView } = globalThis.electronStub',
    'stub:windows': "export const webPreferences = () => ({})\nexport const filledIn = async () => ''",
  }
  Object.assign(globalThis, { electronStub: electron, __dirname: '/stub' })
  registerHooks({
    resolve(specifier, context, next) {
      const stub = specifier === 'electron' ? 'stub:electron' : specifier === './windows.ts' ? 'stub:windows' : null
      return stub ? { url: stub, shortCircuit: true } : next(specifier, context)
    },
    load(url, context, next) {
      return url in stubs ? { format: 'module', source: stubs[url]!, shortCircuit: true } : next(url, context)
    },
  })
}

// A window and the views made for it; what is done to either is written down.
export function fakes() {
  const log: string[] = []
  const handlers = new Map<string, (event: unknown, ...given: unknown[]) => unknown>()
  const views: View[] = []
  class View {
    ground = ''
    radius = -1
    loaded!: () => void
    readonly webContents
    constructor() {
      const name = `view ${views.push(this)}`
      const mainFrame = {}
      this.webContents = {
        name,
        mainFrame,
        focus: () => log.push(`${name} focus`),
        send: (channel: string) => log.push(`${name} ${channel}`),
        close: () => log.push(`${name} closed`),
        loadFile: () => new Promise<void>((resolve) => (this.loaded = resolve)),
        isDestroyed: () => false,
        setZoomFactor: () => {},
        on: () => {},
        off: () => {},
        once: () => {},
      }
    }
    setBounds() {}
    setBorderRadius(radius: number) {
      this.radius = radius
    }
    setBackgroundColor(colour: string) {
      this.ground = colour
    }
    // What the page of this view says to the shell.
    say(channel: string, ...given: unknown[]) {
      return handlers.get(channel)!({ sender: this.webContents, senderFrame: this.webContents.mainFrame }, ...given)
    }
  }
  const children: View[] = []
  const window = {
    contentView: {
      addChildView: (view: View) => void (children.includes(view) || children.push(view)),
      removeChildView: (view: View) => {
        children.splice(children.indexOf(view), 1)
        log.push(`${view.webContents.name} removed`)
      },
    },
    webContents: {
      focus: () => log.push('page focus'),
      stopFindInPage: () => {},
      findInPage: () => {},
      insertCSS: async (css: string) => (log.push(css.includes('petalbook-unblur') ? 'page unblurring' : 'page blurred'), `key ${log.length}`),
      removeInsertedCSS: async () => void log.push('page blur removed'),
      isDestroyed: () => false,
      on: () => {},
      off: () => {},
    },
    getContentSize: () => [1200, 800],
    isDestroyed: () => false,
    isFocused: () => true,
    isMaximized: () => false,
    isFullScreen: () => false,
    on: () => {},
    off: () => {},
    once: () => {},
  }
  const ipcMain = { handle: (channel: string, handler: (event: unknown, ...given: unknown[]) => unknown) => void handlers.set(channel, handler) }
  return { log, views, children, window, electron: { ipcMain, WebContentsView: View } }
}

export const settled = () => new Promise((resolve) => setTimeout(resolve, 10))
