// Where an address may go (apps.md §11): the window shows only its place's
// origin, http, https and mailto go to the system, the rest goes nowhere.

export type Destination = 'inside' | 'external' | 'drop'

const external = new Set(['http:', 'https:', 'mailto:'])

export function classify(url: string, origin: string | null): Destination {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return 'drop'
  }
  if (!external.has(parsed.protocol) || parsed.username || parsed.password) return 'drop'
  return parsed.origin === origin ? 'inside' : 'external'
}

export const maxPath = 2048

// enginePath makes an address of a path of this place, or null when it is not
// one: it starts with a single slash and holds no backslash or control.
export function enginePath(path: string, origin: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (path.length > maxPath || !path.startsWith('/') || path.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(path)) return null
  const url = new URL(path, origin)
  return url.origin === origin ? url.href : null
}

// fileName is the name of the space's file an address shows (an attachment
// opened in a window), or null when it shows anything else.
export function fileName(url: string, origin: string | null): string | null {
  if (origin === null || !url.startsWith(`${origin}/`)) return null
  const name = /^\/api\/spaces\/[^/]+\/files\/(?:.*\/)?([^/]+)$/.exec(new URL(url).pathname)?.[1]
  if (name === undefined) return null
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

// isDocument says whether an address shows a page of notes, which may be
// printed: in its space, as its print view, or shared.
export function isDocument(url: string, origin: string | null): boolean {
  if (origin === null || !url.startsWith(`${origin}/`)) return false
  return /^(\/o\/[^/]+)?\/(s\/[^/]+\/p\/[^/]+(\/print)?|shared\/[^/]+\/[^/]+|l\/[^/]+)\/?$/.test(new URL(url).pathname)
}
