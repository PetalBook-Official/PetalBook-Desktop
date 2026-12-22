// PetalBook for the desktop: one window on the person's local spaces, served
// by the engine as a child process (Core's docs/design/apps.md §6).
import { spawn } from 'node:child_process'
import { accessSync, constants, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'
import * as path from 'node:path'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, powerMonitor, session, shell } from 'electron'
import { bridgeVersion, channel } from '../shared/bridge.ts'
import { type BridgeHost, handleCall } from './bridge.ts'
import { CrashView } from './crashView.ts'
import { Supervisor, times } from './engine.ts'
import { engineArgs, engineEnv, enginePaths, type GitProgram, shippedGit, systemGit } from './engineEnv.ts'
import { enterUrl, originOf } from './enter.ts'
import { FindBars } from './find.ts'
import { menuTemplate } from './menu.ts'
import { buildReport } from './report.ts'
import { configureSession } from './session.ts'
import { choosePort, dataRoot, loadSettings, portFree, saveSettings, type Settings } from './settings.ts'
import { pickLanguage, strings } from './strings.ts'
import { Windows } from './windows.ts'

const projectPage = 'https://github.com/PetalBook-Official/PetalBook-Desktop'
const smokeTest = app.commandLine.hasSwitch('smoke-test')

const root = dataRoot({
  platform: process.platform,
  appData: app.getPath('appData'),
  home: app.getPath('home'),
  env: process.env,
  override: app.commandLine.getSwitchValue('data-root'),
})
// Chromium's profile is kept apart from the person's pages; it also holds the
// single-instance lock, so it is set before that is asked for.
mkdirSync(join(root, 'chromium'), { recursive: true, mode: 0o700 })
app.setPath('userData', join(root, 'chromium'))
if (process.platform === 'win32') app.setAppUserModelId('app.petalbook.desktop')

const lang = pickLanguage(app.getPreferredSystemLanguages())
const s = strings[lang]
app.commandLine.appendSwitch('lang', lang === 'zh' ? 'zh-CN' : 'en-US')
// Asked before enableSandbox(), which takes the switch off the command line
// without bringing back what Chromium already started without it.
const sandboxOff = app.commandLine.hasSwitch('no-sandbox') || Boolean(process.env['ELECTRON_DISABLE_SANDBOX'])
app.enableSandbox()

function refuseToStart(message: string): void {
  // Before the app is ready the box is only printed, on Linux.
  if (smokeTest) writeFileSync(join(root, 'smoke.json'), `${JSON.stringify({ ok: false, reason: message })}\n`)
  else dialog.showErrorBox(s.errorTitle, message)
  app.exit(1)
}

// An AppImage launcher adds --no-sandbox by itself where user namespaces are
// restricted; the app does not run that way.
if (app.isPackaged && sandboxOff) {
  refuseToStart(s.noSandbox)
} else if (!app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
  // Windows are closed and the app is ended by quit() alone.
  app.on('window-all-closed', () => {})
  app
    .whenReady()
    .then(run)
    .catch((error: unknown) => refuseToStart(error instanceof Error ? error.message : String(error)))
}

function findGit(packagedGit: string): GitProgram | null {
  if (process.platform === 'darwin' || process.platform === 'win32') return shippedGit(process.platform, process.arch, packagedGit, path)
  return systemGit(process.env, (program) => {
    try {
      accessSync(program, constants.X_OK)
      return statSync(program).isFile()
    } catch {
      return false
    }
  })
}

async function run(): Promise<void> {
  const paths = enginePaths({
    packaged: app.isPackaged,
    resources: process.resourcesPath,
    appRoot: app.getAppPath(),
    platform: process.platform,
    arch: process.arch,
    path,
  })
  const git = findGit(paths.git)
  if (!git) return refuseToStart(s.noGit)

  const settingsFile = join(root, 'app.json')
  const settings: Settings = loadSettings(settingsFile) ?? { v: 1, port: await choosePort() }
  const save = () => saveSettings(settingsFile, settings)
  save()

  const env = engineEnv(process.platform, process.env, lang, git)
  const engine = new Supervisor({
    spawn: (port) => spawn(paths.engine, engineArgs(root, port, git.program), { stdio: 'pipe', windowsHide: true, cwd: root, env }),
    ports: {
      current: () => settings.port,
      free: portFree,
      renew: async () => {
        // A new port is a new origin: keep the old one, to find what the page
        // stored under it.
        settings.previousPorts = [...(settings.previousPorts ?? []), settings.port].slice(-10)
        settings.port = await choosePort()
        save()
        return settings.port
      },
    },
    onCrash: (reason) => {
      lastReason = reason
      if (!quitting) crashView.show(false)
    },
  })

  let lastReason = ''
  let engineVersion = ''
  let quitting = false
  let finished = false
  const origin = () => (engine.ready ? originOf(engine.ready) : null)

  const ses = session.fromPartition('persist:local')
  const writes = configureSession(ses, origin, s)

  const windows = new Windows({
    session: ses,
    strings: s,
    // A link followed while the engine is down is still a link of this place,
    // not one for the system's browser.
    origin: () => (engine.address ? `http://${engine.address}` : null),
    savedPlace: () => settings.window,
    savePlace: (place) => {
      settings.window = place
      save()
    },
    quit: () => void quit({ ask: true }),
    ask: async (window) => {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        message: s.unsavedMessage,
        detail: s.unsavedDetail,
        buttons: [s.keepOpen, quitting ? s.quitAnyway : s.closeAnyway],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return response === 1 ? 'quit' : 'keep'
    },
    sessionEnding: () => {
      if (finished) return false
      void quit({ ask: false, deadline: 3_000, stopTimeout: 5_000 })
      return true
    },
  })

  // Quit without losing the last words (§6.3): close the windows while the
  // engine still runs, wait for what is being written, then stop it. When the
  // web knows the shell, app.quitting and app.readyToQuit go before this.
  async function quit(options: { ask: boolean; deadline?: number; stopTimeout?: number }): Promise<void> {
    if (quitting) return
    quitting = true
    const running = engine.state === 'ready'
    // With no engine nothing can be sent, so there is nothing to wait for.
    const deadline = running ? options.deadline : 100
    if (!(await windows.closeAll({ ask: options.ask, ...(deadline === undefined ? {} : { deadline }) }))) {
      quitting = false
      if (engine.state === 'crashed') crashView.show(false)
      return
    }
    if (running) await writes.idle(2_000)
    crashView.destroy()
    await engine.stop(options.stopTimeout ?? times.stop)
    ses.flushStorageData()
    finished = true
    app.quit()
  }

  app.on('before-quit', (event) => {
    if (finished) return
    event.preventDefault()
    void quit({ ask: true })
  })
  app.on('second-instance', () => windows.focus())
  powerMonitor.on('shutdown', (event?: Electron.Event) => {
    event?.preventDefault()
    void quit({ ask: false, deadline: 3_000, stopTimeout: 5_000 })
  })

  const copyDiagnostics = () =>
    clipboard.writeText(
      buildReport({
        app: app.getVersion(),
        engine: engineVersion,
        electron: process.versions.electron ?? '',
        system: `${process.platform} ${release()} ${process.arch}`,
        state: engine.state,
        reason: lastReason,
        lines: engine.tail(),
        places: { root, home: app.getPath('home') },
      }),
    )

  const crashView = new CrashView({
    lang,
    strings: s,
    parent: () => windows.current(),
    restart: () => start(),
    copyDiagnostics,
    quit: () => void quit({ ask: true }),
  })

  // Starts the engine and shows the place; a failure shows the crash view.
  async function start(): Promise<void> {
    try {
      const ready = await engine.start()
      engineVersion = ready.version
      lastReason = ''
      crashView.destroy()
      await showPlace()
    } catch (error) {
      if (quitting) return
      lastReason = error instanceof Error ? error.message : String(error)
      if (smokeTest) return smokeFailed(lastReason)
      crashView.show(true)
    }
  }

  async function showPlace(): Promise<void> {
    const ready = engine.ready
    if (!ready) return
    const open = windows.list()
    if (open.length === 0) {
      await windows.show(await enterUrl(ready))
      return
    }
    // After a restart. A new cookie first; then each window loads its path
    // again. A page holding text the engine lacks refuses the reload, stays as
    // it is and sends the text.
    await ses.fetch(await enterUrl(ready))
    for (const window of open) {
      const url = new URL(window.webContents.getURL() || originOf(ready))
      if (url.origin === originOf(ready)) {
        // A refused reload means unsent text. The page saves again when it
        // hears that the network is back; nothing else makes it try.
        const contents = window.webContents
        const retry = () => void contents.executeJavaScript("window.dispatchEvent(new Event('online'))")
        contents.once('will-prevent-unload', retry)
        contents.once('did-navigate', () => contents.off('will-prevent-unload', retry))
        contents.reload()
      }
      // The port changed: the old origin is gone.
      else await windows.show(new URL(url.pathname + url.search + url.hash, originOf(ready)).href, window)
    }
  }

  const host: BridgeHost = {
    origin,
    info: () => ({
      app: app.getVersion(),
      engine: engineVersion,
      bridge: bridgeVersion,
      os: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
      channel: app.isPackaged ? 'stable' : 'dev',
    }),
    openExternal: (url) => shell.openExternal(url),
    openWindow: (url) => void windows.show(url),
    setTitle: () => {},
    setTheme: (mode) => (nativeTheme.themeSource = mode),
    placeName: () => s.thisComputer,
  }
  ipcMain.handle(channel, (event, name: unknown, payload: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return handleCall(
      { ...host, setTitle: (title) => window?.setTitle(title || 'PetalBook') },
      {
        ownWindow: windows.owns(event.sender),
        topFrame: event.senderFrame !== null && event.senderFrame === event.sender.mainFrame,
        origin: event.senderFrame?.origin,
      },
      name,
      payload,
    )
  })

  const finder = new FindBars(s)
  const history = () => windows.current()?.webContents.navigationHistory
  app.setAboutPanelOptions({ applicationName: 'PetalBook', applicationVersion: app.getVersion() })
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate(
        process.platform,
        s,
        {
          find: () => {
            const window = windows.current()
            if (window) finder.open(window)
          },
          back: () => history()?.goBack(),
          forward: () => history()?.goForward(),
          home: () => {
            const at = origin()
            const window = windows.current()
            if (at && window) void windows.show(`${at}/`, window)
          },
          showData: () => void shell.openPath(root),
          copyDiagnostics,
          projectPage: () => void shell.openExternal(projectPage),
        },
        !app.isPackaged,
      ),
    ),
  )

  // --smoke-test: load the app, say so in one line, quit.
  function smokeFailed(reason: string): void {
    report({ ok: false, reason })
    void engine.stop().then(() => app.exit(1))
  }
  function report(result: object): void {
    const line = `${JSON.stringify(result)}\n`
    writeFileSync(join(root, 'smoke.json'), line)
    process.stdout.write(line)
  }
  async function smoke(): Promise<void> {
    const window = windows.current()
    if (!window) return
    const page = (await window.webContents.executeJavaScript(`new Promise((resolve) => {
      const look = async () => {
        if (!document.querySelector('h1')) return setTimeout(look, 50)
        resolve({ title: document.title, info: await window.petalbookShell.call('shell.info') })
      }
      look()
    })`)) as object
    const ms = Math.round(Date.now() - (process.getCreationTime() ?? Date.now()))
    const views = { crash: await crashView.check(), find: await finder.check(window) }
    report({ ok: true, engine: engineVersion, ms, views, ...page })
    await quit({ ask: false })
  }

  if (smokeTest) setTimeout(() => smokeFailed('the app did not load in time'), 60_000).unref()
  await start()
  if (smokeTest && engine.ready) await smoke()
}
