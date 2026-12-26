import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { placeWeb } from '../scripts/web.ts'

test('the interface of a development build: the pinned one, or the folder that is named, at each start', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-web-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const [to, from] = [join(dir, 'web'), join(dir, 'dist')]
  const pinned = async () => {
    mkdirSync(to, { recursive: true })
    writeFileSync(join(to, 'index.html'), 'pinned')
    return 'pinned'
  }
  const page = () => readFileSync(join(to, 'index.html'), 'utf8')
  await placeWeb(to, undefined, pinned)
  assert.equal(page(), 'pinned')
  writeFileSync(join(to, 'old.js'), '')
  mkdirSync(join(from, 'assets'), { recursive: true })
  // Not built yet: what is there stays.
  await assert.rejects(placeWeb(to, from, pinned), /index\.html/)
  assert.equal(page(), 'pinned')
  for (const text of ['first', 'second']) {
    writeFileSync(join(from, 'index.html'), text)
    writeFileSync(join(from, 'assets', 'app.js'), text)
    await placeWeb(to, from, () => assert.fail('the pinned one was fetched'))
    assert.equal(page(), text)
    assert.equal(readFileSync(join(to, 'assets', 'app.js'), 'utf8'), text)
  }
  assert.equal(existsSync(join(to, 'old.js')), false)
  await placeWeb(to, '', pinned)
  assert.equal(page(), 'pinned')
})
