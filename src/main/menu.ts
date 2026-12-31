// The application menu. Labels are set on the roles too, so that both
// languages are right on Windows and Linux. No accelerator takes a key the
// page handles itself.
import type { MenuItemConstructorOptions } from 'electron'
import type { UpdateState } from '../shared/updates.ts'
import type { Strings } from './strings.ts'

// Started with this, a second run of the app asks the first for a new window.
export const newWindowSwitch = '--new-window'

export interface MenuActions {
  newWindow(): void
  settings(): void
  saveFile(): void
  print(): void
  find(): void
  reload(): void
  downloads(): void
  // Zoom level steps of the window's page; 0 puts it back.
  zoom(step: number): void
  back(): void
  forward(): void
  home(): void
  showData(): void
  copyDiagnostics(): void
  projectPage(): void
  // All only in a build that has an updater.
  update?: { check(): void; restart(): void; download(): void; get(): void }
  // Both only where there is a server's place beside this computer's.
  account?(): void
  localPages?(): void
}

export function menuTemplate(platform: NodeJS.Platform, s: Strings, actions: MenuActions, developer: boolean): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin'
  const line: MenuItemConstructorOptions = { type: 'separator' }
  const { update } = actions
  // The page's own settings. In the app's menu on macOS, else under File. Turned on
  // while they can be opened (settingsWork).
  const settings: MenuItemConstructorOptions = { id: 'settings', enabled: false, label: s.settings, accelerator: 'CmdOrCtrl+,', click: () => actions.settings() }
  // The last three are shown while they apply (updateItems).
  const updates: MenuItemConstructorOptions[] = update
    ? [
        { id: 'updateCheck', label: s.updateCheck, click: () => update.check() },
        { id: 'updateRestart', label: s.updateRestart, visible: false, click: () => update.restart() },
        { id: 'updateDownload', label: s.updateDownload, visible: false, click: () => update.download() },
        { id: 'updateGet', label: s.updateGet, visible: false, click: () => update.get() },
      ]
    : []
  const appMenu: MenuItemConstructorOptions = {
    label: 'PetalBook',
    submenu: [
      { role: 'about', label: s.about },
      ...updates,
      line,
      settings,
      line,
      { role: 'services', label: s.services },
      line,
      { role: 'hide', label: s.hide },
      { role: 'hideOthers', label: s.hideOthers },
      { role: 'unhide', label: s.showAll },
      line,
      { role: 'quit', label: s.quit },
    ],
  }
  const file: MenuItemConstructorOptions = {
    label: s.file,
    submenu: [
      { label: s.newWindow, accelerator: 'CmdOrCtrl+N', click: () => actions.newWindow() },
      line,
      ...(actions.account && actions.localPages
        ? [{ label: s.yourAccount, click: () => actions.account?.() }, { label: s.localPages, click: () => actions.localPages?.() }, line]
        : []),
      // Turned on while the window shows a file.
      { id: 'saveFile', label: s.saveFile, enabled: false, click: () => actions.saveFile() },
      // Turned on while the window shows a document page.
      { id: 'print', label: s.print, accelerator: 'CmdOrCtrl+P', enabled: false, click: () => actions.print() },
      line,
      { role: 'close', label: s.closeWindow },
      ...(mac ? [] : [line, settings, line, { role: 'quit' as const, label: s.quit }]),
    ],
  }
  const edit: MenuItemConstructorOptions = {
    label: s.edit,
    submenu: [
      { role: 'undo', label: s.undo },
      { role: 'redo', label: s.redo },
      line,
      { role: 'cut', label: s.cut },
      { role: 'copy', label: s.copy },
      { role: 'paste', label: s.paste },
      { role: 'pasteAndMatchStyle', label: s.pasteAndMatch },
      { role: 'selectAll', label: s.selectAll },
      line,
      { label: s.find, accelerator: 'CmdOrCtrl+F', click: () => actions.find() },
    ],
  }
  // An item has one key, so the others are of items nobody sees. Plus stands on
  // a key with =, which counts without Shift too. The number block has keys of
  // its own, but on macOS, where the character counts and not the key.
  const alsoZoom: [key: string, label: string, step: number][] = [
    ['CmdOrCtrl+=', s.zoomIn, 0.5],
    ...(mac ? [] : ([['CmdOrCtrl+numadd', s.zoomIn, 0.5], ['CmdOrCtrl+numsub', s.zoomOut, -0.5], ['CmdOrCtrl+num0', s.actualSize, 0]] as [string, string, number][])),
  ]
  const view: MenuItemConstructorOptions = {
    label: s.view,
    submenu: [
      // Not the role: it reloads the page also beneath what covers it.
      { label: s.reload, accelerator: 'CmdOrCtrl+R', click: () => actions.reload() },
      line,
      // Not the roles: they zoom whatever has the keyboard, the list of
      // downloads or the find bar among them.
      { label: s.actualSize, accelerator: 'CmdOrCtrl+0', click: () => actions.zoom(0) },
      { label: s.zoomIn, accelerator: 'CmdOrCtrl+Plus', click: () => actions.zoom(0.5) },
      { label: s.zoomOut, accelerator: 'CmdOrCtrl+-', click: () => actions.zoom(-0.5) },
      ...alsoZoom.map(([accelerator, label, step]) => ({ label, accelerator, visible: false, click: () => actions.zoom(step) })),
      line,
      { role: 'togglefullscreen', label: s.fullScreen },
      ...(developer ? [line, { role: 'toggleDevTools' as const, label: s.devTools }] : []),
    ],
  }
  const go: MenuItemConstructorOptions = {
    label: s.go,
    submenu: [
      { label: s.back, accelerator: mac ? 'Cmd+[' : 'Alt+Left', click: () => actions.back() },
      { label: s.forward, accelerator: mac ? 'Cmd+]' : 'Alt+Right', click: () => actions.forward() },
      { label: s.home, accelerator: mac ? 'Cmd+Shift+H' : 'Alt+Home', click: () => actions.home() },
    ],
  }
  const window: MenuItemConstructorOptions = {
    label: s.window,
    role: 'windowMenu',
    submenu: [
      { role: 'minimize', label: s.minimize },
      // Does nothing on the other systems.
      ...(mac ? [{ role: 'zoom' as const, label: s.zoomWindow }] : []),
      line,
      { label: s.downloadsTitle, click: () => actions.downloads() },
    ],
  }
  const help: MenuItemConstructorOptions = {
    label: s.help,
    role: 'help',
    submenu: [
      ...(mac || updates.length === 0 ? [] : [...updates, line]),
      { label: s.showData, click: () => actions.showData() },
      { label: s.copyDiagnostics, click: () => actions.copyDiagnostics() },
      { label: s.projectPage, click: () => actions.projectPage() },
    ],
  }
  return [...(mac ? [appMenu] : []), file, edit, view, go, window, help]
}

// Whether the settings can be opened from what is on the screen.
// covered: something of the shell's lies over the page. listens: the page takes the
// menu's commands. opens: with no window, one that is made shows the settings.
export const settingsWork = (shown: { window: boolean; covered: boolean; listens: boolean; opens: boolean }): boolean =>
  shown.window ? !shown.covered && shown.listens : shown.opens

// Which of the items about updates are to be seen.
export function updateItems(state: UpdateState): Record<string, boolean> {
  return {
    updateRestart: state.step === 'ready',
    updateDownload: state.step === 'available' && state.mode === 'self',
    updateGet: state.step === 'available' && state.mode === 'tell',
  }
}

// The tasks of the app's icon in the Windows taskbar and Start menu.
export function jumpTasks(program: string, args: string[], s: Strings): Electron.Task[] {
  const line = [...args.map((a) => `"${a}"`), newWindowSwitch].join(' ')
  return [{ program, arguments: line, iconPath: program, iconIndex: 0, title: s.newWindow, description: s.newWindow }]
}

// What was clicked with the other button.
export interface Clicked {
  // A link to a page of the window's place.
  link: boolean
  // The window shows a file.
  file: boolean
  editable: boolean
  selection: boolean
  suggestions: string[]
}

// null: there is nothing to offer.
export function contextTemplate(
  s: Strings,
  on: Clicked,
  actions: { openLink(): void; saveFile(): void; replace(word: string): void },
): MenuItemConstructorOptions[] | null {
  if (!on.link && !on.file && !on.editable && !on.selection) return null
  return [
    ...(on.link ? [{ label: s.openInNewWindow, click: () => actions.openLink() }, { type: 'separator' as const }] : []),
    { label: s.saveFile, visible: on.file, click: () => actions.saveFile() },
    ...on.suggestions.map((word) => ({ label: word, click: () => actions.replace(word) })),
    { role: 'cut', label: s.cut, visible: on.editable },
    { role: 'copy', label: s.copy },
    { role: 'paste', label: s.paste, visible: on.editable },
    { role: 'pasteAndMatchStyle', label: s.pasteAndMatch, visible: on.editable },
    { role: 'selectAll', label: s.selectAll },
  ]
}
