// Stands in for "petalbook-engine account" (Core's docs/api.md, "The engine of an account"), as far as the app's own
// part is concerned. Beside it, a file `broken` keeps it from starting, and with a
// file `waits` a sign-out ends only by `cancel`. With `other` there is something that the
// person was not shown.
import { appendFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

const here = import.meta.dirname
if (existsSync(join(here, 'broken'))) process.exit(1)
const note = (line) => appendFileSync(join(here, 'engine.log'), `${line}\n`)
note(`start ${process.argv.slice(2).join(' ')}`)
let secret = ''
let open = null
let waiting = null
const server = createServer((req, res) => {
  let text = ''
  req.setEncoding('utf8').on('data', (part) => (text += part))
  req.on('end', () => {
    const say = (status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
    if (req.headers.authorization !== `Bearer ${secret}`) return say(403, {})
    if (req.url.startsWith('/device/api/')) {
      note(`${req.method} ${req.url} ${Object.keys(req.headers).filter((h) => ['cookie', 'origin', 'petalbook-request'].includes(h))} ${text}`)
      if (req.url.endsWith('/slow')) return
      return say(200, { of: open }, { 'petalbook-api': '1', 'set-cookie': 'a=1' })
    }
    const name = req.url.slice('/account/'.length)
    const body = JSON.parse(text || '{}')
    if (name !== 'state') note(`${name} ${body.event ?? body.how ?? ''}`.trim())
    if (name === 'open') open = body.person
    if (name === 'cancel') waiting?.(409, { code: 'canceled', message: '', server: '' })
    if (name === 'signOut' && existsSync(join(here, 'waits'))) return void (waiting = say)
    if (name === 'signOut' && existsSync(join(here, 'other'))) return say(409, { code: 'unsent', message: '', server: '' })
    if (name === 'signOut') open = null
    say(200, name === 'state' ? { copies: [{ space: 's1', state: 'ok', unsent: 0 }] } : {})
  })
  res.on('close', () => !res.writableEnded && note(`gave up ${req.url}`))
})
process.stdin.setEncoding('utf8')
process.stdin.once('data', (line) => {
  secret = line.trim()
  server.listen(0, '127.0.0.1', () => process.stdout.write(`${JSON.stringify({ ready: `127.0.0.1:${server.address().port}`, version: 'v0', api: 1 })}\n`))
})
process.stdin.on('end', () => (note('end'), process.exit(0)))
