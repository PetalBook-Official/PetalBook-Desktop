// Where the files of kept spaces go: a new folder, inside the one the person chooses.
import { type BrowserWindow, dialog } from 'electron'
import { access, constants } from 'node:fs/promises'
import { isInside, newFolder } from './newFolder.ts'
import type { Strings } from './strings.ts'

// null: the person does not want to. isFull: the one before had no room. root: the
// app's own data, which is no place for them.
export async function exportFolder(window: BrowserWindow, s: Strings, root: string, isFull: boolean): Promise<string | null> {
  for (let problem = isFull ? s.exportFull : ''; ; problem = s.exportRefused) {
    if (window.isDestroyed()) return null
    if (problem) {
      const { response } = await dialog.showMessageBox(window, { type: 'warning', message: problem, buttons: [s.exportOther, s.cancel], defaultId: 0, cancelId: 1, noLink: true })
      if (response === 1 || window.isDestroyed()) return null
    }
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { title: s.exportTitle, message: s.exportTitle, buttonLabel: s.exportHere, properties: ['openDirectory', 'createDirectory'] })
    const [parent] = filePaths
    if (canceled || !parent) return null
    const isFit = !isInside(parent, root) && (await access(parent, constants.W_OK).then(() => true, () => false))
    if (isFit) return newFolder(parent, new Date())
  }
}
