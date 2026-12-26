// What Chromium says of the way to a server ("PROXY a:1; DIRECT") as the engine of
// an account takes it (Core's docs/api.md, "The engine of an account"). Only the
// first: the engine knows no second one. A kind it does not have is passed on as it
// is, and it then reaches nothing rather than going around it.
const schemes: Record<string, string> = { PROXY: 'http', HTTP: 'http', HTTPS: 'https', SOCKS5: 'socks5h', SOCKS: 'socks4', SOCKS4: 'socks4' }

export function proxyOf(resolved: string): string {
  const [kind = '', at] = resolved.split(';')[0]!.trim().split(/\s+/)
  if (kind.toUpperCase() === 'DIRECT') return 'direct'
  if (!at) return ''
  return `${schemes[kind.toUpperCase()] ?? kind.toLowerCase()}://${at}`
}
