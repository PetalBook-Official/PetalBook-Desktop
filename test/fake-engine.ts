// A stand-in for petalbook-engine, for the supervisor's tests:
//   node fake-engine.ts <mode> <port> <dir>
// It records what it was given in <dir>/started-<n>.json.
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [mode = 'ready', port = '0', dir = '.'] = process.argv.slice(2)
const n = readdirSync(dir).filter((f) => f.startsWith('started-')).length + 1
const address = `127.0.0.1:${port}`
const say = (line: string) => process.stdout.write(`${line}\n`)
const ready = (over: object = {}) => say(JSON.stringify({ ready: address, version: 'v0.0.0-fake', api: 1, ...over }))
const stayAlive = () => setInterval(() => {}, 1000)

let input = ''
let started = false
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  input += chunk
  if (started || !input.includes('\n')) return
  started = true
  writeFileSync(join(dir, `started-${n}.json`), JSON.stringify({ secret: input.split('\n')[0], argv: process.argv, env: process.env }))
  act()
})
process.stdin.on('end', () => {
  if (mode === 'ignore-stdin' || mode === 'silent') return
  writeFileSync(join(dir, `ended-${n}`), '')
  process.exit(0)
})

function fail(message: string): void {
  process.stderr.write(`error: ${message}\n`, () => process.exit(1))
}

function act(): unknown {
  switch (mode) {
    case 'ready':
      process.stderr.write(`level=INFO msg="GET /app/enter?ticket=SECRETTICKET done"\n`)
      return ready()
    case 'silent':
      return stayAlive()
    case 'ignore-stdin':
      stayAlive()
      return ready()
    case 'garbage':
      stayAlive()
      return say('listening soon')
    case 'endless':
      stayAlive()
      return process.stdout.write('x'.repeat(100_000))
    case 'api2':
      stayAlive()
      return ready({ api: 2 })
    case 'other-address':
      stayAlive()
      return ready({ ready: '127.0.0.1:1' })
    case 'exit':
      return fail('something is wrong')
    case 'locked-twice':
      return n <= 2 ? fail('the data directory is in use') : ready()
    case 'port-taken':
      return port === '20001' ? fail('listen tcp 127.0.0.1:20001: bind: address already in use') : ready()
    case 'crash-later':
      ready()
      return setTimeout(() => fail('boom'), 50)
  }
}
