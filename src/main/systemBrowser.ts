// The person's own browser. On Linux Electron does not hear whether xdg-open found
// one: where the system names none, xdg-open is run here, and its word counts.
import { execFile, spawn } from 'node:child_process'
import { shell } from 'electron'

// A browser may be the child of xdg-open, which then ends when that does.
const patience = 3_000

const named = () =>
  new Promise<boolean>((resolve) => {
    execFile('xdg-mime', ['query', 'default', 'x-scheme-handler/https'], { timeout: patience }, (error, said) => resolve(!error && said.trim() !== ''))
  })

export async function openInBrowser(url: string): Promise<void> {
  if (process.platform !== 'linux' || (await named())) return shell.openExternal(url)
  await new Promise<void>((resolve, reject) => {
    const child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true })
    child.unref()
    const soon = setTimeout(resolve, patience)
    const no = () => {
      clearTimeout(soon)
      reject(new Error('there is no browser'))
    }
    child.once('error', no)
    child.once('exit', (code) => {
      if (code !== 0) return no()
      clearTimeout(soon)
      resolve()
    })
  })
}
