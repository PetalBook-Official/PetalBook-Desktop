// How the app was installed on this computer, and so whether it can replace
// itself or only tell of a new version.
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { app, autoUpdater } from 'electron'
import { AppImage, appImageFile, type Installer, Nsis, startAfter, trialStart, writable } from './install.ts'
import { Squirrel } from './squirrel.ts'

const run = promisify(execFile)

// Starts the app again once this process has ended.
export function relaunch(file = appImageFile(process.env, app.getPath('exe'))): void {
  if (file) startAfter(file, process.argv.slice(1), process.env, process.pid)
  else app.relaunch()
}

// null: only tell.
export async function installerHere(folder: string): Promise<Installer | null> {
  if (!app.isPackaged) return null
  const program = app.getPath('exe')
  if (process.platform === 'linux') {
    const file = appImageFile(process.env, program)
    if (!file || !writable(dirname(file))) return null
    return new AppImage(file, relaunch, trialStart(folder, process.env), folder)
  }
  if (process.platform === 'win32') {
    const at = dirname(program)
    const local = process.env['LOCALAPPDATA']
    // Without an uninstaller it was unpacked, not installed.
    if (!local || !existsSync(join(at, `Uninstall ${app.getName()}.exe`)) || !writable(at) || (await forAll(at))) return null
    return new Nsis(local)
  }
  if (process.platform === 'darwin') {
    const bundle = join(dirname(program), '..', '..')
    const elsewhere = bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')
    if (elsewhere || !writable(dirname(bundle)) || !mayWrite(bundle) || !(await hasTeam(bundle))) return null
    return new Squirrel(autoUpdater)
  }
  return null
}

// Not by a trial file: a signed bundle takes none.
function mayWrite(bundle: string): boolean {
  try {
    accessSync(bundle, constants.W_OK)
    return true
  } catch {
    return false
  }
}

// Installed for all users: the installer would ask for an administrator.
async function forAll(at: string): Promise<boolean> {
  const reg = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'reg.exe')
  const key = 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  const { stdout } = await run(reg, ['query', key, '/s', '/f', at, '/d'], { windowsHide: true, timeout: 20_000 }).catch(() => ({ stdout: '' }))
  return stdout.toLowerCase().includes(at.toLowerCase())
}

// Squirrel.Mac takes a new version only from a build signed by a team.
async function hasTeam(bundle: string): Promise<boolean> {
  const { stderr } = await run('/usr/bin/codesign', ['-d', '--verbose=2', bundle], { timeout: 20_000 }).catch(() => ({ stderr: '' }))
  return /^TeamIdentifier=(?!not set)\S+$/m.test(stderr)
}

// Whether what is downloaded costs money, as far as the system says.
export async function metered(): Promise<boolean> {
  if (process.platform === 'linux') {
    const args = ['get-property', 'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager', 'org.freedesktop.NetworkManager', 'Metered']
    const { stdout } = await run('busctl', ['--system', ...args], { timeout: 5_000 })
    // 1: yes, 3: probably.
    return /^u [13]$/m.test(stdout.trim())
  }
  if (process.platform === 'win32') {
    const shell = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const ask =
      '[Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]::GetInternetConnectionProfile().GetConnectionCost().NetworkCostType'
    const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', ask], { windowsHide: true, timeout: 20_000 })
    return /^(Fixed|Variable)$/.test(stdout.trim())
  }
  return false
}
