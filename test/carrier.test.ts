import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerHeaders, fileFor, fileHeaders, httpOnly, isApi, makesSession, mayCall, route, untilTheEnd } from '../src/main/carrierRules.ts'
import { Requests } from '../src/main/requests.ts'

const origin = 'http://petalbook.example:8090'

test('where a request goes', () => {
  const at = (path: string) => route(`${origin}${path}`, origin)
  for (const path of ['/api', '/api/', '/api/session', '/api/x?next=/device/api']) assert.equal(at(path), 'server', path)
  for (const path of ['/device/api', '/device/api/x']) assert.equal(at(path), 'device', path)
  // The address is normalised before it is judged.
  for (const path of ['/', '/apix', '//api/session', '/api/../x', '/api/%2e%2e/x', '/device', '/s/a/api/x', '/%61pi/x']) assert.equal(at(path), 'file', path)
  for (const url of ['http://petalbook.example/api', 'http://petalbook.example:8091/', 'http://other.example:8090/api/session'])
    assert.equal(route(url, origin), 'foreign', url)
})

test('the app’s own addresses are closed to the page, however they are written', () => {
  const at = (path: string) => route(`${origin}${path}`, origin)
  for (const path of [
    '/api/app', '/api/app/', '/api/app/signin', '/api/app/session?x=1', '/oauth', '/oauth/token', '/oauth/revoke', '/oauth/authorize',
    '/API/App/session', '/%61pi/app/session', '/api/%61pp/session', '/api//app/session', '//api/app/session', '/api/./app/session', '/api/x/../app/session',
    '/api%2fapp/session', '/api/x%2f..%2fapp/session', '/api%5capp/session', '/OAuth/token', '//oauth/token', '/%6fauth/token', '/api/%', '/api/x%2f..',
  ]) assert.equal(at(path), 'closed', path)
  for (const path of ['/api/apps', '/api/application/x', '/api/spaces/app', '/api/oauth/x', '/api/files/a%20b']) assert.equal(at(path), 'server', path)
  for (const path of ['/s/app', '/oauthx', '/%']) assert.equal(at(path), 'file', path)
})

test('what makes a session, and one that is gone when the app ends', () => {
  assert.equal(makesSession('POST', `${origin}/api/login?x`), true)
  assert.equal(makesSession('GET', `${origin}/api/login`), false)
  assert.equal(makesSession('POST', `${origin}/api/logout`), false)
  assert.equal(untilTheEnd('a=max-age=1; Path=/; Max-Age=60; expires=Thu, 01 Jan 2030 00:00:00 GMT; HttpOnly'), 'a=max-age=1; Path=/; HttpOnly')
})

test('which file of the interface answers, and no path outside it', () => {
  const files = new Set(['index.html', 'assets/app.js', 'theme-init.js', 'favicon.svg'])
  const of = (path: string) => fileFor(path, files)
  assert.equal(of('/'), 'index.html')
  assert.equal(of('/assets/app.js'), 'assets/app.js')
  assert.equal(of('//assets/./app.js'), 'assets/app.js')
  assert.equal(of('/login'), 'index.html')
  for (const path of ['/s/x/p/y', '/s/notes.md', '/t/v1.2', '/f/a.b/c.d', '/p/a.b']) assert.equal(of(path), 'index.html', path)
  for (const path of ['/assets/old.js', '/assets', '/missing.js', '/a/b.png', '/oauth/authorize']) assert.equal(of(path), null, path)
  for (const path of ['/../etc/passwd', '/assets/..%2f..%2fetc/passwd', '/%2e%2e/x', '/a%5c..%5cb', '/a%00', '/%', 'index.html'])
    assert.equal(of(path), null, path)
})

test('the headers of the interface', () => {
  assert.match(fileHeaders('index.html')['content-security-policy']!, /^default-src 'self';.*frame-ancestors 'none'/)
  assert.equal(fileHeaders('index.html')['cache-control'], 'no-cache')
  assert.equal(fileHeaders('assets/app.js')['content-type'], 'text/javascript; charset=utf-8')
  assert.match(fileHeaders('assets/app.js')['cache-control']!, /immutable/)
  assert.equal(fileHeaders('LICENSE')['content-type'], 'application/octet-stream')
  for (const name of ['index.html', 'assets/app.js']) assert.equal(fileHeaders(name)['x-content-type-options'], 'nosniff')
})

test('an answer of the server is always a download', () => {
  const of = (given: Record<string, string>) => answerHeaders(new Headers(given))
  assert.equal(of({ 'content-type': 'text/html' }).get('content-disposition'), 'attachment')
  assert.equal(of({ 'content-disposition': 'inline; filename="a.pdf"' }).get('content-disposition'), 'attachment; filename="a.pdf"')
  assert.equal(of({ 'content-disposition': 'attachment; filename="a"' }).get('content-disposition'), 'attachment; filename="a"')
  assert.equal(of({ 'set-cookie': 'a=1' }).has('set-cookie'), false)
  assert.equal(of({ 'content-encoding': 'gzip', 'content-length': '3' }).has('content-length'), false)
  assert.equal(of({ 'content-length': '3' }).get('content-length'), '3')
})

test('a cookie of the server is hidden from the page', () => {
  assert.deepEqual(httpOnly({ 'Set-Cookie': ['a=1; Path=/', 'b=2; httponly; Path=/', 'c=HttpOnly'], 'x-y': ['z'] }), {
    'Set-Cookie': ['a=1; Path=/; HttpOnly', 'b=2; httponly; Path=/', 'c=HttpOnly; HttpOnly'],
    'x-y': ['z'],
  })
})

test('who may call the API, and which addresses are of it', () => {
  assert.equal(mayCall(undefined, origin), true)
  assert.equal(mayCall(origin, origin), true)
  assert.equal(mayCall('null', origin), false)
  assert.equal(mayCall('http://other.example', origin), false)
  assert.equal(isApi(`${origin}/api/x`), true)
  assert.equal(isApi(`${origin}/apix`), false)
  assert.equal(isApi(''), false)
})

test('the requests of the page are matched in order, and canceled ones told', () => {
  const requests = new Requests()
  const url = `${origin}/api/x`
  requests.began(1, 'GET', `${url}#a`, 'xhr')
  requests.began(2, 'GET', url, 'mainFrame')
  requests.began(3, 'POST', url, 'xhr')
  const first = requests.take('GET', url)!
  const second = requests.take('GET', url)!
  assert.deepEqual([first.type, second.type], ['xhr', 'mainFrame'])
  assert.equal(requests.take('GET', url), undefined)
  requests.ended(2, true)
  assert.deepEqual([first.signal.aborted, second.signal.aborted], [false, true])
  requests.ended(1, false)
  assert.equal(first.signal.aborted, false)
  // One canceled before it was taken is not left for the next one.
  requests.ended(3, true)
  assert.equal(requests.take('POST', url), undefined)
  assert.equal(requests.size, 0)
})
