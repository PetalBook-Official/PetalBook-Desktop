import assert from 'node:assert/strict'
import { posix, win32 } from 'node:path'
import { test } from 'node:test'
import { engineArgs, engineEnv, enginePaths, shippedGit, systemGit } from '../src/main/engineEnv.ts'

const none = { program: '/usr/bin/git', path: [], env: {} }

test('arguments: the data root, the loopback port, git, app launch', () => {
  assert.deepEqual(engineArgs('/data', 23456, '/g/git'), [
    'serve', '--data', '/data', '--listen', '127.0.0.1:23456', '--git', '/g/git', '--app-launch',
  ])
})

test("the caller's PETALBOOK_* and GIT_* and the rest of its environment never pass", () => {
  const env = engineEnv('linux', { PATH: '/usr/bin', HOME: '/h', PETALBOOK_SPACE: '/x', GIT_DIR: '/y', ELECTRON_RUN_AS_NODE: '1', LD_PRELOAD: 'z', https_proxy: 'p' }, 'zh', none)
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/h', https_proxy: 'p', PETALBOOK_LANG: 'zh-CN', PETALBOOK_LOCK_WAIT: '15s' })
  assert.equal(engineEnv('linux', {}, 'en', none)['PETALBOOK_LANG'], 'en-US')
})

test('macOS: the folder of the shipped git comes first in PATH', () => {
  const git = shippedGit('darwin', 'arm64', '/R/git', posix)
  assert.equal(git.program, '/R/git/libexec/git-core/git')
  assert.equal(engineEnv('darwin', { PATH: '/usr/bin:/bin' }, 'en', git)['PATH'], '/R/git/libexec/git-core:/usr/bin:/bin')
})

test('Windows: names in capitals, HOME from USERPROFILE, a PATH of our own, the CA bundle', () => {
  const git = shippedGit('win32', 'x64', 'C:\\R\\git', win32)
  assert.equal(git.program, 'C:\\R\\git\\ucrt64\\bin\\git.exe')
  const env = engineEnv('win32', { Path: 'C:\\evil', SystemRoot: 'C:\\Windows', UserProfile: 'C:\\Users\\a', Temp: 'C:\\t', GIT_SSL_CAINFO: 'mine' }, 'en', git)
  assert.equal(env['PATH'], 'C:\\R\\git\\ucrt64\\bin;C:\\R\\git\\usr\\bin;C:\\Windows\\System32')
  assert.equal(env['SYSTEMROOT'], 'C:\\Windows')
  assert.equal(env['HOME'], 'C:\\Users\\a')
  assert.equal(env['TEMP'], 'C:\\t')
  assert.equal(env['GIT_SSL_CAINFO'], 'C:\\R\\git\\ucrt64\\etc\\ssl\\certs\\ca-bundle.crt')
  assert.equal(Object.keys(env).some((k) => k !== k.toUpperCase()), false)
  assert.equal(shippedGit('win32', 'arm64', 'C:\\g', win32).program, 'C:\\g\\clangarm64\\bin\\git.exe')
})

test("Linux: the system's git from PATH, as an absolute path; none is null", () => {
  const found = systemGit({ PATH: 'relative:/a:/b' }, (p) => p === '/b/git')
  assert.equal(found?.program, '/b/git')
  assert.equal(systemGit({ PATH: '/a' }, () => false), null)
  assert.equal(systemGit({ PATH: 'relative' }, () => true), null)
})

test('where the engine and git are, packaged and not', () => {
  assert.deepEqual(enginePaths({ packaged: true, resources: '/A/Resources', appRoot: '/x', platform: 'darwin', arch: 'arm64', path: posix }), {
    engine: '/A/Resources/engine/petalbook-engine',
    git: '/A/Resources/git',
  })
  assert.deepEqual(enginePaths({ packaged: false, resources: '/x', appRoot: '/repo', platform: 'win32', arch: 'x64', path: posix }), {
    engine: '/repo/vendor-bin/win-x64/engine/petalbook-engine.exe',
    git: '/repo/vendor-bin/win-x64/git',
  })
})
