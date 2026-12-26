import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { accountArgs } from '../src/main/engineEnv.ts'
import { isInside, newFolder } from '../src/main/newFolder.ts'
import { proxyOf } from '../src/main/proxy.ts'
import { buildReport } from '../src/main/report.ts'

test('the way to the server as the engine takes it', () => {
  for (const [said, is] of [
    ['DIRECT', 'direct'],
    ['PROXY p.example:3128; DIRECT', 'http://p.example:3128'],
    ['HTTPS p.example:443', 'https://p.example:443'],
    ['SOCKS5 [::1]:1080;DIRECT', 'socks5h://[::1]:1080'],
    // Which the engine does not have, and then goes nowhere.
    ['SOCKS p.example:1080', 'socks4://p.example:1080'],
    ['', ''],
  ] as const) assert.equal(proxyOf(said), is, said)
})

test('the folder for the files is new, and never in the app’s own data', () => {
  const day = new Date(2026, 0, 5)
  const there = new Set([join('/a', 'PetalBook 2026-01-05'), join('/a', 'PetalBook 2026-01-05 (2)')])
  assert.equal(newFolder('/b', day, () => false), join('/b', 'PetalBook 2026-01-05'))
  assert.equal(newFolder('/a', day, (path) => there.has(path)), join('/a', 'PetalBook 2026-01-05 (3)'))
  for (const [folder, is] of [['/d', true], ['/d/account/x', true], ['/d/..x', true], ['/', false], ['/dx', false], ['/e', false]] as const) assert.equal(isInside(folder, '/d'), is, folder)
})

test('the engine of the account waits for the one of an earlier run, and is in the report without names', () => {
  assert.deepEqual(accountArgs('/d/account'), ['account', '--dir', '/d/account', '--listen', '127.0.0.1:0', '--app-launch', '--lock-wait', '15s'])
  const report = buildReport({
    app: '1', engine: 'v1', electron: '1', system: 'x', state: 'ready', reason: '', lines: [],
    account: { state: 'stopped', lines: ['level=WARN msg="could not read" space=Diary error="open /home/a/d/account/My plan.md: no such file"'] },
    places: { root: '/home/a/d', home: '/home/a' },
  })
  assert.match(report, /Account: stopped\n.*could not read/)
  assert.doesNotMatch(report, /Diary|My plan/)
})
