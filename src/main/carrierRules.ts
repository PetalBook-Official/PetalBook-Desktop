// What the carrier does with a request, without Electron (carrier.ts).

export type Route = 'server' | 'device' | 'file' | 'foreign'

const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`)

export const isApi = (url: string): boolean => {
  try {
    return under(new URL(url).pathname, '/api')
  } catch {
    return false
  }
}

export function route(url: string, origin: string): Route {
  const { origin: from, pathname } = new URL(url)
  if (from !== origin) return 'foreign'
  if (under(pathname, '/api')) return 'server'
  return under(pathname, '/device/api') ? 'device' : 'file'
}

// A call of the API is made for the server's own pages alone. Without an
// initiator the app itself started the request.
export const mayCall = (initiator: string | undefined, origin: string): boolean => initiator === undefined || initiator === origin

// The first path segments the web app's router owns: names below them may hold
// dots.
const clientRoutes = new Set(['s', 'f', 't', 'p'])

// The file of the interface that answers a path, as Core's webui.go serves it,
// or null for "not found". Only names of the list are ever returned.
export function fileFor(pathname: string, files: ReadonlySet<string>): string | null {
  let path: string
  try {
    path = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (!path.startsWith('/') || path.includes('\\') || path.includes('\0')) return null
  const parts = path.split('/')
  if (parts.includes('..')) return null
  const kept = parts.filter((part) => part !== '' && part !== '.')
  const name = kept.join('/')
  if (name === '') return 'index.html'
  if (files.has(name)) return name
  const [first = ''] = kept
  if (first === 'assets') return null
  // The server's page for it sends the person back to the same address.
  if (name === 'oauth/authorize') return null
  if (kept.at(-1)!.includes('.') && !clientRoutes.has(first)) return null
  return 'index.html'
}

// Core's policy of the app's page, without a third-party captcha.
export const pagePolicy =
  "default-src 'self'; img-src 'self' data: blob: https: http:; style-src 'self' 'unsafe-inline'; " +
  "font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"

const types: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  map: 'application/json',
  webmanifest: 'application/manifest+json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  txt: 'text/plain; charset=utf-8',
  wasm: 'application/wasm',
}

export function fileHeaders(name: string): Record<string, string> {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return {
    'content-type': types[extension] ?? 'application/octet-stream',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'cache-control': name.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...(name === 'index.html' ? { 'content-security-policy': pagePolicy } : {}),
  }
}

// The headers of an answer as the page gets it. An answer of the server is never
// shown as a document: it is always a download, which fetch, pictures and media
// do not mind. The network stack has already taken its cookies and undone its
// compression.
export function answerHeaders(given: Headers): Headers {
  const headers = new Headers(given)
  headers.delete('set-cookie')
  if (headers.has('content-encoding')) {
    headers.delete('content-encoding')
    headers.delete('content-length')
  }
  const disposition = headers.get('content-disposition')
  headers.set('content-disposition', disposition === null ? 'attachment' : disposition.replace(/^[^;]*/, 'attachment'))
  headers.set('x-content-type-options', 'nosniff')
  return headers
}

export const withoutCookies = (headers: Record<string, string[]>): Record<string, string[]> =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'set-cookie'))

// Every cookie the server sets is kept from the page.
export function httpOnly(headers: Record<string, string[]>): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, values]) => [
      name,
      name.toLowerCase() === 'set-cookie' ? values.map((v) => (/;\s*httponly\s*(;|=|$)/i.test(v) ? v : `${v}; HttpOnly`)) : values,
    ]),
  )
}
