// Where the system's browser brings the answer of a sign-in back to (RFC 8252 §7.3;
// Core's native-sign-in.md §12.2): one address of this computer, for one attempt.
// Other programs here can reach it too, and web pages can have a browser ask it, so
// it goes by nothing but the state that the attempt was made with.
//
// The browser is opened here as well, at an address good once that says nothing, and
// is sent on to the server's: on Linux every user of the computer can read what
// another's program was started with, and whoever had the server's address could sign
// in there as themselves and bring the answer here.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Lang } from './strings.ts'

// error: the server's name for why not; '' when it is no name.
export type Back = { code: string } | { error: string }

export interface Loopback {
  // The redirect_uri.
  redirect: string
  // What the browser is to be opened at, to go to the address.
  start(address: string): string
  close(): void
}

export interface Listening {
  state: string
  // The server's origin, which its answer names (RFC 9207).
  issuer: string
  lang: Lang
  // Called once at most.
  back(answer: Back): void
  // The browser's address was opened twice before the answer: somebody else may have
  // been the first. Called once at most, and then back is not.
  twice(): void
  // Whether a connection is of the person's own programs.
  isOwn?: (socket: Socket) => Promise<boolean>
  // How long the browser has to come for the last page.
  grace?: number
}

const path = '/callback'
const texts = {
  en: { done: 'You can close this tab and return to PetalBook.', refused: 'The sign-in was not completed. Return to PetalBook to see why.', foreign: 'This sign-in was not started by this app, or it is over.', twice: 'This sign-in was opened twice and has been ended for your security. Return to PetalBook and sign in again.' },
  zh: { done: '你可以关闭此标签页，返回 PetalBook。', refused: '登录未完成。请返回 PetalBook 查看原因。', foreign: '此登录不是由本应用发起的，或已经结束。', twice: '此登录被打开了两次，为保障安全已终止。请返回 PetalBook 重新登录。' },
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

// What the tables of the kernel (/proc/net/tcp, tcp6) say of the client's end of a
// connection. Only one that is open has an owner there: any other reads as 0.
export function isFrom(tables: string, { client, server, uid }: { client: number; server: number; uid: number }): boolean {
  const end = (port: number) => new RegExp(`^(0{16}FFFF0000)?0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}$`)
  const [local, remote] = [end(client), end(server)]
  return tables.split('\n').some((line) => {
    const [, from = '', to = '', state, , , , owner] = line.trim().split(/\s+/)
    return local.test(from) && remote.test(to) && state === '01' && owner === String(uid)
  })
}

// Only Linux says so, and only there can others read the address. Where it does not, that
// the address is good once has to do.
async function isOwnUser(socket: Socket): Promise<boolean> {
  const [client, server, uid] = [socket.remotePort, socket.localPort, process.getuid?.()]
  if (process.platform !== 'linux' || uid === undefined) return true
  const tables = await Promise.all(['/proc/net/tcp', '/proc/net/tcp6'].map((file) => readFile(file, 'latin1').catch(() => null)))
  if (tables[0] === null) return true
  return client !== undefined && server !== undefined && isFrom(tables.join('\n'), { client, server, uid })
}

// A page that the person sees, and not one that is fetched ahead or for another page.
function isVisit({ headers }: IncomingMessage): boolean {
  const { 'sec-fetch-mode': mode = 'navigate', 'sec-fetch-dest': dest = 'document' } = headers
  return mode === 'navigate' && dest === 'document' && !headers['sec-purpose'] && !headers['purpose'] && !headers['x-moz']
}

function read(query: string, { state, issuer }: Listening): Back | null {
  const all = new URLSearchParams(query)
  if (new Set(all.keys()).size !== all.size) return null
  if (!same(all.get('state') ?? '', state) || all.get('iss') !== issuer) return null
  const [code, error] = [all.get('code'), all.get('error')]
  if (error !== null) return code === null ? { error: /^[a-z0-9_]{1,64}$/.test(error) ? error : '' } : null
  return code !== null && /^[\x21-\x7e]{1,512}$/.test(code) ? { code } : null
}

export async function listenOnce(listening: Listening): Promise<Loopback> {
  const { lang, back, twice, isOwn = isOwnUser, grace = 5_000 } = listening
  const start = `/start/${randomBytes(32).toString('base64url')}`
  let onward: string | null = null
  let isStarted = false
  let isOver = false
  let answer: Back | null = null
  let late: NodeJS.Timeout | undefined

  const page = (res: ServerResponse, status: number, text: string) =>
    res
      .writeHead(status, { ...headers, 'content-type': 'text/html; charset=utf-8' })
      .end(
        `<!doctype html><html lang="${lang === 'zh' ? 'zh-CN' : 'en-US'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PetalBook</title><style>${style}</style></head><body><h1>PetalBook</h1><p>${text}</p></body></html>`,
      )

  const starts = (res: ServerResponse, address: string) => {
    if (answer) return void page(res, 200, 'code' in answer ? texts[lang].done : texts[lang].refused)
    if (!isStarted) {
      isStarted = true
      return void res.writeHead(302, { ...headers, location: address }).end()
    }
    res.on('close', close)
    page(res, 400, texts[lang].twice)
    if (isOver) return
    isOver = true
    twice()
  }

  const answers = async (req: IncomingMessage, res: ServerResponse) => {
    const [at, ...rest] = (req.url ?? '').split('?')
    const hosts = req.headersDistinct['host'] ?? []
    const isStart = onward !== null && at === start && rest.length === 0 && isVisit(req)
    if (req.method !== 'GET' || (at !== path && !isStart) || hosts.length !== 1 || hosts[0] !== host || !(await isOwn(req.socket))) return void res.writeHead(404, headers).end()
    if (isStart) return starts(res, onward!)
    if (answer && rest.length === 0) {
      res.on('close', close)
      return void page(res, 200, 'code' in answer ? texts[lang].done : texts[lang].refused)
    }
    const given = read(rest.join('?'), listening)
    if (!given || isOver) return void page(res, 400, texts[lang].foreign)
    // On to the address without the code, which is then the one the browser keeps.
    res.writeHead(303, { ...headers, location: path }).end()
    if (answer) return
    answer = given
    late = setTimeout(close, grace)
    back(given)
  }

  const server = createServer((req, res) => void answers(req, res).catch(() => res.destroy()))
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
  return {
    redirect: `http://${host}${path}`,
    start(address) {
      onward = address
      return `http://${host}${start}`
    },
    close,
  }
}
