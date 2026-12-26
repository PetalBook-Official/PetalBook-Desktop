// What the engine is started with: its arguments, an environment built from an
// allow-list, and the git it is given (apps.md §6.6). Pure functions.
import { posix, win32, type PlatformPath } from 'node:path'
import type { Lang } from './strings.ts'

type Env = Record<string, string | undefined>

export interface GitProgram {
  program: string
  // Folders that must be in PATH for git to find its own parts.
  path: string[]
  env: Record<string, string>
}

export function engineArgs(root: string, port: number, git: string): string[] {
  return ['serve', '--data', root, '--listen', `127.0.0.1:${port}`, '--git', git, '--app-launch']
}

// The engine of an account (accountEngine.ts). It finds a free port itself, and
// waits for one of an earlier run that is still at its end.
export const accountArgs = (folder: string): string[] => ['account', '--dir', folder, '--listen', '127.0.0.1:0', '--app-launch', '--lock-wait', '15s']

// The engine drops GIT_EXEC_PATH, so a git that was moved finds its helpers
// (git-remote-https) only through PATH.
export function shippedGit(platform: 'darwin' | 'win32', arch: string, dir: string, path: PlatformPath): GitProgram {
  if (platform === 'darwin') {
    const core = path.join(dir, 'libexec', 'git-core')
    return { program: path.join(core, 'git'), path: [core], env: {} }
  }
  const mingw = path.join(dir, arch === 'arm64' ? 'clangarm64' : 'ucrt64')
  const bin = path.join(mingw, 'bin')
  return {
    program: path.join(bin, 'git.exe'),
    path: [bin, path.join(dir, 'usr', 'bin')],
    // It checks https against the system's certificates; a CA file would not be read.
    env: {},
  }
}

export function systemGit(env: Env, isExecutable: (path: string) => boolean): GitProgram | null {
  for (const dir of (env['PATH'] ?? '').split(':')) {
    if (!posix.isAbsolute(dir)) continue
    const program = posix.join(dir, 'git')
    if (isExecutable(program)) return { program, path: [], env: {} }
  }
  return null
}

const passed = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
]
const lowerProxies = ['http_proxy', 'https_proxy', 'no_proxy', 'all_proxy']

export function engineEnv(platform: NodeJS.Platform, caller: Env, lang: Lang, git: GitProgram): Record<string, string> {
  const windows = platform === 'win32'
  // Windows ignores the case of names; the engine does not.
  const source: Env = windows ? Object.fromEntries(Object.entries(caller).map(([k, v]) => [k.toUpperCase(), v])) : caller
  const env: Record<string, string> = {}
  for (const name of windows ? [...passed, 'USERPROFILE'] : [...passed, ...lowerProxies]) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  if (windows) {
    if (env['USERPROFILE']) env['HOME'] = env['USERPROFILE']
    env['PATH'] = [...git.path, win32.join(env['SYSTEMROOT'] ?? 'C:\\Windows', 'System32')].join(';')
  } else if (git.path.length > 0) {
    env['PATH'] = [...git.path, env['PATH'] ?? '/usr/bin:/bin'].join(':')
  }
  return {
    ...env,
    ...git.env,
    // Read by the engine since Core v0.3.0.
    PETALBOOK_LANG: lang === 'zh' ? 'zh-CN' : 'en-US',
    PETALBOOK_LOCK_WAIT: '15s',
  }
}

export function enginePaths(where: {
  packaged: boolean
  resources: string
  appRoot: string
  platform: NodeJS.Platform
  arch: string
  path: PlatformPath
}): { engine: string; git: string } {
  const os = where.platform === 'darwin' ? 'mac' : where.platform === 'win32' ? 'win' : 'linux'
  const base = where.packaged ? where.resources : where.path.join(where.appRoot, 'vendor-bin', `${os}-${where.arch}`)
  return {
    engine: where.path.join(base, 'engine', where.platform === 'win32' ? 'petalbook-engine.exe' : 'petalbook-engine'),
    git: where.path.join(base, 'git'),
  }
}
