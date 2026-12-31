import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { lacking, programsIn } from '../scripts/universal.ts'

test('every program in the app for both chips is found by what it is, and one that lacks a chip is named', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-universal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'Resources', 'git'), { recursive: true })
  writeFileSync(join(dir, 'app'), Buffer.from('cafebabe00000002', 'hex'))
  writeFileSync(join(dir, 'Resources', 'git', 'git-remote-http'), Buffer.from('cffaedfe07000001', 'hex'))
  writeFileSync(join(dir, 'Resources', 'LICENSE'), 'words')
  writeFileSync(join(dir, 'Resources', 'empty'), '')
  const programs = programsIn(dir, (file) => (file.endsWith('app') ? ['x86_64', 'arm64'] : ['x86_64']))
  assert.deepEqual(programs.map((p) => p.file), ['app', join('Resources', 'git', 'git-remote-http')])
  assert.deepEqual(lacking(programs), [`${join('Resources', 'git', 'git-remote-http')} is not for arm64`])
})
