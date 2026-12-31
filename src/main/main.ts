// PetalBook for the desktop: windows on the person's local spaces, served
// by the engine as a child process (Core's docs/design/apps.md §6).
// First, before anything of a new version can fail.
import { goingBack } from './updates/atStart.ts'
import { execFile, spawn } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'
import * as path from 'node:path'
import { performance } from 'node:perf_hooks'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, Notification, powerMonitor, session, ShareMenu, shell } from 'electron'
import core from '../../core.json'
import { type Account, accountPlace } from './account.ts'
import { Refusal } from './accountEngine.ts'
import { isApi } from './carrierRules.ts'
import { bridgeVersion, callsOf, channel, commandsChannel, eventChannel, noticesStateEvent, unsentChannel } from '../shared/bridge.ts'
import { type BridgeHost, handleCall } from './bridge.ts'
import { staysWithoutWindow } from './closing.ts'
import { type CrashMode, CrashView } from './crashView.ts'
import { Downloads } from './downloads.ts'
import { Supervisor, times, TooLate } from './engine.ts'
import { accountArgs, engineArgs, engineEnv, enginePaths, type GitProgram, shippedGit, systemGit } from './engineEnv.ts'
import { exportFolder } from './exportFolder.ts'
import { enterUrl, originOf } from './enter.ts'
import { FindBars } from './find.ts'
import { jumpTasks, menuTemplate, newWindowSwitch, settingsWork, updateItems } from './menu.ts'
import { enginePath, isDocument } from './navigation.ts'
import { Notices, systemShow } from './notices.ts'
import { NoticeState } from './noticeState.ts'
import { buildReport } from './report.ts'
import { root, rootProblem, smokeSeconds, smokeTest } from './root.ts'
import { ofServer } from './ofServer.ts'
import { Printing } from './printing.ts'
import { pageIn } from './providerSignIn.ts'
import { type Asker, fileOf, maySend, Sending } from './sending.ts'
import { configureSession, noDictionaryDownloads } from './session.ts'
import { choosePort, loadSettings, portFree, saveSettings, type Settings } from './settings.ts'
import { drawn, loaded, StartView } from './startView.ts'
import { moveStorage } from './storage.ts'
import { pickLanguage, strings } from './strings.ts'
import { integrated } from './titleBar.ts'
import { Typing } from './typing.ts'
import type { UpdateState } from '../shared/updates.ts'
import { relaunch } from './updates/here.ts'
import { prove } from './updates/proof.ts'
import { makeUpdates } from './updates/service.ts'
import type { Updates } from './updates/updates.ts'
import { type Place, Windows } from './windows.ts'

// Node makes the global one when it is first read. A client of the debugger that
// reads it while Node loads it, as Playwright does, leaves it undefined for good,
// and then fetch, Response and Headers do not load.
Object.assign(globalThis, { performance })

const projectPage = 'https://github.com/PetalBook-Official/PetalBook-Desktop'
// How long after the end of the session was told the app is gone, whatever it waits for.
const hurryLimit = 10_000
// The server's pages have the interface beside the app, this computer's the one in the engine.
const ownInterface = { account: __OWN_WEB__, local: __OWN_ENGINE__ }
const noFrame = (place: Place['id']): boolean =>
  integrated(core, {
    packaged: app.isPackaged,
    own: ownInterface[place],
    on: app.commandLine.hasSwitch('integrated-title-bar'),
    off: app.commandLine.hasSwitch('system-title-bar'),
  })

if (process.platform === 'win32') app.setAppUserModelId(__BUILD__ === 'development' ? 'app.petalbook.desktop.dev' : 'app.petalbook.desktop')
// Where the server is, and whether it is the one, is not for whoever starts the app to say.
if (__BUILD__ !== 'development') for (const name of ['host-resolver-rules', 'host-rules', 'ignore-certificate-errors', 'ignore-certificate-errors-spki-list', 'allow-insecure-localhost']) app.commandLine.removeSwitch(name)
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
if (goingBack) {
  // The version before is being brought back, or an installer is still at work, and
  // this one ends.
} else if (app.isPackaged && sandboxOff) {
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
  // Asks the system how the app was installed, while the rest gets ready.
  const updating = smokeTest ? Promise.resolve(null) : makeUpdates(root, (state) => tellUpdate(state))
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
  if (__SERVER__) {
    // Pages of another server are not opened on this one.
    const { id } = ofServer(root, __SERVER__)
    if (settings.server !== id) for (const saved of settings.windows ?? []) if (saved.account) delete saved.path
    settings.server = id
  }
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
      // A new version whose engine does not stay has not started.
      const back = !quitting && updates?.failed()
      void typing.paused().then(() => {
        if (quitting || engine.state !== 'crashed') return
        if (back) void giveWay('crashed')
        else if (localShown()) showStopped('crashed')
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
  let finished = false
  // The end of the session was held up for unsent text.
  let held = false
  // The app is to start again when it has ended.
  let restarting = false
  // The app was started once more while this one was already on its way out.
  let again = false
  // The system is ending the session: nobody is asked, and the waits are short.
  const hurry = new AbortController()
  // The page keeps a copy of its unsent text when it is asked to close, which
  // Chromium writes to disk only later; the system may not wait for that.
  hurry.signal.addEventListener('abort', () => setInterval(flushPages, 100).unref())
  // Each wait on the way out has its own limit but for what only the system can end: a
  // file on a disk that is gone, a process that waits for one, the cookies' last write.
  hurry.signal.addEventListener('abort', () => setTimeout(() => app.exit(0), hurryLimit).unref())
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
    openerOf: (window) => windows.openerOf(window),
    added: (window) => crashView.raise(window),
  })
  await downloads.prepare()

  const sending = new Sending({
    folder: join(root, 'sending'),
    menu: (item) => new ShareMenu(item),
    // As the system's print picks it: Letter where that is the paper, else A4.
    paper: () => (['US', 'CA', 'MX', 'CL', 'CO', 'VE', 'CR', 'GT', 'NI', 'PA', 'PH', 'PR', 'SV', 'BZ'].includes(app.getLocaleCountryCode()) ? 'Letter' : 'A4'),
  })
  await sending.prepare()
  // It may hold what is of the account, which is all on the server.
  if (process.platform === 'darwin') {
    try {
      mkdirSync(join(root, 'sending'), { recursive: true, mode: 0o700 })
      execFile('/usr/bin/tmutil', ['addexclusion', join(root, 'sending')], (error) => void (error && console.error('could not leave what is being sent out of the backup')))
    } catch {
      // Nothing is sent through what is there instead.
    }
  }

  const updates = await updating
  const noUpdates: UpdateState = { mode: 'off', step: 'none', version: app.getVersion(), next: null, progress: null, checkedAt: null, problem: null, metered: false, returnedFrom: null }
  const updateState = () => updates?.state() ?? noUpdates
  function tellUpdate(state: UpdateState): void {
    for (const [id, visible] of Object.entries(updateItems(state))) {
      const item = Menu.getApplicationMenu()?.getMenuItemById(id)
      if (item) item.visible = visible
    }
    for (const { webContents } of windows.list()) if (!webContents.isDestroyed()) webContents.send(eventChannel, 'update.changed', state)
  }
  // Asked for in the menu, where nothing else answers.
  async function checkFromMenu(): Promise<void> {
    if (!updates) return
    await updates.check()
    const { mode, step, next, version, problem } = updates.state()
    const later = updates.later()
    const text =
      step === 'ready' ? s.updateReady : step === 'downloading' || later ? s.updateComing : step === 'available' ? (mode === 'tell' ? s.updateTell : s.updateMetered) : problem ? s.updateFailed : s.updateNone
    if (!quitting && windows.list().length === 0) showLast()
    const window = windows.current()
    if (window && !quitting) await dialog.showMessageBox(window, { type: 'info', message: text.replace('{version}', next ?? later ?? version), noLink: true })
  }

  const ses = session.fromPartition('persist:local')
  // A link followed, or text sent, while the engine is down still belongs to
  // this place.
  const lastOrigin = () => (engine.address ? `http://${engine.address}` : null)
  const writes = configureSession(ses, () => ({ origin: lastOrigin(), running: engine.ready !== undefined }), downloads)
  const local: Place = { id: 'local', session: ses, origin: lastOrigin }
  // The spaces of the server that are kept here. A copy of them in a backup could
  // bring back what somebody was signed out of; and it is all on the server.
  const accountFolder = join(root, 'account')
  if (__KEEPS_SPACES__) {
    // Without it the engine does not start, which is said where it is missed; the
    // rest of the app does.
    try {
      mkdirSync(accountFolder, { recursive: true, mode: 0o700 })
    } catch (error) {
      console.error('could not make the folder of the kept spaces:', error instanceof Error ? error.message : error)
    }
    if (process.platform === 'darwin') execFile('/usr/bin/tmutil', ['addexclusion', accountFolder], (error) => void (error && console.error('could not leave the kept spaces out of the backup')))
  }
  const account = __SERVER__
    ? accountPlace({
        server: __SERVER__,
        lang,
        webRoot: app.isPackaged ? join(process.resourcesPath, 'web') : join(app.getAppPath(), 'vendor-bin', 'web'),
        downloads,
        kept: ofServer(root, __SERVER__),
        spawn: __KEEPS_SPACES__ ? () => spawn(paths.engine, accountArgs(accountFolder), { stdio: 'pipe', windowsHide: true, cwd: root, env }) : null,
        version: app.getVersion(),
        copiesChanged: (news) => {
          for (const { webContents } of windows.list('account')) if (!webContents.isDestroyed()) webContents.send(eventChannel, 'copies.changed', news)
        },
        changed: (user) => {
          fitMenu()
          for (const { webContents } of windows.list('account')) if (!webContents.isDestroyed()) webContents.send(eventChannel, 'account.changed', { user })
          if (user === null) void sending.forget('account')
        },
        asks: () => {
          const window = windows.lastUsed('account')
          if (!window || quitting) return null
          const box = { type: 'info' as const, message: s.signInShut, detail: s.signInShutDetail, buttons: [s.signInAgain, s.notNow], defaultId: 1, cancelId: 1, noLink: true }
          return dialog.showMessageBox(window, box).then(({ response }) => response === 0)
        },
        forget: () => {
          notices.forget()
          downloads.forget('account')
          void sending.forget('account')
          windows.forgetPages('account')
        },
      })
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
    savedPlaces: () => settings.windows ?? [],
    savePlaces: (places, last) => {
      settings.windows = places
      // Somebody who is signed in, with a window of the account open, starts there.
      if (account) settings.lastPlace = last === 'local' && account.isKnown() && windows.list('account').length > 0 ? 'account' : last
      save()
    },
    staysOpen: staysWithoutWindow(process.platform, { packaged: app.isPackaged, told: app.commandLine.getSwitchValue('without-window') }),
    emptied: () => {
      // As at the end of the app: what the pages kept is on the disk.
      if (!quitting) flushPages()
    },
    quit: () => void quit({ ask: true }),
    closingOne: (window) => downloads.giveUp(window),
    ask: async (window, silent) => {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        message: silent ? s.silentMessage : s.unsavedMessage,
        detail: silent ? s.silentDetail : s.unsavedDetail,
        buttons: [s.keepOpen, quitting ? s.quitAnyway : s.closeAnyway],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      again = false
      return response === 1 ? 'quit' : 'keep'
    },
    pageGone: async (window) => {
      // Restart loads the page under a card again.
      if ((windows.placeOf(window.webContents)?.id === 'local' && startView.pageLost(window)) || crashView.covers(window)) return 'wait'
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
  // restart: the app starts again, with its pages where they were.
  async function quit(options: { ask: boolean; restart?: boolean }): Promise<void> {
    if (options.restart) restarting = true
    if (!options.ask) {
      hurry.abort()
      // Nobody is asked about downloads either, and their parts go at once.
      void downloads.cancelAll()
    }
    // Quit again while the question is open: it may be out of sight.
    if (asking && !hurry.signal.aborted && askedOn && !askedOn.isDestroyed()) windows.focus(askedOn)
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
        const window = open.length > 0 ? (current && able.includes(current) ? current : able[0]) : windows.openStart()
        if (window) {
          askedOn = window
          windows.focus(window)
          anyway = await downloads.askQuit(window, hurry.signal)
          askedOn = undefined
        } else {
          // With no window and no address, the engine's start brings one of the two.
          if (open.length === 0) void openLocal()
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
      asking = false
      if (anyway === false) return stays()
    }
    quitting = true
    const running = engine.state === 'ready'
    // With no engine and no server nothing can be sent, so there is nothing to
    // wait for.
    const sending = running || (account !== null && windows.list('account').length > 0)
    downloads.giveUp()
    if (!(await windows.closeAll({ hurry: hurry.signal, pages: restarting, ...(sending ? {} : { deadline: 100 }) }))) {
      quitting = false
      return stays()
    }
    // Only now: had a window stayed open, they would have gone on.
    await downloads.cancelAll()
    if (running) await writes.idle(2_000)
    await account?.idle(2_000)
    await account?.flush().catch(() => {})
    const wait = hurry.signal.aborted ? 5_000 : times.stop
    await Promise.all([engine.stop(wait), account?.stop(wait)])
    ses.flushStorageData()
    finished = true
    // The app may be started once more while the new version is still checked.
    const startAgain = () => again || restarting
    if (hurry.signal.aborted) updates?.leave()
    else if (!(await updates?.end(startAgain)) && startAgain()) relaunch()
    app.quit()
  }

  // The engine that is not there, said on the windows of its pages. One that
  // has no page yet says it on its start screen instead.
  function showStopped(mode?: CrashMode): void {
    if (!localShown()) return
    if (localStart()) return startView.fail()
    crashView.show(mode)
  }

  // The app is not quit after all. A window may have been opened for the
  // question, or the engine have stopped while it was asked.
  function stays(): void {
    restarting = false
    windows.stays()
    if (engine.state === 'crashed') showStopped()
  }

  app.on('browser-window-focus', (_event, window) => {
    if (windows.placeOf(window.webContents)?.id === 'account') account?.copies?.inFront()
  })
  app.on('before-quit', (event) => {
    if (finished) return
    event.preventDefault()
    void quit({ ask: true })
  })
  // The jump list and the launcher's action start the app once more with a
  // switch.
  app.on('second-instance', (_event, argv: string[] = []) => {
    if (quitting) again = true
    else if (argv.includes(newWindowSwitch)) return newWindow()
    if (!quitting && windows.list().length === 0) return showLast()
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
        account: account?.copies ? { state: account.copies.state, lines: account.copies.tail() } : undefined,
        places: { root, home: app.getPath('home') },
      }),
    )

  // After a start still on its way out, which would be taken for this one.
  const restart = () =>
    void Promise.resolve(opening).then(() => {
      updates?.startedOver()
      return openLocal()
    })

  const crashView = new CrashView({
    lang,
    strings: s,
    // Never the server's window: it works without the engine.
    windows: () => windows.list('local').filter((w) => w !== startView.current()),
    stripHeight: (window) => windows.stripHeight(window),
    changed: () => fitMenu(),
    restart,
    copyDiagnostics,
    quit: () => void quit({ ask: true }),
  })

  const startView = new StartView({
    lang,
    strings: s,
    stripHeight: (window) => windows.stripHeight(window),
    changed: () => fitMenu(),
    reveal: (window) => windows.reveal(window),
    anew: (window) => windows.anew(window),
    alone: () => windows.list().length <= 1,
    restart,
    copyDiagnostics,
    quit: () => void quit({ ask: true }),
  })

  // The window of this computer's pages under the start screen. The server's
  // needs no engine, and nothing of a start is said on it.
  const localStart = () => {
    const window = startView.current()
    return window && windows.placeOf(window.webContents)?.id === 'local' ? window : undefined
  }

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
      await showPlace()
      // Not of an engine that stopped again meanwhile.
      if (!engine.ready) return
      usedLocal()
      crashView.drop()
      if (quitting) return
      if (!smokeTest && localShown()) windows.restore(local)
      if (accountCame) updates?.started()
    } catch (error) {
      if (quitting) return
      lastReason = error instanceof Error ? error.message : String(error)
      if (smokeTest) return smokeFailed(lastReason, error instanceof TooLate)
      // A new version that fails for the second time gives way to the one before.
      if (updates?.failed()) return giveWay('startFailed')
      showStopped('startFailed')
    }
  }

  async function giveWay(mode: CrashMode): Promise<void> {
    if (quitting) return
    quitting = true
    // The account's pages have a server to send to; this computer's have none now.
    const sending = account !== null && windows.list('account').length > 0
    if (!(await windows.closeAll({ hurry: hurry.signal, pages: true, ...(sending ? {} : { deadline: 100 }) }))) {
      // The window that was kept says it, with Restart: another failure asks again.
      quitting = false
      windows.stays()
      return showStopped(mode)
    }
    await account?.idle(2_000)
    await account?.flush().catch(() => {})
    await Promise.all([engine.stop(), account?.stop()])
    flushPages()
    finished = true
    // Not brought back: the next start decides again.
    if (!(await updates?.back())) relaunch()
    app.quit()
  }

  // An engine that only proved a new version leaves its database, too.
  const wasUsed = () => settings.local ?? existsSync(join(root, 'local.db'))
  function usedLocal(): void {
    if (settings.local) return
    settings.local = true
    save()
  }

  // What the pages stored under ports given up.
  async function moveStored(here: string): Promise<void> {
    if (!settings.previousPorts?.length) return
    try {
      await moveStorage(ses, settings.previousPorts.toReversed().map((port) => `http://127.0.0.1:${port}`), here)
      delete settings.previousPorts
      save()
    } catch (error) {
      // Tried again at the next start.
      console.error('could not move the page storage:', error instanceof Error ? error.message : error)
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
    await moveStored(here)
    // Again for a window closed and asked for anew meanwhile. A window that was
    // closed is not made again unasked. An engine that was started since shows
    // the place itself.
    const address = async () => {
      const window = localStart()
      const page = window ? windows.pageOf(window) : null
      // The cookie first, then the page it had before an update.
      if (page) await ses.fetch(await enterUrl(ready))
      return page ?? (await enterUrl(ready))
    }
    while (engine.ready === ready && startView.waiting() && localStart()) await startView.enter(address)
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
    if (moving) return windows.focus(moving)
    const window = windows.lastUsed('account')
    if (window) return windows.focus(window)
    // A start of this computer's pages may be under way, or have failed: its
    // screen stays where it is.
    const covered = startView.current() === undefined
    const opened = windows.open(`${server.origin()}/`, server, covered)
    const url = windows.pageOf(opened) ?? `${server.origin()}/`
    if (covered) {
      startView.open(opened)
      // With a slow server, what the web shows meanwhile will do. A page that
      // cannot be loaded is shown as it is.
      void startView.enter(() => url, '#root > *').catch(() => startView.drop())
    } else void windows.show(url, opened)
    if (!smokeTest) windows.restore(server)
  }

  // A version on trial that starts with the account in front: its page needs no engine, and
  // nobody may ask for this computer's pages in this run. So the engine is started for the
  // trial alone, and stays until the app ends: stopping it could meet somebody who opens
  // these pages just then.
  let accountCame = true
  function proveVersion(updates: Updates, account: Account): void {
    accountCame = false
    // Not the page the browser shows for one that could not be loaded, nor the bars the web
    // draws while it waits for its first answer, which are without a word.
    const look = `location.origin === ${JSON.stringify(account.place.origin())} && Boolean(document.getElementById('root')?.innerText.trim())`
    const open = () => windows.list('account').filter((w) => !w.isDestroyed())
    void prove({
      drawn: async () => (await Promise.all(open().map(({ webContents }) => (webContents.isCrashed() ? false : webContents.executeJavaScript(look).catch(() => false))))).includes(true),
      excused: () => open().length === 0 || account.isAwaited(),
      engine: async () => {
        if (settings.local === undefined && !wasUsed()) {
          settings.local = false
          save()
        }
        const ready = await engine.start()
        engineVersion = ready.version
        await enterUrl(ready)
      },
      leaving: () => quitting,
      over: () => finished,
      came: () => (accountCame = true),
      started: () => updates.started(),
      failed: (reason) => {
        lastReason = reason
        // As when the engine stops: not in the middle of a word.
        if (updates.failed()) void typing.paused().then(() => giveWay('startFailed'))
      },
    })
  }

  // Another window on the place of the one in use.
  function newWindow(): void {
    if (!quitting && windows.list().length === 0) return showLast()
    const from = windows.current()
    const place = from && windows.placeOf(from.webContents)
    if (quitting || !from || !place) return
    // With no page to show yet, or none while the engine is stopped, the one
    // window that says so comes forward.
    if (from === startView.current() || (place.id === 'local' && (!engine.ready || crashView.covers(from)))) return windows.focus(from)
    windows.openFrom(`${place.origin()}/`, place, from)
  }
  // With every window closed: one of the place used last, where it was.
  function showLast(): void {
    if (account && windows.placeUsedLast() === 'account') showAccount(account.place)
    else showLocalPages()
  }
  // The engine starts when this computer's pages are first asked for.
  function showLocalPages(): void {
    if (moving) return windows.focus(moving)
    const window = windows.lastUsed('local')
    if (window) return windows.focus(window)
    void openLocal()
  }

  // The window whose place on the screen another one is about to take.
  let moving: BrowserWindow | undefined

  // The other place, as a page asks for it (apps.md §7.2, "Places"). It takes the window
  // it is asked from: the page has saved what it holds before it asks, and one that still
  // holds text stays. So does everything when the place cannot be shown.
  async function openPlace(from: BrowserWindow, id: Place['id'], path?: string): Promise<void> {
    const place = id === 'local' ? local : account?.place
    const here = windows.placeOf(from.webContents)
    if (!place || !here || quitting || moving) throw new Error('no other place can be opened now')
    if (here.id === id) return
    const isSignIn = () => windows.isAt(from, '/login')
    const askedAtSignIn = here.id === 'account' && isSignIn()
    // Somebody may have signed in on the sign-in page while the other place was on its way: then both stay.
    const canGo = () => here.id === 'local' || (!windows.isUnsent(from) && (!askedAtSignIn || isSignIn()))
    const givesWay = canGo()
    const there = path === undefined ? windows.lastUsed(id) : windows.list(id).find((w) => windows.isAt(w, path))
    if (there) {
      windows.focus(there)
      // Not for one that is still on its start screen, which may say that it failed.
      // Of the account's windows only the sign-in page goes for one that is open already.
      if (askedAtSignIn && givesWay && there !== startView.current() && engine.ready) windows.leave(from)
      return
    }
    if (!givesWay) {
      if (path === undefined) return showLocalPages()
      await openLocal()
      const url = engine.ready && enginePath(path, originOf(engine.ready))
      const opened = windows.lastUsed('local')
      if (!url || !opened) throw new Error('the place did not open')
      return windows.show(url, opened)
    }
    moving = from
    // Whoever goes on without an account waits for no browser. Now, as the other place
    // may take a while, and a sign-in that ends meanwhile would go with the window.
    account?.givesUpExternal(from)
    let window: BrowserWindow | undefined
    // Closed meanwhile, or the app is on its way out.
    const check = () => {
      if (quitting || from.isDestroyed() || window?.isDestroyed()) throw new Error('the window is gone')
    }
    try {
      let url: string | null
      if (id === 'local') {
        const ready = await engine.start()
        engineVersion = ready.version
        lastReason = ''
        await moveStored(originOf(ready))
        url = await enterUrl(ready)
        if (path !== undefined) {
          await ses.fetch(url)
          url = enginePath(path, originOf(ready))
        }
      } else url = enginePath(path ?? '/', `${place.origin()}`)
      check()
      if (url === null) throw new Error('no such address')
      window = windows.open(url, place, false, from, undefined, from)
      // It has painted, so that nothing empty is seen of it.
      const painted = new Promise<void>((resolve) => window!.once('ready-to-show', resolve))
      await loaded(window, url)
      await drawn(window, id === 'account' ? '#root > *' : undefined)
      await Promise.race([painted, new Promise((resolve) => setTimeout(resolve, 1_000))])
      check()
    } catch (error) {
      if (window && !window.isDestroyed()) window.destroy()
      if (id === 'local') lastReason = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      moving = undefined
    }
    windows.replace(from, window, canGo())
    if (id === 'local') usedLocal()
    windows.restore(place)
  }

  const host: BridgeHost = {
    origin,
    info: () => ({
      app: app.getVersion(),
      engine: engineVersion,
      bridge: bridgeVersion,
      os: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
      channel: app.isPackaged ? __BUILD__ : 'development',
    }),
    openExternal: (url) => shell.openExternal(url),
    openWindow: () => {},
    setTitle: () => {},
    setTheme: (mode) => {
      nativeTheme.themeSource = mode
      if (settings.theme === mode) return
      settings.theme = mode
      save()
    },
    places: async () => {
      const here = { id: 'local' as const, kind: 'local' as const, name: '', used: wasUsed() }
      return account ? [here, { id: 'account', kind: 'account', name: '', used: await account.isSignedIn() }] : [here]
    },
    openPlace: () => Promise.reject(new Error('no window')),
    noticeState: () => 'unknown',
    showNotice: () => {},
    setTitleBar: () => {},
    pageSize: () => ({ width: 0, height: 0 }),
    share: () => Promise.reject(new Error('no window')),
    mayPopupMenu: () => false,
    popupMenu: async () => {},
    downloadsState: () => downloads.icon(),
    mayShowDownloads: () => false,
    showDownloads: () => {},
    updateState,
    checkForUpdate: async () => updates?.check(),
    downloadUpdate: () => void updates?.download(),
    mayRestartToUpdate: () => false,
    restartToUpdate: () => void quit({ ask: true, restart: true }),
  }
  // From another program, which macOS leaves in front unless told otherwise.
  const comeBack = (window: BrowserWindow) => {
    if (process.platform === 'darwin') app.focus({ steal: true })
    windows.focus(window)
  }
  const noticeState = new NoticeState({
    file: join(root, 'notices.json'),
    platform: process.platform,
    supported: () => Notification.isSupported(),
    changed: (state) => {
      for (const { webContents } of windows.list()) if (!webContents.isDestroyed()) webContents.send(eventChannel, noticesStateEvent, { state })
    },
  })
  // Whether the app has not been in front since the last focus. Between two
  // windows of its own none has it for a moment.
  let away = true
  app.on('browser-window-blur', () => {
    setTimeout(() => {
      if (BrowserWindow.getFocusedWindow() === null) away = true
    }, 200).unref()
  })
  app.on('browser-window-focus', () => {
    if (away) noticeState.cameBack()
    away = false
  })
  const notices = new Notices({
    show(notice, on) {
      if (!Notification.isSupported()) return { close: () => {} }
      return systemShow(new Notification({ title: notice.title, body: notice.body }), on, (shown) => noticeState.took(shown))
    },
    inFront: (place) => {
      const window = BrowserWindow.getFocusedWindow()
      return window !== null && windows.placeOf(window.webContents)?.id === place
    },
    open(id, path) {
      if (quitting) return
      const place = id === 'local' ? local : account?.place
      const url = place && enginePath(path, `${place.origin()}`)
      if (!url) return
      const window = windows.lastUsed(id)
      if (!window) {
        const opened = windows.open(url, place)
        windows.showStart(opened, path)
        return comeBack(opened)
      }
      comeBack(window)
      // A file is a bare document, which hears nothing.
      if (windows.file(window)) return void windows.show(url, window)
      const { webContents } = window
      const lead = () => !webContents.isDestroyed() && webContents.send(eventChannel, 'nav.open', { path })
      if (webContents.isLoadingMainFrame()) webContents.once('did-finish-load', lead)
      else lead()
    },
    isOpen: () => windows.list('account').length > 0,
    ask: (path) => account?.read(path) ?? Promise.resolve(null),
    words: (count) => (count === 1 ? s.noticeOne : s.noticeMany.replace('{count}', String(count))),
  })
  const chooseFor = (window: BrowserWindow) => (isFull: boolean) => exportFolder(window, s, root, isFull)
  const ofPlace = (window: BrowserWindow, place = windows.placeOf(window.webContents)): Partial<BridgeHost> =>
    account && place?.id === 'account'
      ? {
          origin: () => place.origin(),
          signIn: (again) => account.signIn(again),
          finishSignIn: () => account.finishSignIn(),
          external: (way) => account.external(way, pageIn(window, () => comeBack(window))),
          renewSession: () => account.renewSession(),
          watchNotices: (on, unread) => notices.watch(on, unread),
          signOut: (keep, changes) => account.signOut(keep, changes, chooseFor(window)),
          ...(account.copies ? { copies: { ...account.copies, export: (space) => account.copies!.export(space, chooseFor(window)) } } : {}),
        }
      : {}
  // The windows whose menu is open.
  const menuOpen = new WeakSet<BrowserWindow>()
  // What a call can do to the window it came from.
  const ofWindow = (window: BrowserWindow): Partial<BridgeHost> => ({
    ...ofPlace(window),
    openPlace: (id, path) => openPlace(window, id, path),
    openWindow: (url) => {
      const place = windows.placeOf(window.webContents)
      if (place) windows.openFrom(url, place, window)
    },
    setTitle: (title) => window.setTitle(title || 'PetalBook'),
    noticeState: () => noticeState.state(),
    showNotice: (notice) => {
      const place = windows.placeOf(window.webContents)
      if (place) notices.show(place.id, notice)
    },
    setTitleBar: (bar) => windows.setTitleBar(window, bar),
    pageSize: () => {
      const zoom = window.webContents.getZoomFactor()
      const [width = 0, height = 0] = window.getContentSize()
      return { width: width / zoom, height: height / zoom }
    },
    mayPopupMenu: () => window.isFocused() && !menuOpen.has(window),
    share: async (what) => {
      const place = windows.placeOf(window.webContents)
      if (!place || menuOpen.has(window)) throw new Refusal('denied')
      const client = `desktop/${app.getVersion()} (os macos)`
      const asker: Asker = {
        place: place.id,
        window: window as unknown as Asker['window'],
        may: () => maySend(window, place, async () => (await account?.isSignedIn()) ?? false),
        fetch: (path, signal) => (place.id === 'account' && account ? account.file(path, signal) : fileOf(place.session, `${place.origin()}${path}`, client, signal)),
      }
      await sending.send(asker, what)
    },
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
    mayRestartToUpdate: () => window.isFocused() && updateState().step === 'ready',
  })
  const callsIn = (window: BrowserWindow | null) => {
    const place = window && windows.placeOf(window.webContents)
    return callsOf(process.platform, noFrame(place?.id ?? 'local'), place?.id !== 'account' ? 'local' : place.keepsSpaces ? 'copies' : 'account', account !== null)
  }
  ipcMain.handle(channel, (event, name: unknown, payload: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return handleCall(
      { ...host, ...(window ? ofWindow(window) : {}) },
      {
        ownWindow: windows.owns(event.sender),
        topFrame: event.senderFrame !== null && event.senderFrame === event.sender.mainFrame,
        origin: event.senderFrame?.origin,
        underApi: isApi(event.senderFrame?.url ?? ''),
        calls: callsIn(window),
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
  // The window whose page a menu command acts on: none while something covers it.
  const uncovered = () => {
    const window = windows.current()
    if (window) crashView.mend(window)
    return window && window !== startView.current() && !crashView.covers(window) ? window : undefined
  }
  const history = () => uncovered()?.webContents.navigationHistory
  const printing = new Printing((window) => void dialog.showMessageBox(window, { type: 'error', message: s.printFailed, noLink: true }))
  // Whether the window shows a document page, with nothing of the shell's over it.
  const printable = (window: BrowserWindow | undefined) => {
    if (!window || window.isDestroyed() || window === startView.current() || crashView.covers(window)) return false
    const contents = window.webContents as Electron.WebContents | null
    const place = contents && !contents.isDestroyed() ? windows.placeOf(contents) : undefined
    return Boolean(contents && place && isDocument(contents.getURL(), place.origin()))
  }
  app.setAboutPanelOptions({ applicationName: 'PetalBook', applicationVersion: app.getVersion() })
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate(
        process.platform,
        s,
        {
          newWindow,
          settings: () => {
            const window = uncovered()
            if (window) return window.webContents.send(eventChannel, 'menu.command', { id: 'preferences' })
            // The menu may be there without a window.
            if (!windows.current()) windows.openStart('/settings')
          },
          saveFile: () => {
            const window = uncovered()
            if (window) windows.saveFile(window)
          },
          // With the page's print styles, which keep off the paper what may not leave.
          print: () => {
            const window = uncovered()
            if (window && printable(window)) printing.print(window)
          },
          find: () => {
            const window = uncovered()
            if (window) finder.open(window)
          },
          reload: () => uncovered()?.webContents.reload(),
          downloads: () => {
            const window = uncovered()
            if (window) downloads.show(window)
          },
          zoom: (step) => {
            const window = uncovered()
            if (!window) return
            const contents = window.webContents
            contents.setZoomLevel(step ? contents.getZoomLevel() + step : 0)
            downloads.place(window)
          },
          back: () => history()?.goBack(),
          forward: () => history()?.goForward(),
          home: () => {
            const window = uncovered()
            const place = window && windows.placeOf(window.webContents)
            const at = place?.id === 'account' ? place.origin() : origin()
            if (at && window) void windows.show(`${at}/`, window)
          },
          showData: () => void shell.openPath(root),
          copyDiagnostics,
          projectPage: () => void shell.openExternal(projectPage),
          ...(updates
            ? {
                update: {
                  check: () => void checkFromMenu(),
                  restart: () => void quit({ ask: true, restart: true }),
                  download: () => void updates.download(),
                  get: () => void shell.openExternal(projectPage),
                },
              }
            : {}),
          ...(account ? { account: () => showAccount(account.place), localPages: showLocalPages } : {}),
        },
        !app.isPackaged,
      ),
    ),
  )

  // macOS: the icon in the Dock was clicked. It also says so as the app starts, and where a
  // window is only out of sight the system brings it back.
  let started = false
  app.on('activate', () => {
    if (started && !quitting && windows.list().length === 0) showLast()
  })

  app.dock?.setMenu(Menu.buildFromTemplate([{ label: s.newWindow, click: newWindow }]))
  // Run from the sources, the program is Electron's, which is told where the app is.
  if (process.platform === 'win32') app.setUserTasks(jumpTasks(process.execPath, app.isPackaged ? [] : [app.getAppPath()], s))

  const saveFile = Menu.getApplicationMenu()?.getMenuItemById('saveFile')
  const settingsItem = Menu.getApplicationMenu()?.getMenuItemById('settings')
  const printItem = Menu.getApplicationMenu()?.getMenuItemById('print')
  // The pages that take the menu's commands.
  const listening = new WeakSet<Electron.WebContents>()
  const fitMenu = () => {
    const window = windows.current()
    if (saveFile) saveFile.enabled = windows.file(window) !== null
    // (A window on its way out may have no contents any more.)
    const contents = window?.isDestroyed() ? null : (window?.webContents as Electron.WebContents | null | undefined)
    if (printItem) printItem.enabled = printable(window)
    const place = windows.startPlace()
    if (settingsItem)
      settingsItem.enabled = settingsWork({
        window: window !== undefined,
        covered: window !== undefined && (window === startView.current() || crashView.covers(window)),
        listens: Boolean(contents && listening.has(contents)),
        opens: place?.id === 'account' ? account !== null && account.isKnown() : engine.ready !== undefined,
      })
  }
  app.on('browser-window-created', (_event, window) => {
    window.on('focus', fitMenu)
    // Once it is no longer one of the app's.
    window.on('closed', () => setImmediate(fitMenu))
    window.webContents.on('did-navigate', fitMenu)
    // The page goes about without loading.
    window.webContents.on('did-navigate-in-page', fitMenu)
  })
  ipcMain.on(commandsChannel, (event, listens: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame || !windows.owns(event.sender)) return
    if (listens === true) listening.add(event.sender)
    else listening.delete(event.sender)
    fitMenu()
  })

  // --smoke-test: load the app, say so in one line, quit. late: only the time ran
  // out, which the version before does not hold against this one.
  function smokeFailed(reason: string, late: boolean): void {
    report({ ok: false, reason, late })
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
      crash: await crashView.check(window),
      find: await finder.check(window),
      downloads: await downloads.check(window),
    }
    report({ ok: true, engine: engineVersion, arch: process.arch, ms, views, ...page })
    await quit({ ask: false })
  }

  if (smokeTest) setTimeout(() => smokeFailed('the app did not load in time', true), smokeSeconds * 1_000).unref()
  updates?.start()
  // The server's window never waits for the engine.
  if (account && !smokeTest) {
    const inAccount = settings.lastPlace !== 'local'
    // Also with this computer's pages in front: a sign-out may have to be ended.
    await account.start()
    started = true
    if (inAccount) {
      showAccount(account.place)
      if (updates?.onTrial()) proveVersion(updates, account)
      return
    }
  }
  started = true
  await openLocal()
  if (smokeTest && engine.ready) await smoke()
}
