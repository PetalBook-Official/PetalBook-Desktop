// PetalBook for the desktop: one window on the person's local spaces, served
// by the engine as a child process (Core's docs/design/apps.md §6).
import { spawn } from 'node:child_process'
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as path from 'node:path'
import { performance } from 'node:perf_hooks'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, powerMonitor, session, shell } from 'electron'
import core from '../../core.json'
import { accountPlace } from './account.ts'
import { isApi } from './carrierRules.ts'
import { bridgeVersion, callsOf, channel, unsentChannel } from '../shared/bridge.ts'
import { type BridgeHost, handleCall } from './bridge.ts'
import { type CrashMode, CrashView } from './crashView.ts'
import { Downloads } from './downloads.ts'
import { Supervisor, times } from './engine.ts'
import { engineArgs, engineEnv, enginePaths, type GitProgram, shippedGit, systemGit } from './engineEnv.ts'
import { enterUrl, originOf } from './enter.ts'
import { FindBars } from './find.ts'
import { menuTemplate } from './menu.ts'
import { buildReport } from './report.ts'
import { configureSession, noDictionaryDownloads } from './session.ts'
import { choosePort, dataRoot, loadSettings, portFree, saveSettings, type Settings } from './settings.ts'
import { StartView } from './startView.ts'
import { moveStorage } from './storage.ts'
import { pickLanguage, strings } from './strings.ts'
import { integrated } from './titleBar.ts'
import { Typing } from './typing.ts'
import { type Place, Windows } from './windows.ts'

// Node makes the global one when it is first read. A client of the debugger that
// reads it while Node loads it, as Playwright does, leaves it undefined for good,
// and then fetch, Response and Headers do not load.
Object.assign(globalThis, { performance })

const projectPage = 'https://github.com/PetalBook-Official/PetalBook-Desktop'
const smokeTest = app.commandLine.hasSwitch('smoke-test')
const noFrame = integrated(core, { packaged: app.isPackaged, trial: app.commandLine.hasSwitch('integrated-title-bar') })

let root = ''
let rootProblem = ''
try {
  root = dataRoot({
    platform: process.platform,
    appData: app.getPath('appData'),
    home: app.getPath('home'),
    env: process.env,
    override: app.commandLine.getSwitchValue('data-root'),
    ...(__DEV_SERVER__ ? { names: { folder: 'PetalBook Dev', linux: 'petalbook-dev' } } : {}),
  })
  // Chromium's profile is kept apart from the person's pages; it also holds the
  // single-instance lock, so it is set before that is asked for.
  mkdirSync(join(root, 'chromium'), { recursive: true, mode: 0o700 })
  accessSync(join(root, 'chromium'), constants.W_OK)
  app.setPath('userData', join(root, 'chromium'))
} catch (error) {
  rootProblem = error instanceof Error ? error.message : String(error)
  // For the message alone; never another data folder of this account.
  const profile = mkdtempSync(join(tmpdir(), 'petalbook-'))
  app.setPath('userData', profile)
  app.on('quit', () => rmSync(profile, { recursive: true, force: true }))
}
if (process.platform === 'win32') app.setAppUserModelId(__DEV_SERVER__ ? 'app.petalbook.desktop.dev' : 'app.petalbook.desktop')
noDictionaryDownloads()

const lang = pickLanguage(app.getPreferredSystemLanguages())
const s = strings[lang]
app.commandLine.appendSwitch('lang', lang === 'zh' ? 'zh-CN' : 'en-US')
// Asked before enableSandbox(), which takes the switch off the command line
// without bringing back what Chromium already started without it.
const sandboxOff = app.commandLine.hasSwitch('no-sandbox') || Boolean(process.env['ELECTRON_DISABLE_SANDBOX'])
app.enableSandbox()

async function refuseToStart(message: string): Promise<void> {
  if (smokeTest) {
    if (!rootProblem) writeFileSync(join(root, 'smoke.json'), `${JSON.stringify({ ok: false, reason: message })}\n`)
  } else {
    // Before the app is ready the box is only printed, on Linux.
    process.stderr.write(`${message}\n`)
    await app.whenReady()
    dialog.showErrorBox(s.errorTitle, message)
  }
  app.exit(1)
}

// An AppImage launcher adds --no-sandbox by itself where user namespaces are
// restricted; the app does not run that way.
if (app.isPackaged && sandboxOff) {
  void refuseToStart(s.noSandbox)
} else if (rootProblem) {
  void refuseToStart(`${s.noData}\n\n${rootProblem}`)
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
  if (!git) return void refuseToStart(s.noGit)

  const settingsFile = join(root, 'app.json')
  const settings: Settings = loadSettings(settingsFile) ?? { v: 1, port: await choosePort() }
  // The port and the window's place. Not having them at the next start is a
  // nuisance; it must never keep a window from closing or the engine from
  // starting.
  const save = () => {
    try {
      saveSettings(settingsFile, settings)
    } catch (error) {
      console.error('could not save app.json:', error instanceof Error ? error.message : error)
    }
  }
  save()
  // Before anything is drawn.
  if (settings.theme) nativeTheme.themeSource = settings.theme

  const env = engineEnv(process.platform, process.env, lang, git)
  const engine = new Supervisor({
    spawn: (port) => spawn(paths.engine, engineArgs(root, port, git.program), { stdio: 'pipe', windowsHide: true, cwd: root, env }),
    ports: {
      current: () => settings.port,
      free: portFree,
      renew: async () => {
        // A new port is a new origin: the old one is kept until what the page
        // stored under it has been moved.
        settings.previousPorts = [...(settings.previousPorts ?? []), settings.port].slice(-10)
        settings.port = await choosePort()
        save()
        return settings.port
      },
    },
    onCrash: (reason) => {
      lastReason = reason
      void typing.paused().then(() => {
        if (!quitting && engine.state === 'crashed' && localShown()) showStopped('crashed')
      })
    },
  })
  const typing = new Typing()

  // What is said of the engine is said on a window of this computer's place.
  const localShown = () => windows.list('local').length > 0

  let lastReason = ''
  let engineVersion = ''
  let quitting = false
  // The question about unfinished downloads is open, and the window it is on.
  let asking = false
  let askedOn: BrowserWindow | undefined
  let askAgain = new AbortController()
  let finished = false
  // The end of the session was held up for unsent text.
  let held = false
  // The app was started once more while this one was already on its way out.
  let again = false
  // The system is ending the session: nobody is asked, and the waits are short.
  const hurry = new AbortController()
  // The page keeps a copy of its unsent text when it is asked to close, which
  // Chromium writes to disk only later; the system may not wait for that.
  hurry.signal.addEventListener('abort', () => setInterval(flushPages, 100).unref())
  const origin = () => (engine.ready ? originOf(engine.ready) : null)

  const downloads = new Downloads({
    folder: join(root, 'downloads'),
    lang,
    strings: s,
    windows: () => windows.list(),
    current: () => windows.current(),
    listTop: (window) => finder.bottom(window) ?? windows.stripHeight(window),
    leaving: (window) => quitting || (window !== undefined && (window.isDestroyed() || windows.isClosing(window))),
    showStart: (window) => windows.showStart(window),
  })
  await downloads.prepare()

  const ses = session.fromPartition('persist:local')
  // A link followed, or text sent, while the engine is down still belongs to
  // this place.
  const lastOrigin = () => (engine.address ? `http://${engine.address}` : null)
  const writes = configureSession(ses, () => ({ origin: lastOrigin(), running: engine.ready !== undefined }), downloads)
  const local: Place = { id: 'local', session: ses, origin: lastOrigin }
  // A development build alone has a server.
  const account = __DEV_SERVER__
    ? accountPlace(__DEV_SERVER__, app.isPackaged ? join(process.resourcesPath, 'web') : join(app.getAppPath(), 'vendor-bin', 'web'), downloads)
    : null
  // Every place keeps its pages' copies of unsent text in a session of its own.
  const flushPages = () => {
    for (const { session } of account ? [local, account.place] : [local]) session.flushStorageData()
  }

  const windows = new Windows({
    place: local,
    account: account?.place,
    strings: s,
    integrated: noFrame,
    titleBarMoved: (window) => {
      finder.place(window)
      downloads.place(window)
    },
    savedPlace: () => settings.window,
    savePlace: (place) => {
      settings.window = place
      save()
    },
    quit: () => void quit({ ask: true }),
    closingOne: (window) => downloads.giveUp(window),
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
      again = false
      return response === 1 ? 'quit' : 'keep'
    },
    pageGone: async (window) => {
      if (startView.pageLost(window)) return 'wait'
      startView.drop(window)
      const { response } = await dialog.showMessageBox(window, {
        type: 'error',
        message: s.pageGoneMessage,
        detail: s.pageGoneDetail,
        buttons: [s.reload, s.closeWindow],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return response === 1 ? 'close' : 'reload'
    },
    typed: () => typing.key(),
    // Windows lists an app that asks it to wait as one that holds up the
    // shutdown, so only text the engine does not have yet is a reason to.
    sessionEnding: () => {
      if (finished || !windows.hasUnsent()) return false
      void quit({ ask: false })
      return true
    },
    // Windows ends the app when this returns; after a forced shutdown, where it
    // does not wait for sessionEnding, that is at once. quit() has asked the
    // page to close, and with it to renew its copy of the text; the page and
    // the storage go on while this process stands still. Each window is told, and
    // the first time serves them all.
    sessionEnded: () => {
      const hold = !held && windows.hasUnsent()
      held ||= hold
      void quit({ ask: false })
      for (let i = 0; hold && i < 10; i++) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
        flushPages()
      }
    },
  })

  // Quit without losing the last words (§6.3): close the windows while the
  // engine still runs, wait for what is being written, then stop it. When the
  // web knows the shell, app.quitting and app.readyToQuit go before this.
  async function quit(options: { ask: boolean }): Promise<void> {
    if (!options.ask) {
      hurry.abort()
      // Nobody is asked about downloads either, and their parts go at once.
      void downloads.cancelAll()
    }
    // Quit again while the question is open: it may be out of sight.
    if (asking && !hurry.signal.aborted && askedOn && !askedOn.isDestroyed()) bringBack(askedOn)
    if (quitting || asking) return
    if (options.ask && !hurry.signal.aborted && downloads.unfinished() > 0) {
      asking = true
      // Again when the window went with the question.
      let anyway: boolean | null = null
      while (anyway === null) {
        // This may have been called from a window's 'closed'.
        await new Promise(setImmediate)
        if (hurry.signal.aborted || downloads.unfinished() === 0) break
        // Not on a window that is closing, whose box would go with it: wait
        // until one is kept or all are gone.
        const open = windows.list()
        const able = open.filter((w) => !windows.isBeingClosed(w))
        const current = windows.current()
        // Never a box without a window: on macOS it holds up the whole process.
        const view = crashView.current()
        let window = open.length > 0 ? (current && able.includes(current) ? current : able[0]) : (view ?? windows.openStart())
        // The stopped engine's view is a sheet on its window, which would hide
        // the box behind it. When the view goes, the question is asked again.
        if (window && view?.getParentWindow() === window) window = view
        if (window) {
          askedOn = window
          bringBack(window)
          askAgain = new AbortController()
          anyway = await downloads.askQuit(window, hurry.signal, askAgain.signal)
          askedOn = undefined
        } else {
          // With no window and no address, the engine's start brings one of the two.
          if (open.length === 0) void openLocal()
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
      asking = false
      if (anyway === false) return windows.stays()
    }
    quitting = true
    const running = engine.state === 'ready'
    // With no engine and no server nothing can be sent, so there is nothing to
    // wait for.
    const sending = running || (account !== null && windows.list('account').length > 0)
    downloads.giveUp()
    if (!(await windows.closeAll({ hurry: hurry.signal, ...(sending ? {} : { deadline: 100 }) }))) {
      quitting = false
      if (engine.state === 'crashed' && localShown()) crashView.show('crashed')
      return
    }
    // Only now: had a window stayed open, they would have gone on.
    await downloads.cancelAll()
    if (running) await writes.idle(2_000)
    await account?.idle(2_000)
    await account?.flush().catch(() => {})
    crashView.destroy()
    await engine.stop(hurry.signal.aborted ? 5_000 : times.stop)
    ses.flushStorageData()
    finished = true
    if (again && !hurry.signal.aborted) {
      // An AppImage runs from a mount that goes with this process.
      const appImage = process.env['APPIMAGE']
      app.relaunch(appImage ? { execPath: appImage } : {})
    }
    app.quit()
  }

  // The view of the engine that is not there. It would cover a question that is
  // open on its window: that one ends, and is asked again on the view.
  // A window that has no page yet says it on its start screen instead, where a
  // question is not hidden.
  function showStopped(mode: CrashMode): void {
    if (!localShown()) return
    if (startView.current()) return startView.fail()
    crashView.show(mode)
    if (askedOn && askedOn !== crashView.current()) askAgain.abort()
  }

  // Restores and shows a window, and first the one it is a sheet of.
  function bringBack(window: BrowserWindow): void {
    const under = window.getParentWindow()
    if (under) windows.focus(under)
    windows.focus(window)
  }

  app.on('before-quit', (event) => {
    if (finished) return
    event.preventDefault()
    void quit({ ask: true })
  })
  app.on('second-instance', () => {
    if (quitting) again = true
    windows.focus()
  })
  powerMonitor.on('shutdown', (event?: Electron.Event) => {
    if (finished) return
    event?.preventDefault()
    void quit({ ask: false })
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
    // Never the server's window: it works without the engine.
    parent: () => {
      const window = windows.current()
      const open = windows.list('local')
      return window && open.includes(window) ? window : open[0]
    },
    restart: openLocal,
    copyDiagnostics,
    quit: () => void quit({ ask: true }),
  })

  const startView = new StartView({
    lang,
    strings: s,
    stripHeight: (window) => windows.stripHeight(window),
    alone: () => windows.list().length <= 1,
    // After a start still on its way out, which would be taken for this one.
    restart: () => void Promise.resolve(opening).then(openLocal),
    copyDiagnostics,
    quit: () => void quit({ ask: true }),
  })

  // From the menu and from Restart: once at a time. Also with the engine running
  // already, as a later step may be what failed. The window comes first: one
  // closed and asked for again during a start must appear.
  let opening: Promise<void> | undefined
  function openLocal(): Promise<void> {
    if (!localShown()) startView.open(windows.open('', local, true))
    return (opening ??= start().finally(() => (opening = undefined)))
  }

  // Starts the engine and shows the place; a failure is told on the window.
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
      showStopped('startFailed')
    }
  }

  async function showPlace(): Promise<void> {
    const ready = engine.ready
    if (!ready) return
    // Those with a page; one still on its start screen gets its first below.
    const open = windows.list('local').filter((w) => w !== startView.current())
    const here = originOf(ready)
    // A page of the old port can reach no engine any more. What it holds is in
    // its storage, which it brings up to date as it goes, and moves along.
    const stranded = new Map<BrowserWindow, string>()
    for (const window of open) {
      const url = new URL(window.webContents.getURL() || here)
      if (url.origin === here) continue
      stranded.set(window, new URL(url.pathname + url.search + url.hash, here).href)
      const leave = (event: Electron.Event) => event.preventDefault()
      window.webContents.once('will-prevent-unload', leave)
      await windows.show('about:blank', window)
      window.webContents.off('will-prevent-unload', leave)
    }
    if (settings.previousPorts?.length) {
      try {
        await moveStorage(ses, settings.previousPorts.toReversed().map((port) => `http://127.0.0.1:${port}`), here)
        delete settings.previousPorts
        save()
      } catch (error) {
        // Tried again at the next start.
        console.error('could not move the page storage:', error instanceof Error ? error.message : error)
      }
    }
    // Again for a window closed and asked for anew meanwhile. A window that was
    // closed is not made again unasked.
    while (startView.waiting()) await startView.enter(await enterUrl(ready))
    if (open.length === 0) return
    // After a restart. A new cookie first; then each window loads its path
    // again. A page holding text the engine lacks refuses the reload, stays as
    // it is and sends the text.
    await ses.fetch(await enterUrl(ready))
    for (const window of open) {
      const moved = stranded.get(window)
      if (moved) await windows.show(moved, window)
      else {
        // A refused reload means unsent text. The page saves again when it
        // hears that the network is back; nothing else makes it try.
        const contents = window.webContents
        const retry = () => void contents.executeJavaScript("window.dispatchEvent(new Event('online'))")
        contents.once('will-prevent-unload', retry)
        contents.once('did-navigate', () => contents.off('will-prevent-unload', retry))
        contents.reload()
      }
    }
  }

  function showAccount(server: Place): void {
    const [window] = windows.list('account')
    if (window) windows.focus(window)
    else void windows.show(`${server.origin()}/`, windows.open(`${server.origin()}/`, server))
  }
  // The engine starts when this computer's pages are first asked for.
  function showLocalPages(): void {
    const [window] = windows.list('local')
    if (window) return windows.focus(window)
    void openLocal()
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
    setTheme: (mode) => {
      nativeTheme.themeSource = mode
      if (settings.theme === mode) return
      settings.theme = mode
      save()
    },
    placeName: () => s.thisComputer,
    setTitleBar: () => {},
    pageSize: () => ({ width: 0, height: 0 }),
    mayPopupMenu: () => false,
    popupMenu: async () => {},
    downloadsState: () => downloads.icon(),
    mayShowDownloads: () => false,
    showDownloads: () => {},
  }
  const ofPlace = (place: Place | undefined): Partial<BridgeHost> =>
    place?.id === 'account'
      ? {
          origin: () => place.origin(),
          placeKind: () => 'account',
          placeName: () => s.yourAccount,
          openWindow: (url) => void windows.show(url, windows.open(url, place)),
        }
      : {}
  // The windows whose menu is open.
  const menuOpen = new WeakSet<BrowserWindow>()
  // What a call can do to the window it came from.
  const ofWindow = (window: BrowserWindow): Partial<BridgeHost> => ({
    ...ofPlace(windows.placeOf(window.webContents)),
    setTitle: (title) => window.setTitle(title || 'PetalBook'),
    setTitleBar: (bar) => windows.setTitleBar(window, bar),
    pageSize: () => {
      const zoom = window.webContents.getZoomFactor()
      const [width = 0, height = 0] = window.getContentSize()
      return { width: width / zoom, height: height / zoom }
    },
    mayPopupMenu: () => window.isFocused() && !menuOpen.has(window),
    popupMenu: ({ x, y }) =>
      new Promise((resolve) => {
        const menu = Menu.getApplicationMenu()
        if (!menu) return resolve()
        const zoom = window.webContents.getZoomFactor()
        menuOpen.add(window)
        const callback = () => {
          menuOpen.delete(window)
          resolve()
        }
        menu.popup({ window, x: Math.round(x * zoom), y: Math.round(y * zoom), callback })
      }),
    downloadsState: () => downloads.draws(window.webContents),
    mayShowDownloads: () => window.isFocused(),
    showDownloads: (icon) => downloads.toggle(window, icon),
  })
  const calls = callsOf(process.platform, noFrame)
  ipcMain.handle(channel, (event, name: unknown, payload: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return handleCall(
      { ...host, ...(window ? ofWindow(window) : {}) },
      {
        ownWindow: windows.owns(event.sender),
        topFrame: event.senderFrame !== null && event.senderFrame === event.sender.mainFrame,
        origin: event.senderFrame?.origin,
        underApi: isApi(event.senderFrame?.url ?? ''),
        calls,
      },
      name,
      payload,
    )
  })

  ipcMain.on(unsentChannel, (event, unsent: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame) return
    windows.setUnsent(event.sender, unsent === true)
    // The page keeps a copy of unsent text, which Chromium may leave in memory
    // for a minute; Windows can end the app without a word before that.
    const { session: pages } = event.sender
    if (unsent === true) setTimeout(() => pages.flushStorageData(), 100)
  })

  const finder = new FindBars(s, (window) => windows.stripHeight(window), (window) => downloads.place(window))
  const history = () => windows.current()?.webContents.navigationHistory
  app.setAboutPanelOptions({ applicationName: 'PetalBook', applicationVersion: app.getVersion() })
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate(
        process.platform,
        s,
        {
          saveFile: () => windows.saveFile(),
          find: () => {
            const window = windows.current()
            if (window && window !== startView.current()) finder.open(window)
          },
          downloads: () => {
            const window = windows.current()
            if (window && window !== startView.current()) downloads.show(window)
          },
          zoom: (step) => {
            const window = windows.current()
            if (!window) return
            const contents = window.webContents
            contents.setZoomLevel(step ? contents.getZoomLevel() + step : 0)
            downloads.place(window)
          },
          back: () => history()?.goBack(),
          forward: () => history()?.goForward(),
          home: () => {
            const window = windows.current()
            if (window === startView.current()) return
            const place = window && windows.placeOf(window.webContents)
            const at = place?.id === 'account' ? place.origin() : origin()
            if (at && window) void windows.show(`${at}/`, window)
          },
          showData: () => void shell.openPath(root),
          copyDiagnostics,
          projectPage: () => void shell.openExternal(projectPage),
          ...(account ? { account: () => showAccount(account.place), localPages: showLocalPages } : {}),
        },
        !app.isPackaged,
      ),
    ),
  )

  const saveFile = Menu.getApplicationMenu()?.getMenuItemById('saveFile')
  const canSave = () => {
    if (saveFile) saveFile.enabled = windows.file(windows.current()) !== null
  }
  app.on('browser-window-created', (_event, window) => {
    window.on('focus', canSave)
    window.on('closed', canSave)
    window.webContents.on('did-navigate', canSave)
  })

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
    const views = {
      start: await startView.check(window),
      crash: await crashView.check(),
      find: await finder.check(window),
      downloads: await downloads.check(window),
    }
    report({ ok: true, engine: engineVersion, ms, views, ...page })
    await quit({ ask: false })
  }

  if (smokeTest) setTimeout(() => smokeFailed('the app did not load in time'), 60_000).unref()
  // The server's window never waits for the engine.
  if (account && !smokeTest) return showAccount(account.place)
  await openLocal()
  if (smokeTest && engine.ready) await smoke()
}
