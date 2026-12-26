// The downloads of the app, of every place, and the view of their list. A file
// is written into a folder of the app's own while its place is being chosen, and
// moved there when both are done.
import { app, BrowserWindow, dialog, ipcMain, type Rectangle, shell, type WebContents, WebContentsView } from 'electron'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { eventChannel } from '../shared/bridge.ts'
import { listChanged, listChannel, listClosing, type RowAction } from '../shared/downloads.ts'
import { agreedStamp, clean, markAgain, mayOpenFile, moveInto, quarantine, roomLeft, type Stamp, stagedPath, stampOf, unchanged } from './downloadFiles.ts'
import { cleanFileName } from './downloadName.ts'
import { type Entry, type Icon, iconOf, listOf, quitWords, Rate, rowOf, unfinished, wordsOf } from './downloadText.ts'
import type { Lang, Strings } from './strings.ts'
import { filledIn, type Place, webPreferences } from './windows.ts'

// Without a byte for this long, the row says that it waits for the network.
const patience = 30_000
// Moving is told only when it takes a while.
const slowMove = 300
// What the page and the icon are told between changes of state.
const between = 250
// The icon of the app shows only a download that takes a while, and is not drawn
// on often: on macOS each change waits for the system's icon service.
const barAfter = 1_000
const barEvery = 1_000
// The press of a finger is forgotten so long after it was put down or lifted,
// should the end of its gesture never be told.
const longestTouch = 5_000
// What a gesture ends with; the click on the icon comes with the first.
const gestureEnds: readonly string[] = ['gestureTap', 'gestureTapCancel', 'gestureLongTap', 'gestureTwoFingerTap', 'gestureScrollEnd', 'touchCancel']

// The list: a card, with room around it for its shadow.
const cardWidth = 360
const margin = 12
// Less above it: the list begins where the icon ends, and never covers it.
const above = 6

// Where the pages of a place come from.
export interface Source {
  place: Place['id']
  origin(): string | null
  running(): boolean
}

export interface DownloadsHost {
  // The app's own folder for files that are not whole yet.
  folder: string
  lang: Lang
  strings: Strings
  // The app's windows, and the one a menu command is meant for.
  windows(): BrowserWindow[]
  current(): BrowserWindow | undefined
  // What is taken at the top of a window's page, by its title row or find bar.
  listTop(window: BrowserWindow): number
  // The window is on its way out, or the app is.
  leaving(window: BrowserWindow | undefined): boolean
  // Makes a window that has nothing to show an ordinary one.
  showStart(window: BrowserWindow): void
  // The window a window was asked from, while it is there.
  openerOf(window: BrowserWindow): BrowserWindow | undefined
  // The list was added over the window.
  added(window: BrowserWindow): void
}

interface Download extends Entry {
  // Whose session it is of, wherever its address leads.
  place: Place['id']
  // While it can still be paused or cancelled.
  item: Electron.DownloadItem | null
  staged: string
  // Chosen, and what was there that the person agreed to replace.
  destination: string
  agreed: Stamp | null
  // The copy beside the chosen place, while it is on another disk.
  outside: string | null
  // The window that began it, or one that stands for it.
  window: BrowserWindow | undefined
  // The address's origin when it is the place's own.
  origin: string | null
  source: Source | null
  began: number
  whole: boolean
  rate: Rate
  lastByte: number
  most: number
  // Its version: the server's tag, and the time of its last change.
  etag: string
  modified: string
  // Its trouble has been shown once.
  told: boolean
  moving: AbortController | null
  file: string
  stamp: Stamp | null
}

interface ListView {
  window: BrowserWindow
  view: WebContentsView
  // The page's icon, when the page asked: from the right edge and the top of
  // the page to its right and bottom edges, in CSS px.
  anchor: { right: number; bottom: number } | null
  // What the page says it needs; 0 until then.
  height: number
  hadKeyboard: boolean
  closing: boolean
  place(): void
  dispose(): void
}

// When no box is on the window any more, or it is gone. Only macOS puts them on
// it, and there isEnabled() is false just then. Another that waits may follow
// the last at once, so after one it has to stay free for a moment.
async function uncovered(window: BrowserWindow, after: boolean): Promise<void> {
  if (process.platform !== 'darwin' || window.isDestroyed() || (!after && window.isEnabled())) return
  for (let free = 0; free < 3 && !window.isDestroyed(); ) {
    free = window.isEnabled() ? free + 1 : 0
    if (free < 3) await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

export class Downloads {
  private readonly host: DownloadsHost
  // Those with a place, the oldest first; and those whose place is being chosen.
  private readonly entries = new Map<string, Download>()
  private readonly pending = new Set<Download>()
  // The last save dialog of each window.
  private readonly turns = new Map<BrowserWindow | undefined, Promise<void>>()
  // The moves under way, also those of a row that is gone.
  private readonly moves = new Set<Promise<void>>()
  // Looks whether the question before quitting has answered itself.
  private allSaved: (() => void) | null = null
  // Takes that question back: what it asks about has gone.
  private outdated: (() => void) | null = null
  private usable = false
  private seen = false
  // The pages that draw the icon.
  private readonly drawing = new Set<WebContents>()
  private readonly watched = new WeakSet<WebContents>()
  private list: ListView | null = null
  // The presses of the mouse in the windows' pages. The list closes as its view
  // loses the keyboard, which a press on the page's icon does before the page
  // asks for the list: that press must not open it again. The loss and the word
  // of the press come together, either first.
  // By window.
  private readonly pressed = new WeakMap<BrowserWindow, Press>()
  private readonly heard = new WeakSet<BrowserWindow>()
  private lost: BrowserWindow | null = null
  // The last press, when it closed the list of its window.
  private dismissed: (Press & { window: BrowserWindow }) | null = null
  private ticking: NodeJS.Timeout | undefined
  private later: NodeJS.Timeout | undefined
  private flushed = 0
  private shape = ''
  private sentIcon = JSON.stringify(iconOf([], false))
  private sentList = ''
  private bar: { window: BrowserWindow; at: number } | null = null

  constructor(host: DownloadsHost) {
    this.host = host
    ipcMain.handle(listChannel, (event, ask: unknown, value: unknown) => {
      const list = this.list
      if (!list || event.sender !== list.view.webContents || event.senderFrame !== event.sender.mainFrame) return null
      return this.answer(list, ask, value)
    })
  }

  // At start: what an earlier run left is deleted.
  async prepare(): Promise<void> {
    this.usable = await clean(this.host.folder)
  }

  // Of a session's will-download; contents is null for a download the shell
  // itself asks for. Synchronous up to the dialog: the place to write to cannot
  // be said later.
  begin(item: Electron.DownloadItem, contents: WebContents | null, source: Source): void {
    const name = cleanFileName(item.getFilename())
    const opener = contents ? BrowserWindow.fromWebContents(contents) : BrowserWindow.getFocusedWindow()
    const blank = opener && contents?.getURL() === '' ? opener : null
    // Destroying it does not end a download.
    const drop = () => void setImmediate(() => blank && !blank.isDestroyed() && blank.destroy())
    // While the app quits nobody can choose a place, and a window that stayed
    // for that would keep the app running if the person keeps another.
    if (this.host.leaving(undefined)) {
      item.cancel()
      return drop()
    }
    let window = opener ?? undefined
    // A window opened only for the download has nothing to show. It goes when
    // another can have the dialog, and else stays as an ordinary one: destroyed
    // later, it could take the dialog's answer or the app with it.
    if (blank) {
      const able = (w: BrowserWindow) => w !== blank && !this.host.leaving(w) && w.webContents.getURL() !== ''
      const from = this.host.openerOf(blank)
      const other = from && able(from) ? from : this.host.windows().find(able)
      if (other) {
        window = other
        drop()
      } else if (!this.host.leaving(blank)) this.host.showStart(blank)
    }
    const url = URL.parse(item.getURL())
    const own = url !== null && url.origin === source.origin()
    const download: Download = {
      id: randomUUID(),
      name,
      state: 'running',
      received: 0,
      total: item.getTotalBytes(),
      speed: null,
      restarted: false,
      failure: null,
      openable: false,
      problem: null,
      place: source.place,
      item,
      staged: stagedPath(this.host.folder),
      destination: '',
      agreed: null,
      outside: null,
      window,
      origin: own ? url.origin : null,
      source: own ? source : null,
      began: Date.now(),
      whole: false,
      rate: new Rate(),
      lastByte: Date.now(),
      most: 0,
      etag: item.getETag(),
      modified: item.getLastModifiedTime(),
      told: false,
      moving: null,
      file: '',
      stamp: null,
    }
    if (!this.usable) {
      item.cancel()
      Object.assign(download, { item: null, state: 'failed', failure: 'folder' })
      this.entries.set(download.id, download)
      this.tell(download)
      return this.changed()
    }
    item.setSavePath(download.staged)
    this.pending.add(download)
    item.on('updated', (_event, state) => {
      if (!download.item) return
      if (joined(download, item)) this.fail(download, 'again')
      else if (state !== 'interrupted') this.progressed(download)
      else if (item.canResume()) this.disconnected(download)
      else this.fail(download, 'again')
    })
    item.once('done', (_event, state) => {
      // Ended here already, by a cancel or a failure.
      if (!download.item) return
      download.received = item.getReceivedBytes()
      download.total = item.getTotalBytes()
      if (state !== 'completed' || joined(download, item)) return this.fail(download, 'again')
      download.item = null
      download.whole = true
      if (download.destination) this.move(download)
    })
    this.tick()

    const options: Electron.SaveDialogOptions = {
      title: this.host.strings.saveTitle,
      defaultPath: join(app.getPath('downloads'), name),
      // Linux asks before replacing only when told to.
      properties: ['showOverwriteConfirmation'],
    }
    // macOS never shows a save dialog begun while its window has another box: they take turns.
    const before = this.turns.get(window)
    const turn = (before ?? Promise.resolve()).then(async () => {
      try {
        if (window) await uncovered(window, !!before)
        if (!this.pending.has(download)) return
        if (window?.isDestroyed()) return this.cancel(download)
        // It failed while it waited: there is nothing to save, only to tell.
        if (download.state === 'failed') {
          this.pending.delete(download)
          this.entries.set(download.id, download)
          this.tell(download)
          return this.changed()
        }
        const { canceled, filePath } = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options))
        this.chosen(download, canceled ? '' : filePath)
      } catch {
        if (this.pending.has(download)) this.cancel(download)
      }
    })
    this.turns.set(window, turn)
    void turn.finally(() => {
      if (this.turns.get(window) === turn) this.turns.delete(window)
    })
  }

  private chosen(download: Download, path: string): void {
    // Given up while the dialog was open.
    if (!this.pending.has(download)) return
    // The system answers for a window that closes under its dialog as if Save
    // had been pressed.
    if (!path || this.host.leaving(download.window)) return this.cancel(download)
    this.pending.delete(download)
    this.entries.set(download.id, download)
    download.destination = path
    download.name = basename(path)
    // The dialog has asked about what is there now, and about nothing else.
    download.agreed = agreedStamp(path)
    this.seen = false
    if (download.whole) this.move(download)
    else if (download.state === 'failed' || download.state === 'disconnected') this.tell(download)
    this.changed()
  }

  // Before a window is closed (all of them without one): a download still
  // choosing its place in that window is given up, since closing would answer
  // its dialog. Should the person keep the window after all, it is gone.
  giveUp(window?: BrowserWindow): void {
    for (const download of [...this.pending]) if (!window || download.window === window) this.cancel(download)
  }

  // The person has signed out of a place, or another takes their place: what is
  // unfinished there is cancelled, and nothing of it stays in the list. Files
  // that were saved stay where they are. A save dialog that is open cannot be
  // taken away; its answer is then not used.
  forget(place: Place['id']): void {
    const before = this.unfinished()
    for (const download of [...this.entries.values(), ...this.pending]) {
      if (download.place !== place) continue
      if (download.moving) download.moving.abort()
      else this.cancel(download)
      this.entries.delete(download.id)
    }
    this.changed()
    if (this.unfinished() < before) this.outdated?.()
  }

  private progressed(download: Download): void {
    const item = download.item!
    const now = Date.now()
    const received = item.getReceivedBytes()
    const etag = item.getETag()
    // It could not be continued, or had changed, and began again.
    if (received < download.most || (download.etag && etag && etag !== download.etag)) this.restarted(download, received)
    const more = received !== download.received
    download.received = received
    download.total = item.getTotalBytes()
    download.most = Math.max(download.most, received)
    // One that starts again is told of here first, with nothing received yet.
    download.etag = etag || download.etag
    download.modified = item.getLastModifiedTime() || download.modified
    if (more) download.lastByte = now
    if (item.isPaused()) download.state = 'paused'
    else {
      if (download.state === 'disconnected') download.lastByte = now
      if (download.state !== 'waiting' || more) download.state = 'running'
      download.speed = download.rate.add(now, received)
    }
    this.changed()
  }

  private disconnected(download: Download): void {
    const item = download.item!
    download.received = item.getReceivedBytes()
    download.total = item.getTotalBytes()
    this.still(download)
    if (download.state !== 'disconnected') {
      download.state = 'disconnected'
      // A full disk looks like a lost connection.
      void this.short(download).then((short) => short && download.state === 'disconnected' && this.fail(download, 'space'))
      this.tell(download)
    }
    this.changed()
  }

  // Standing still is not counted into the speed.
  private still(download: Download): void {
    download.rate.reset()
    download.speed = null
  }

  private async short(download: Download): Promise<boolean> {
    const room = await roomLeft(this.host.folder)
    return room !== null && room < Math.max(download.total - download.received, 1_000_000)
  }

  private fail(download: Download, failure: NonNullable<Entry['failure']>): void {
    const item = download.item
    download.item = null
    this.still(download)
    const end = (why: typeof failure) => {
      item?.cancel()
      remove(download.staged)
      // Cancelled while the disk was asked.
      if (!this.entries.has(download.id) && !this.pending.has(download)) return
      download.state = 'failed'
      download.failure = why
      this.tell(download)
      this.changed()
    }
    if (failure !== 'again') return end(failure)
    // Asked before anything is told, so that the reason told is the right one,
    // and before the part is deleted, which makes room.
    void this.short(download).then((short) => end(short ? 'space' : failure))
  }

  private move(download: Download): void {
    const moving = new AbortController()
    download.moving = moving
    this.still(download)
    const slow = setTimeout(() => {
      download.state = 'saving'
      this.changed()
    }, slowMove)
    let marked = true
    const moved = (async () => {
      try {
        const file = await moveInto(download.staged, download.destination, download.agreed, {
          signal: moving.signal,
          mark: async (whole) => (marked = await quarantine(whole)),
          outside: (path) => (download.outside = path),
        })
        download.file = file
        download.name = basename(file)
        download.stamp = await stampOf(file)
        // One the system knows nothing about is only shown.
        download.openable = marked && (await mayOpenFile(file))
        download.received = download.stamp?.size ?? download.received
        download.state = 'done'
        // Not of one forgotten while the file took its name.
        if (this.entries.has(download.id)) this.seen = false
      } catch {
        remove(download.staged)
        if (moving.signal.aborted) this.entries.delete(download.id)
        else this.fail(download, 'save')
      } finally {
        clearTimeout(slow)
        download.moving = null
        this.changed()
      }
    })()
    this.moves.add(moved)
    void moved.finally(() => this.moves.delete(moved))
  }

  private cancel(download: Download): void {
    // A file being moved may be in its place already: the move tells which, by
    // leaving the row as done or taking it away.
    if (download.moving) return download.moving.abort()
    this.entries.delete(download.id)
    this.pending.delete(download)
    const item = download.item
    download.item = null
    item?.cancel()
    remove(download.staged)
    this.changed()
  }

  private pause(download: Download): void {
    if (!download.item) return
    download.state = 'paused'
    this.still(download)
    download.item.pause()
    this.changed()
  }

  private resume(download: Download): void {
    const item = download.item
    if (!item) return
    if (this.abandonedByPlace(download)) return this.fail(download, 'again')
    // The session lets nothing out to an engine that is down (session.ts).
    if (download.source && !download.source.running()) {
      download.engineStopped = download.state
      return this.changed()
    }
    download.state = 'running'
    download.told = false
    download.lastByte = Date.now()
    this.still(download)
    // It goes on from what it has: what was said of an earlier time is over. One
    // that cannot be continued has lost what it had already.
    if (item.getReceivedBytes() > 0) download.restarted = false
    item.resume()
    if (download.item && item.getReceivedBytes() < download.most) this.restarted(download, item.getReceivedBytes())
    this.changed()
  }

  // From here on it is measured against what it has now.
  private restarted(download: Download, received: number): void {
    download.restarted = true
    download.most = received
  }

  // The engine came back at another port: the address leads nowhere.
  private abandonedByPlace(download: Download): boolean {
    return download.source !== null && download.source.origin() !== download.origin
  }

  // Once a second while something is unfinished.
  private tick(): void {
    this.ticking ??= setInterval(() => {
      const now = Date.now()
      for (const download of [...this.entries.values(), ...this.pending]) {
        const item = download.item
        if (!item) continue
        if (download.source?.running()) download.engineStopped = null
        if (download.state === 'disconnected' && this.abandonedByPlace(download)) this.fail(download, 'again')
        else if (download.state === 'running') {
          download.speed = download.rate.add(now, item.getReceivedBytes())
          if (now - download.lastByte >= patience) {
            download.state = 'waiting'
            this.still(download)
          }
        }
      }
      this.changed()
      if (this.unfinished() === 0 && this.pending.size === 0) {
        clearInterval(this.ticking)
        this.ticking = undefined
      }
    }, 1_000)
  }

  // How many with a place are not finished.
  unfinished(): number {
    return [...this.entries.values()].filter((d) => unfinished(d.state)).length
  }

  // The question before quitting. true: quit, as the person says or because all
  // it asks about has been saved; false: keep downloading; null: not answered,
  // as its window went or was asked to close, which takes the box away.
  askQuit(window: BrowserWindow, hurry: AbortSignal): Promise<boolean | null> {
    const asked = [...this.entries.values()].filter((d) => unfinished(d.state))
    const words = quitWords(asked.length, this.host.strings)
    const box = { type: 'warning' as const, message: words.message, detail: words.detail, buttons: [words.keep, words.quit], defaultId: 0, cancelId: 0, noLink: true }
    // Takes the box away when the answer comes from elsewhere.
    const end = new AbortController()
    return new Promise((resolve) => {
      const answer = (quit: boolean | null) => {
        if (end.signal.aborted) return
        this.allSaved = null
        this.outdated = null
        window.off('closed', gone)
        window.off('close', gone)
        hurry.removeEventListener('abort', hurried)
        end.abort()
        resolve(quit)
      }
      const gone = () => answer(null)
      // The system ending the session answers.
      const hurried = () => answer(true)
      window.once('closed', gone)
      // On macOS the box then answers as if cancelled, and a destroyed window's
      // never answers.
      window.once('close', gone)
      hurry.addEventListener('abort', hurried, { once: true })
      // Not with one begun since, which would go unasked.
      this.allSaved = () => asked.every((d) => d.state === 'done') && this.unfinished() === 0 && this.pending.size === 0 && answer(true)
      this.outdated = gone
      void dialog.showMessageBox(window, { ...box, signal: end.signal }).then(
        ({ response }) => answer(response === 1),
        () => answer(false),
      )
    })
  }

  // As the app ends: every unfinished one is cancelled and its file deleted at
  // once. Resolves when a copy that was under way has cleaned up after itself.
  async cancelAll(): Promise<void> {
    const open = [...this.entries.values(), ...this.pending].filter((d) => unfinished(d.state))
    for (const download of open) {
      this.cancel(download)
      // The process may end before the move has cleaned up after itself.
      remove(download.staged)
      if (download.outside) remove(download.outside)
    }
    await Promise.all(this.moves)
  }

  // ---- what is told ----

  icon(): Icon {
    return iconOf(this.entries.values(), this.seen)
  }

  // A page asked for the icon's state: it draws the icon.
  draws(contents: WebContents): Icon {
    this.drawing.add(contents)
    if (!this.watched.has(contents)) {
      this.watched.add(contents)
      const forget = () => void this.drawing.delete(contents)
      // A new document; a move within one is another event.
      contents.on('did-navigate', forget)
      contents.on('render-process-gone', forget)
      contents.once('destroyed', forget)
    }
    return this.icon()
  }

  private rows() {
    return listOf([...this.entries.values()].reverse(), this.host.strings, process.platform)
  }

  // At once when a state changes, else a few times a second at most.
  private changed(): void {
    // What was said of a press goes with the next change of state.
    for (const download of this.entries.values()) if (download.engineStopped !== download.state) download.engineStopped = null
    const shape = JSON.stringify([this.icon().state, this.rows().rows.map((r) => [r.id, r.state, r.note, r.actions.map((a) => a.id)])])
    if (shape !== this.shape) {
      this.shape = shape
      this.flush()
    } else this.later ??= setTimeout(() => this.flush(), Math.max(0, between - (Date.now() - this.flushed)))
    this.drawBar()
    this.allSaved?.()
  }

  private flush(): void {
    clearTimeout(this.later)
    this.later = undefined
    this.flushed = Date.now()
    const icon = this.icon()
    if (JSON.stringify(icon) !== this.sentIcon) {
      this.sentIcon = JSON.stringify(icon)
      for (const window of this.host.windows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(eventChannel, 'downloads.changed', icon)
      }
    }
    const list = this.list
    if (!list || list.closing) return
    const rows = this.rows()
    if (JSON.stringify(rows) === this.sentList) return
    this.sentList = JSON.stringify(rows)
    list.view.webContents.send(listChanged, rows)
  }

  // One bar for all, on the window that began the newest.
  private drawBar(): void {
    const open = [...this.entries.values()].filter((d) => unfinished(d.state))
    const newest = open.reduce<Download | undefined>((a, b) => (a && a.began > b.began ? a : b), undefined)
    const own = newest?.window
    const window = newest && (own && !own.isDestroyed() ? own : (this.host.current() ?? this.host.windows()[0]))
    const bar = this.bar
    if (bar && bar.window !== window) {
      if (!bar.window.isDestroyed()) bar.window.setProgressBar(-1)
      this.bar = null
    }
    const now = Date.now()
    if (!window || window.isDestroyed() || now - Math.min(...open.map((d) => d.began)) < barAfter) return
    if (this.bar && now - this.bar.at < barEvery) return
    this.bar = { window, at: now }
    const value = iconOf(open, false).progress ?? 2
    // Only Windows has these.
    const mode = open.some((d) => d.state === 'disconnected') ? 'error' : open.every((d) => d.state === 'paused') ? 'paused' : 'normal'
    window.setProgressBar(value, ...(process.platform === 'win32' ? [{ mode } as const] : []))
  }

  // With no page that draws the icon, trouble opens the list, once, and leaves
  // the keyboard where it is.
  private tell(download: Download): void {
    if (download.told || !this.entries.has(download.id)) return
    download.told = true
    if ([...this.drawing].some((c) => !c.isDestroyed()) || (this.list && !this.list.closing)) return
    const own = download.window
    const window = own && !own.isDestroyed() ? own : this.host.current()
    if (window) this.open(window, null, false)
  }

  // ---- the list ----

  // From the menu.
  show(window: BrowserWindow): void {
    const list = this.list
    if (list?.window === window && !list.closing) return list.view.webContents.focus()
    this.open(window, null, true)
  }

  // From the page's icon.
  toggle(window: BrowserWindow, anchor: Rectangle | null): void {
    const list = this.list
    if (list?.window === window && !list.closing) return this.close(true)
    // The press that took the keyboard from the list is this one, unless it was
    // beside the icon: then this comes without one, as from a screen reader.
    const press = this.dismissed
    if (press?.window === window) {
      this.dismissed = null
      if (!press.at || !anchor || within(press.at, anchor)) return
    }
    this.open(window, anchor, true)
  }

  // Puts the list where it belongs, after a change of the window or its title row.
  place(window: BrowserWindow): void {
    if (this.list?.window === window) this.list.place()
  }

  // For the smoke test: opens the list and returns its title.
  async check(window: BrowserWindow): Promise<string> {
    this.open(window, null, false)
    const text = await filledIn(this.list!.view.webContents, "document.getElementById('title')?.textContent")
    this.destroy()
    return text
  }

  private hearPresses(window: BrowserWindow): void {
    if (this.heard.has(window)) return
    this.heard.add(window)
    const down = (at: Press['at']): Press => {
      const press = { at }
      this.pressed.set(window, press)
      this.dismissed = this.lost === window ? { window, at } : null
      return press
    }
    window.webContents.on('before-mouse-event', (_event, mouse) => {
      const zoom = window.webContents.getZoomFactor()
      if (mouse.type === 'mouseDown') down({ x: mouse.x / zoom, y: mouse.y / zoom })
      else if (mouse.type === 'mouseUp') this.pressed.delete(window)
    })
    // A finger is told of here alone, and not where it is. On Windows the list
    // loses the keyboard only after the finger is up, right before the gesture:
    // the press lasts until that is over.
    let finger: Press | undefined
    let bound: NodeJS.Timeout | undefined
    const forget = (press: Press | undefined) => void (press && this.pressed.get(window) === press && this.pressed.delete(window))
    window.webContents.on('input-event', (_event, { type }) => {
      if (type === 'touchStart') finger = down(null)
      if (type === 'touchStart' || type === 'touchEnd') {
        clearTimeout(bound)
        bound = setTimeout(forget, longestTouch, finger)
      } else if (gestureEnds.includes(type)) setImmediate(forget, finger)
    })
    // The icon pressed with the keyboard is no press of the mouse.
    window.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown') this.dismissed = null
    })
  }

  private open(window: BrowserWindow, anchor: Rectangle | null, focus: boolean): void {
    this.destroy()
    this.hearPresses(window)
    // Loading would otherwise take the keyboard, asked for or not.
    const view = new WebContentsView({ webPreferences: { ...webPreferences('downloads.cjs'), focusOnNavigation: false } })
    view.setBackgroundColor('#00000000')
    const place = () => {
      const [width = 0, height = 0] = window.getContentSize()
      const card = Math.max(0, Math.min(cardWidth, width - 16))
      const most = Math.round(height * 0.6) + above + margin
      const tall = list.height ? Math.min(list.height, most) : most
      const zoom = window.webContents.getZoomFactor()
      const at = list.anchor
      // From the icon: right edges level and 6 below it; else at the right, below
      // the title row and the find bar.
      const left = at ? Math.round(width - at.right * zoom) - card - margin : width - 16 - card - margin
      const top = at ? Math.round(at.bottom * zoom) + 6 - above : this.host.listTop(window) + 8 - above
      view.setBounds({ x: Math.max(8 - margin, Math.min(left, width - card - margin)), y: top, width: card + 2 * margin, height: tall })
    }
    const closed = () => this.list === list && this.destroy()
    // The icon is at the right of the title row, and stays there.
    const wide = window.getContentSize()[0]! / window.webContents.getZoomFactor()
    const list: ListView = {
      window,
      view,
      anchor: anchor && { right: wide - anchor.x - anchor.width, bottom: anchor.y + anchor.height },
      height: 0,
      hadKeyboard: false,
      closing: false,
      place,
      dispose: () => {
        if (window.isDestroyed()) return
        window.off('resize', place)
        window.off('closed', closed)
        window.contentView.removeChildView(view)
      },
    }
    this.list = list
    this.sentList = ''
    place()
    window.contentView.addChildView(view)
    this.host.added(window)
    window.on('resize', place)
    window.once('closed', closed)
    // The list stays at 1: the menu zooms the page whatever has the keyboard
    // (menu.ts), and a zoom kept from elsewhere for this file is undone.
    const own = view.webContents
    own.on('dom-ready', () => own.setZoomFactor(1))
    // A dead view would stay over the page. Not the person's closing, so what is
    // done has not been seen.
    own.once('render-process-gone', () => {
      if (this.list !== list) return
      list.closing = true
      this.destroy()
    })
    view.webContents.on('focus', () => (list.hadKeyboard = true))
    view.webContents.on('blur', () => {
      if (this.list !== list || !list.hadKeyboard || list.closing) return
      const press = this.pressed.get(window)
      if (press) this.dismissed = { window, at: press.at }
      else {
        this.lost = window
        setImmediate(() => (this.lost = null))
      }
      this.close(false)
    })
    void view.webContents.loadFile(join(__dirname, 'pages', 'downloads.html')).then(
      () => focus && this.list === list && !list.closing && view.webContents.focus(),
      () => {},
    )
  }

  // back: the page gets the keyboard; not when the person has put it elsewhere.
  private close(back: boolean): void {
    const list = this.list
    if (!list || list.closing) return
    list.closing = true
    this.seen = true
    this.changed()
    if (back && !list.window.isDestroyed()) list.window.webContents.focus()
    list.view.webContents.send(listClosing)
    // A page that does not answer is not waited for.
    setTimeout(() => this.list === list && this.destroy(), 500)
  }

  private destroy(): void {
    const list = this.list
    if (!list) return
    this.list = null
    if (!list.closing) {
      this.seen = true
      this.changed()
    }
    list.dispose()
    // A window that closes does not end a view's contents.
    list.view.webContents.close()
  }

  private answer(list: ListView, ask: unknown, value: unknown): unknown {
    if (ask === 'info') return { words: wordsOf(this.host.lang, this.host.strings), list: this.rows() }
    if (ask === 'close') this.close(true)
    else if (ask === 'closed' && list.closing) this.destroy()
    else if (ask === 'height' && typeof value === 'number' && value > 0 && value < 100_000) {
      list.height = Math.ceil(value)
      list.place()
    } else if (ask === 'clear') {
      for (const download of this.entries.values()) if (download.state === 'done') this.entries.delete(download.id)
      this.changed()
    } else if (ask === 'act' && Array.isArray(value)) {
      // With the row as it then is: the list that says so may arrive later.
      return this.act(value[0], value[1]).then(() => {
        const download = this.entries.get(value[0] as string)
        return download ? rowOf(download, this.host.strings, process.platform) : null
      })
    }
    return null
  }

  private async act(id: unknown, action: unknown): Promise<void> {
    const download = typeof id === 'string' ? this.entries.get(id) : undefined
    // Only what the row offers now.
    if (!download || !rowOf(download, this.host.strings, process.platform).actions.some((a) => a.id === action)) return
    switch (action as RowAction) {
      case 'pause':
        return this.pause(download)
      case 'resume':
        return this.resume(download)
      case 'cancel':
        return this.cancel(download)
      case 'remove':
        this.entries.delete(download.id)
        return this.changed()
      case 'show':
        if (!(await stampOf(download.file))) download.problem = 'missing'
        else {
          shell.showItemInFolder(download.file)
          if (download.problem === 'missing') download.problem = null
        }
        return this.changed()
      case 'open': {
        download.problem = await this.openFile(download)
        return this.changed()
      }
    }
  }

  // Decided now: the file may be another than the one that was saved.
  private async openFile({ file, stamp }: Download): Promise<Entry['problem']> {
    const found = await stampOf(file)
    if (!found) return 'missing'
    const saved = stamp !== null && (await unchanged(file, stamp))
    // Unchanged and yet not to be read: the system will not open it either.
    const refused = saved ? 'system' : 'changed'
    // Another has the name: it gets the mark the saved one had, or stays shut.
    if (!saved && (await mayOpenFile(file)) && !(await markAgain(file))) return 'changed'
    // Taken before the content is read, and compared right before the system gets the file.
    const before = await stampOf(file)
    if (!before || !(await mayOpenFile(file))) return refused
    if (!(await unchanged(file, before))) return 'changed'
    return (await shell.openPath(file)) === '' ? null : 'system'
  }
}

// A resume, also one Chromium makes by itself, asks for the rest with If-Range.
// A server that does not heed it sends the rest of another file, which Chromium
// joins to what is here; one that does starts again from nothing.
function joined(download: Download, item: Electron.DownloadItem): boolean {
  if (item.getReceivedBytes() === 0) return false
  const etag = item.getETag()
  // Weak and strong forms of one tag are not two versions.
  const opaque = (etag: string) => etag.replace(/^W\//, '')
  if (download.etag && etag) return opaque(etag) !== opaque(download.etag)
  // Without two tags, the times of the last change tell, when both are known.
  const [before, now] = [download.modified, item.getLastModifiedTime()]
  return before !== '' && now !== '' && before !== now && Date.parse(before) !== Date.parse(now)
}

// A button or a finger that is down; at: where in the page, null when that is not told.
interface Press {
  at: Point | null
}

interface Point {
  x: number
  y: number
}

function within({ x, y }: Point, box: Rectangle): boolean {
  return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height
}

function remove(file: string): void {
  try {
    rmSync(file, { force: true })
  } catch {
    // Cleared at the next start.
  }
}
