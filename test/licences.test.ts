import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { readPins } from '../scripts/pins.ts'

test('the notice names the git that is pinned', () => {
  const notice = readFileSync(new URL('../licences/NOTICE.md', import.meta.url), 'utf8')
  const { git } = readPins()
  for (const text of [git.dugiteNative, git.git, ...git.source]) assert.ok(notice.includes(text), text)
})
