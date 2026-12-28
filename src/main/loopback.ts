// Where the system's browser brings the answer of a sign-in back to (RFC 8252 §7.3;
// Core's native-sign-in.md §12.2): one address of this computer, for one attempt.
// Other programs here can reach it too, and web pages can have a browser ask it, so
// it goes by nothing but the state that the attempt was made with.
import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Lang } from './strings.ts'

// error: the server's name for why not; '' when it is no name.
export type Back = { code: string } | { error: string }

export interface Loopback {
  // The redirect_uri.
  redirect: string
  close(): void
}

export interface Listening {
  state: string
  // The server's origin, which its answer names (RFC 9207).
  issuer: string
  lang: Lang
  // Called once at most.
  back(answer: Back): void
  // How long the browser has to come for the last page.
  grace?: number
}

const path = '/callback'
const texts = {
  en: { done: 'You can close this tab and return to PetalBook.', refused: 'The sign-in was not completed. Return to PetalBook to see why.', foreign: 'This sign-in was not started by this app, or it is over.' },
  zh: { done: '你可以关闭此标签页，返回 PetalBook。', refused: '登录未完成。请返回 PetalBook 查看原因。', foreign: '此登录不是由本应用发起的，或已经结束。' },
}
const style =
  'body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;color:#222}@media(prefers-color-scheme:dark){body{background:#111;color:#ddd}}'
const headers = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-security-policy': `default-src 'none'; style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  connection: 'close',
}

const digest = (text: string) => createHash('sha256').update(text).digest()
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b))

function read(query: string, { state, issuer }: Listening): Back | null {
  const all = new URLSearchParams(query)
  if (new Set(all.keys()).size !== all.size) return null
  if (!same(all.get('state') ?? '', state) || all.get('iss') !== issuer) return null
  const [code, error] = [all.get('code'), all.get('error')]
  if (error !== null) return code === null ? { error: /^[a-z0-9_]{1,64}$/.test(error) ? error : '' } : null
  return code !== null && /^[\x21-\x7e]{1,512}$/.test(code) ? { code } : null
}

export async function listenOnce(listening: Listening): Promise<Loopback> {
  const { lang, back, grace = 5_000 } = listening
  let answer: Back | null = null
  let late: NodeJS.Timeout | undefined

  const page = (res: ServerResponse, status: number, text: string) =>
    res
      .writeHead(status, { ...headers, 'content-type': 'text/html; charset=utf-8' })
      .end(
        `<!doctype html><html lang="${lang === 'zh' ? 'zh-CN' : 'en-US'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PetalBook</title><style>${style}</style></head><body><h1>PetalBook</h1><p>${text}</p></body></html>`,
      )

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const [at, ...rest] = (req.url ?? '').split('?')
    const hosts = req.headersDistinct['host'] ?? []
    if (req.method !== 'GET' || at !== path || hosts.length !== 1 || hosts[0] !== host) return void res.writeHead(404, headers).end()
    if (answer && rest.length === 0) {
      res.on('close', close)
      return void page(res, 200, 'code' in answer ? texts[lang].done : texts[lang].refused)
    }
    const given = read(rest.join('?'), listening)
    if (!given) return void page(res, 400, texts[lang].foreign)
    // On to the address without the code, which is then the one the browser keeps.
    res.writeHead(303, { ...headers, location: path }).end()
    if (answer) return
    answer = given
    late = setTimeout(close, grace)
    back(given)
  })
  server.headersTimeout = server.requestTimeout = 10_000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve)
  })
  server.on('error', () => {})
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`

  function close(): void {
    clearTimeout(late)
    server.close()
    server.closeAllConnections()
  }
  return { redirect: `http://${host}${path}`, close }
}
