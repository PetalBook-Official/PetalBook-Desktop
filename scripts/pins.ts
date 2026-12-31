// What core.json and git.json pin, and what of each archive is shipped. No
// file name or version of Core is written anywhere else.
import { readFileSync } from 'node:fs'

export interface CorePin {
  core: string
  release: string
  // Whether this release's web app draws the window's title row (apps.md §7.5).
  // With false every window keeps the system's frame.
  titleBar: boolean
  // Whether its engine keeps spaces of a server on this device ("petalbook-engine
  // account"). With false the app's windows of a server have no such calls.
  accountEngine: boolean
  sha256: Record<string, string>
}

export interface GitPin {
  dugiteNative: string
  git: string
  release: string
  source: string[]
  files: Record<string, { name: string; sha256: string }>
}

export interface Target {
  os: 'mac' | 'win' | 'linux'
  arch: 'x64' | 'arm64'
  // The names Go gives them, used in the archives.
  goos: 'darwin' | 'windows' | 'linux'
  goarch: 'amd64' | 'arm64'
}

export interface Asset {
  name: string
  url: string
  sha256: string
}

export function parseTarget(os: string, arch: string): Target {
  if ((os !== 'mac' && os !== 'win' && os !== 'linux') || (arch !== 'x64' && arch !== 'arm64'))
    throw new Error(`unknown target ${os}-${arch}; use --os mac|win|linux --arch x64|arm64`)
  return { os, arch, goos: os === 'mac' ? 'darwin' : os === 'win' ? 'windows' : 'linux', goarch: arch === 'x64' ? 'amd64' : 'arm64' }
}

export function readPins(): { core: CorePin; git: GitPin } {
  const read = (file: string) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))
  return { core: read('core.json'), git: read('git.json') }
}

function downloadBase(release: string): string {
  if (!release.includes('/releases/tag/')) throw new Error(`${release}: not a release address`)
  return release.replace('/releases/tag/', '/releases/download/')
}

const officialWeb = (core: CorePin) => `petalbook-web-official-${core.core}.tar.gz`

// Whether core.json names the interface with the official server's defaults. Core v0.3.0
// has none; a release of the app needs it.
export const hasOfficialWeb = (core: CorePin): boolean => Boolean(core.sha256[officialWeb(core)])

// The interface of the server's pages: that one, or without it the one for any server.
export function webAsset(core: CorePin): Asset {
  const name = hasOfficialWeb(core) ? officialWeb(core) : `petalbook-web-${core.core}.tar.gz`
  const sha256 = core.sha256[name]
  if (!sha256) throw new Error(`core.json has no SHA-256 for ${name}`)
  return { name, sha256, url: `${downloadBase(core.release)}/${name}` }
}

export function engineAsset(core: CorePin, t: Target): Asset {
  const name = `petalbook-engine-${core.core}-${t.goos}-${t.goarch}.tar.gz`
  const sha256 = core.sha256[name]
  if (!sha256) throw new Error(`core.json has no SHA-256 for ${name}`)
  return { name, sha256, url: `${downloadBase(core.release)}/${name}` }
}

// Linux uses the system's git, so there is none to fetch.
export function gitAsset(git: GitPin, t: Target): Asset | null {
  if (t.os === 'linux') return null
  const file = git.files[`${t.goos}-${t.goarch}`]
  if (!file) throw new Error(`git.json has no build for ${t.goos}-${t.goarch}`)
  return { ...file, url: `${downloadBase(git.release)}/${file.name}` }
}

export function keepEngine(name: string): string | null {
  const rest = name.replace(/^\.\//, '').split('/').slice(1).join('/')
  return rest === '' ? null : rest
}

const macGit = new Set(['libexec/git-core/git', 'libexec/git-core/git-remote-http', 'libexec/git-core/git-remote-https'])

// On Windows the whole tree stays but for Git Credential Manager and its
// libraries (the engine clears credential helpers), git-lfs and scalar.
const windowsDropped = [
  /(^|\/)git-credential-manager/i,
  /(^|\/)git-credential-helper-selector/i,
  /(^|\/)git-lfs/i,
  /(^|\/)scalar\.exe$/i,
  /\/bin\/(Atlassian\.|Avalonia|Microsoft\.|System\.|MicroCom\.|gcmcore|GitHub\.dll|GitLab\.dll|HarfBuzzSharp|libHarfBuzzSharp|SkiaSharp|libSkiaSharp|av_libglesv2|msalruntime)/i,
]

export function keepGit(name: string, t: Target): string | null {
  const path = name.replace(/^\.\//, '')
  if (path === '' || path.endsWith('/')) return null
  if (t.os === 'mac') return macGit.has(path) ? path : null
  return windowsDropped.some((r) => r.test(path)) ? null : path
}
