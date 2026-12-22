import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classify, enginePath, fileName } from '../src/main/navigation.ts'

const origin = 'http://127.0.0.1:23456'

test('the engine\'s own origin stays in the app', () => {
  for (const url of [`${origin}/`, `${origin}/spaces/a/page?x=1#h`, `${origin}/app/enter?ticket=t`])
    assert.equal(classify(url, origin), 'inside', url)
})

test('other web and mail addresses go to the system', () => {
  for (const url of [
    'https://example.org/',
    'http://127.0.0.1:23457/',
    'http://localhost:23456/',
    'https://127.0.0.1:23456/',
    'http://127.0.0.1.example.org:23456/',
    'mailto:a@example.org',
  ])
    assert.equal(classify(url, origin), 'external', url)
})

test('everything else is dropped', () => {
  for (const url of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,x',
    `blob:${origin}/1234`,
    'petalbook-local://app/',
    'ssh://host/x',
    'smb://host/x',
    'not an address',
    '',
    `http://user:pw@127.0.0.1:23456/`,
    'https://user@example.org/',
  ])
    assert.equal(classify(url, origin), 'drop', url)
})

test('with no engine nothing is inside', () => {
  assert.equal(classify(`${origin}/`, null), 'external')
})

test('a path of this place', () => {
  assert.equal(enginePath('/spaces/a?x=1#h', origin), `${origin}/spaces/a?x=1#h`)
  for (const bad of ['//example.org', '/\\example.org', 'spaces', 'https://example.org', '/a\nb', '/a\u0000', '', '/' + 'a'.repeat(2048)])
    assert.equal(enginePath(bad, origin), null, JSON.stringify(bad))
})

test('the name of a file of a space shown as a page, and null for every other address', () => {
  assert.equal(fileName(`${origin}/api/spaces/a/files/assets/x/notes-0a1b2c3d.txt`, origin), 'notes-0a1b2c3d.txt')
  assert.equal(fileName(`${origin}/api/spaces/a/files/%E7%AC%94%E8%AE%B0.txt?x=1`, origin), '笔记.txt')
  assert.equal(fileName(`${origin}/api/spaces/a/files/%ZZ.txt`, origin), '%ZZ.txt')
  for (const other of [`${origin}/s/a/p/b`, `${origin}/api/spaces/a/files/`, 'https://example.org/api/spaces/a/files/x.txt', 'about:blank', ''])
    assert.equal(fileName(other, origin), null, other)
  assert.equal(fileName(`${origin}/api/spaces/a/files/x.txt`, null), null)
})
