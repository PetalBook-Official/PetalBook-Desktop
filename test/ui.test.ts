import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { MenuItemConstructorOptions } from 'electron'
import { cleanFileName } from '../src/main/downloadName.ts'
import { contextTemplate, jumpTasks, menuTemplate, type MenuActions, settingsWork } from '../src/main/menu.ts'
import { isDocument } from '../src/main/navigation.ts'
import { closeWindows, staysWithoutWindow } from '../src/main/closing.ts'
import { buildReport, redact } from '../src/main/report.ts'
import { pickLanguage, strings } from '../src/main/strings.ts'
import { Typing, typingTimes } from '../src/main/typing.ts'
import { ManualClock } from './clock.ts'

test('the language follows the first Chinese or English system language', () => {
  assert.equal(pickLanguage(['zh-CN', 'en-US']), 'zh')
  assert.equal(pickLanguage(['zh-Hant-TW']), 'zh')
  assert.equal(pickLanguage(['en-GB', 'zh-CN']), 'en')
  assert.equal(pickLanguage(['fr-FR', 'zh-Hans-CN']), 'zh')
  assert.equal(pickLanguage(['fr-FR']), 'en')
  assert.equal(pickLanguage([]), 'en')
})

test('both tables have the same keys and no empty string', () => {
  assert.deepEqual(Object.keys(strings.zh).sort(), Object.keys(strings.en).sort())
  for (const table of Object.values(strings)) for (const [key, value] of Object.entries(table)) assert.notEqual(value, '', key)
})

// What a person reads when the app starts or stops.
test('the start screen and the view of a stop speak of no engine and trail no dots', () => {
  const keys = ['startingLine', 'errorTitle', 'crashTitle', 'crashBody', 'restart', 'restarting', 'copyReport', 'copied', 'quitButton', 'findClose'] as const
  for (const table of Object.values(strings)) for (const key of keys) assert.doesNotMatch(table[key] ?? 'engine', /engine|引擎|…|\.\.\./i, key)
})

const actions = new Proxy({}, { get: () => () => {} }) as MenuActions

// What Electron gives a role when no accelerator is named.
const roleKeys: Record<string, string> = {
  quit: 'CmdOrCtrl+Q', close: 'CmdOrCtrl+W', undo: 'CmdOrCtrl+Z', redo: 'Shift+CmdOrCtrl+Z', cut: 'CmdOrCtrl+X', copy: 'CmdOrCtrl+C',
  paste: 'CmdOrCtrl+V', pasteandmatchstyle: 'Shift+CmdOrCtrl+V', selectall: 'CmdOrCtrl+A', reload: 'CmdOrCtrl+R', zoomin: 'CmdOrCtrl+Plus',
  zoomout: 'CmdOrCtrl+-', resetzoom: 'CmdOrCtrl+0', minimize: 'CmdOrCtrl+M', hide: 'Cmd+H', hideothers: 'Cmd+Alt+H', toggledevtools: 'Alt+Cmd+I',
}
const flat = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
  items.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? flat(i.submenu) : [])])
const normal = (k: string) => k.replace(/CmdOrCtrl|Cmd|Command|Control|Ctrl/g, 'Mod').split('+').sort().join('+').toLowerCase()

test("no menu shortcut takes a key the page uses", () => {
  // Undo and redo are the same action in the page.
  const pageKeys = ['Mod+K', 'Mod+B', 'Mod+I', 'Mod+E', 'Mod+S', 'Mod+Shift+S', 'Mod+Shift+7', 'Mod+Shift+8', 'Mod+Shift+9', 'Mod+Shift+Up',
    'Mod+Shift+Down', 'Mod+/', 'Alt+Shift+N'].map(normal)
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const keys = flat(menuTemplate(platform, strings.en, actions, true))
      .map((i) => i.accelerator ?? (i.role ? roleKeys[i.role.toLowerCase()] : undefined))
      .filter((k): k is string => k !== undefined)
      .map(normal)
    assert.deepEqual(keys.filter((k) => pageKeys.includes(k)), [], platform)
    assert.deepEqual(keys.filter((k, i) => keys.indexOf(k) !== i), [], `twice on ${platform}`)
  }
})

test('every item has a label in the language; developer tools only when not packaged', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    for (const item of flat(menuTemplate(platform, strings.zh, actions, false))) {
      if (item.type !== 'separator') assert.ok(item.label, `${platform} ${item.role}`)
      assert.notEqual(item.role, 'toggleDevTools')
    }
  }
  assert.ok(flat(menuTemplate('linux', strings.en, actions, true)).some((i) => i.role === 'toggleDevTools'))
})

test('Settings is in the app’s menu on macOS, else under File, with the comma', () => {
  for (const [platform, menu] of [['darwin', 'PetalBook'], ['win32', strings.en.file], ['linux', strings.en.file]] as const) {
    const at = menuTemplate(platform, strings.en, actions, false).filter((m) => flat([m]).some((i) => i.label === strings.en.settings))
    assert.deepEqual(at.map((m) => m.label), [menu], platform)
    assert.equal(flat(at).find((i) => i.label === strings.en.settings)?.accelerator, 'CmdOrCtrl+,')
  }
})

// The sign-in page, a card over the page and a start have no settings to open.
test('Settings is off while the page that is shown cannot open them', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const)
    assert.equal(flat(menuTemplate(platform, strings.en, actions, false)).find((i) => i.id === 'settings')?.enabled, false, platform)
  const shown = { window: true, covered: false, listens: true, opens: false }
  assert.equal(settingsWork(shown), true)
  assert.equal(settingsWork({ ...shown, listens: false }), false)
  assert.equal(settingsWork({ ...shown, covered: true }), false)
  // macOS, with every window closed: one is made for them, unless it would ask to sign in.
  assert.equal(settingsWork({ window: false, covered: false, listens: false, opens: true }), true)
  assert.equal(settingsWork({ window: false, covered: false, listens: false, opens: false }), false)
})

test('only macOS goes on without a window, but for a run from the sources that is told otherwise', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const usual = platform === 'darwin'
    for (const packaged of [true, false]) assert.equal(staysWithoutWindow(platform, { packaged, told: '' }), usual, platform)
    for (const told of ['stay', 'quit']) {
      assert.equal(staysWithoutWindow(platform, { packaged: true, told }), usual, platform)
      assert.equal(staysWithoutWindow(platform, { packaged: false, told }), told === 'stay', platform)
    }
  }
})

// Dots say that the item asks for more before anything happens.
test('only the items that ask for more end with dots', () => {
  const asking = ['settings', 'saveFile', 'print', 'find', 'updateCheck'] as const
  for (const s of Object.values(strings)) {
    const all = (['darwin', 'win32', 'linux'] as const).flatMap((p) => flat(menuTemplate(p, s, actions, true))).map((i) => i.label ?? '')
    assert.deepEqual([...new Set(all.filter((l) => /…|\.\.\./.test(l)))].sort(), asking.map((k) => s[k]).sort())
  }
})

test('Print… is under File with its key, off until a document page is shown', () => {
  let prints = 0
  const own = { print: () => void prints++ } as unknown as MenuActions
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const file = menuTemplate(platform, strings.en, own, false).find((m) => m.label === strings.en.file)!
    const item = flat([file]).find((i) => i.id === 'print')!
    assert.deepEqual([item.label, item.accelerator, item.enabled], ['Print…', 'CmdOrCtrl+P', false], platform)
    ;(item.click as () => void)()
  }
  assert.equal(prints, 3)
  assert.equal(strings.zh.print, '打印…')
})

// A page of notes may be printed; what the web does not let leave, its print styles keep off the paper.
test('only a document page is printed', () => {
  const origin = 'http://127.0.0.1:1234'
  for (const path of ['/s/S/p/P', '/s/S/p/P?x=1#h', '/s/S/p/P/print', '/o/acme/s/S/p/P', '/shared/S/P', '/l/abc'])
    assert.equal(isDocument(origin + path, origin), true, path)
  for (const path of ['/', '/s/S', '/s/S/search', '/s/S/p', '/settings/account', '/login', '/todos', '/shared', '/admin/p/x', '/api/spaces/S/files/a.pdf'])
    assert.equal(isDocument(origin + path, origin), false, path)
  assert.equal(isDocument('http://other.test/s/S/p/P', origin), false)
  assert.equal(isDocument(`${origin}/s/S/p/P`, null), false)
  assert.equal(isDocument('', origin), false)
})

// Not the role, which reloads the page also beneath what covers it.
test('Reload is the app’s own, with the key it has everywhere', () => {
  let reloads = 0
  const own = { reload: () => void reloads++ } as unknown as MenuActions
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const item = flat(menuTemplate(platform, strings.en, own, false)).find((i) => i.label === strings.en.reload)!
    assert.equal(item.role, undefined)
    assert.equal(item.accelerator, 'CmdOrCtrl+R')
    ;(item.click as () => void)()
  }
  assert.equal(reloads, 3)
})

// Plus stands on a key with =, and a keyboard's number block has keys of its
// own. On macOS those type the same characters, which are what counts there.
test('zoom has the plain = key too, and off macOS the keys of the number block', () => {
  const block = { 'CmdOrCtrl+numadd': 0.5, 'CmdOrCtrl+numsub': -0.5, 'CmdOrCtrl+num0': 0 }
  for (const [platform, more] of [['darwin', {}], ['win32', block], ['linux', block]] as const) {
    const steps: number[] = []
    const own = { zoom: (step: number) => void steps.push(step) } as unknown as MenuActions
    const items = flat(menuTemplate(platform, strings.en, own, false))
    const wanted = { 'CmdOrCtrl+Plus': 0.5, 'CmdOrCtrl+=': 0.5, 'CmdOrCtrl+-': -0.5, 'CmdOrCtrl+0': 0, ...more }
    for (const key of Object.keys(wanted)) (items.find((i) => i.accelerator === key)?.click as (() => void) | undefined)?.()
    assert.deepEqual(steps, Object.values(wanted), platform)
    // The menu names each command once.
    const labels = [strings.en.actualSize, strings.en.zoomIn, strings.en.zoomOut]
    assert.deepEqual(items.filter((i) => i.visible !== false && labels.includes(i.label ?? '')).map((i) => i.label), labels, platform)
  }
})

function fakeWindow(closesAfter: number) {
  let tries = 0
  let destroyed = false
  return {
    isDestroyed: () => destroyed,
    mayGo: async () => true,
    close: () => void (++tries >= closesAfter && (destroyed = true)),
    destroy: () => void (destroyed = true),
    tries: () => tries,
  }
}

async function drive(clock: ManualClock, promise: Promise<boolean>): Promise<boolean> {
  let result: boolean | undefined
  void promise.then((r) => (result = r))
  for (let i = 0; i < 200 && result === undefined; i++) {
    await new Promise((r) => setImmediate(r))
    clock.advance(100)
  }
  assert.notEqual(result, undefined)
  return result as boolean
}

test('a window is asked to close again until the page lets it', async () => {
  const clock = new ManualClock()
  const window = fakeWindow(22)
  assert.equal(await drive(clock, closeWindows([window], { ask: async () => assert.fail('asked'), clock })), true)
  assert.equal(window.tries(), 22)
})

test('a window that still refuses after 5 s is asked about', async () => {
  for (const [answer, closed] of [['keep', false], ['quit', true]] as const) {
    const clock = new ManualClock()
    const window = fakeWindow(Infinity)
    let asked = 0
    const result = await drive(clock, closeWindows([window], { ask: async () => (asked++, answer), clock }))
    assert.equal(result, closed)
    assert.equal(asked, 1)
    assert.equal(window.tries(), 50)
    assert.equal(window.isDestroyed(), closed)
  }
})

test('the end of the session shortens the wait, asks nobody and answers an open question', async () => {
  const hurry = new AbortController()
  const clock = new ManualClock()
  const window = fakeWindow(Infinity)
  let asked = 0
  const closing = closeWindows([window], { ask: () => (asked++, setImmediate(() => hurry.abort()), new Promise(() => {})), clock, hurry: hurry.signal })
  assert.equal(await drive(clock, closing), true)
  assert.deepEqual([asked, window.isDestroyed()], [1, true])

  const other = fakeWindow(Infinity)
  assert.equal(await drive(clock, closeWindows([other], { ask: async () => assert.fail('asked'), clock, hurry: hurry.signal })), true)
  assert.equal(other.tries(), 30)
})

// A page that answers only from a time on, and then refuses for a while.
function fakePage(clock: ManualClock, busyFor: number, refusesFor: number) {
  let now = 0
  let destroyed = false
  let closed = 0
  const wait = (ms: number) => new Promise<void>((resolve) => clock.setTimeout(resolve, ms))
  const tick = () => clock.setTimeout(() => ((now += 100), tick()), 100)
  tick()
  return {
    isDestroyed: () => destroyed,
    mayGo: async () => {
      if (now < busyFor) await wait(busyFor - now)
      return now >= busyFor + refusesFor
    },
    close: () => void (closed++, (destroyed = true)),
    destroy: () => void (destroyed = true),
    closed: () => closed,
    now: () => now,
  }
}

test('a busy page is waited for, and never closed before it has answered', async () => {
  for (const busy of [0, 400, 1_500, 4_000]) {
    const clock = new ManualClock()
    // It sends its text once it can, within what a page has for that.
    const page = fakePage(clock, busy, 2_000)
    assert.equal(await drive(clock, closeWindows([page], { ask: async () => assert.fail('asked'), clock })), true)
    assert.equal(page.closed(), 1)
    assert.ok(page.now() >= busy + 2_000 && page.now() <= busy + 2_300, `${page.now()} ms`)
  }
})

test('a page that never answers is asked about after 5 s, and what it says later changes nothing', async () => {
  const clock = new ManualClock()
  const page = fakePage(clock, 6_000, 0)
  let asked = 0
  assert.equal(await drive(clock, closeWindows([page], { ask: async () => (asked++, 'keep'), clock })), false)
  assert.ok(page.now() >= 4_900 && page.now() <= 5_200, `${page.now()} ms`)
  for (let i = 0; i < 30; i++) {
    clock.advance(100)
    await new Promise((r) => setImmediate(r))
  }
  assert.deepEqual([asked, page.closed(), page.isDestroyed()], [1, 0, false])
})

test('with no engine a page that refuses is asked about at once, but a busy one is heard first', async () => {
  const clock = new ManualClock()
  const page = fakePage(clock, 1_000, 0)
  assert.equal(await drive(clock, closeWindows([page], { ask: async () => assert.fail('asked'), clock, deadline: 100 })), true)
  assert.equal(page.closed(), 1)
  const refusing = fakePage(clock, 0, Infinity)
  const start = refusing.now()
  assert.equal(await drive(clock, closeWindows([refusing], { ask: async () => 'quit', clock, deadline: 100 })), true)
  assert.ok(refusing.now() - start <= 300)
})

test('at the end of the session a busy page has 3 s', async () => {
  const hurry = new AbortController()
  hurry.abort()
  const clock = new ManualClock()
  const page = fakePage(clock, Infinity, 0)
  assert.equal(await drive(clock, closeWindows([page], { ask: async () => assert.fail('asked'), clock, hurry: hurry.signal })), true)
  assert.ok(page.now() >= 2_900 && page.now() <= 3_200, `${page.now()} ms`)
  assert.deepEqual([page.closed(), page.isDestroyed()], [0, true])
})

test('Zoom is in the Window menu on macOS only, where it does something', () => {
  const zoom = (platform: NodeJS.Platform) => flat(menuTemplate(platform, strings.en, actions, false)).some((i) => i.role === 'zoom')
  assert.deepEqual([zoom('darwin'), zoom('win32'), zoom('linux')], [true, false, false])
})

test('the Linux icon comes in sizes the icon themes have', () => {
  const { linux } = JSON.parse(readFileSync(new URL('../electron-builder.json', import.meta.url), 'utf8')) as { linux: { icon: string } }
  const dir = new URL(`../${linux.icon}/`, import.meta.url)
  const sizes = readdirSync(dir).map((name) => {
    const png = readFileSync(new URL(name, dir))
    assert.equal(name, `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}.png`)
    return png.readUInt32BE(16)
  })
  assert.deepEqual(sizes.sort((a, b) => a - b), [16, 24, 32, 48, 64, 128, 256, 512])
})

test('a download name cannot leave its folder or be refused by a system', () => {
  assert.equal(cleanFileName('notes.zip'), 'notes.zip')
  assert.equal(cleanFileName('我的笔记.md'), '我的笔记.md')
  assert.equal(cleanFileName('../../etc/passwd'), '_.._etc_passwd')
  assert.equal(cleanFileName('a<b>:c"d|e?f*g\u0001.txt'), 'a_b__c_d_e_f_g_.txt')
  assert.equal(cleanFileName('...'), 'download')
  assert.equal(cleanFileName('CON.txt'), '_CON.txt')
  assert.equal(cleanFileName('name. '), 'name')
  const long = cleanFileName(`${'长'.repeat(300)}.tar.gz`)
  assert.ok(Buffer.byteLength(long) <= 240 && long.endsWith('.gz'))
  // Characters that turn the direction of text could make an .exe read as a .pdf.
  for (const code of [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
    assert.equal(cleanFileName(`a${String.fromCharCode(code)}b.txt`), 'a_b.txt', code.toString(16))
  }
})

test('a report holds no data path, home, page name, query or token', () => {
  const places = { root: '/home/ada/.local/share/petalbook', home: '/home/ada' }
  const line = redact(
    'level=ERROR msg="write failed" path="Inbox/Secret plan.md" err="open /home/ada/.local/share/petalbook/spaces/a/Inbox/Secret plan.md: denied" url=/app/enter?ticket=abc x=/home/ada/Documents token=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    places,
  )
  for (const secret of ['Secret', 'plan', '/home/ada', 'ticket=abc', 'AAAAAAAAAA']) assert.equal(line.includes(secret), false, `${secret} in ${line}`)
  assert.ok(line.includes('write failed'))
  const windows = redact('open C:\\\\Users\\\\Ada\\\\AppData\\\\Roaming\\\\PetalBook\\\\local.db', { root: 'C:\\Users\\Ada\\AppData\\Roaming\\PetalBook', home: 'C:\\Users\\Ada' })
  assert.equal(windows.includes('Ada'), false, windows)
  const report = buildReport({ app: '0.1.0', engine: 'v0.2.0', electron: '45', system: 'linux 7 x64', state: 'crashed', reason: 'signal SIGKILL', lines: ['in /home/ada/x'], places })
  assert.ok(report.includes('PetalBook 0.1.0') && report.includes('SIGKILL') && !report.includes('/home/ada'))
})

test('a report leaves out every value it does not know to be harmless', () => {
  const places = { root: '/home/ada/.local/share/petalbook', home: '/home/ada' }
  const lines: [string, string][] = [
    ['level=WARN msg="could not rename page file" from=Old.md stem="My divorce plan" error="rename Old.md My divorce plan.md: file exists"', 'level=WARN msg="could not rename page file" from=<redacted> stem=<redacted> error="rename <redacted>: file exists"'],
    ['level=WARN msg=x "some new key"="My divorce plan" status=500', 'level=WARN msg=x "some new key"=<redacted> status=500'],
    ['level=ERROR msg=x error="mkdirat My divorce plan: permission denied"', 'level=ERROR msg=x error="mkdirat <redacted>: permission denied"'],
    ['level=ERROR msg=x error="page \\"My: divorce\\" is gone: not found"', 'level=ERROR msg=x error="page <redacted>: not found"'],
    ['level=ERROR msg=x error="open Plan: divorce.md: denied"', 'level=ERROR msg=x error="open <redacted>: denied"'],
    ['error: open /home/ada/My divorce/x: permission denied', 'error <redacted>: permission denied'],
    ['error: the data directory is in use: /home/ada/.local/share/petalbook is in use by process 12; stop it first', 'error: the data directory is in use: <data> is in use by process 12; stop it first'],
    ['level=ERROR msg=x error="read /home/ada/.local/share/petalbook-old/x: denied"', 'level=ERROR msg=x error="read <redacted>: denied"'],
    ['error: listen tcp 127.0.0.1:20001: bind: address already in use', 'error: listen tcp 127.0.0.1:20001: bind: address already in use'],
    ['the engine stopped: signal SIGKILL', 'the engine stopped: signal SIGKILL'],
    ['level=ERROR msg=x error="database is locked (5)" ms=12', 'level=ERROR msg=x error="database is locked (5)" ms=12'],
  ]
  for (const [line, expected] of lines) assert.equal(redact(line, places), expected)
})

test('what interrupts typing waits for a pause, but not for ever', async () => {
  const clock = new ManualClock()
  const typing = new Typing(clock)
  let shown = false
  // Nobody types: at once.
  await typing.paused()
  typing.key()
  void typing.paused().then(() => (shown = true))
  const pass = async (ms: number) => (clock.advance(ms), await new Promise((r) => setImmediate(r)))
  for (let i = 0; i < 5; i++) {
    await pass(typingTimes.pause - 1)
    typing.key()
  }
  assert.equal(shown, false)
  await pass(typingTimes.pause)
  assert.equal(shown, true)

  shown = false
  typing.key()
  void typing.paused().then(() => (shown = true))
  for (let waited = 0; waited < typingTimes.limit; waited += 500) {
    assert.equal(shown, false, `after ${waited} ms`)
    await pass(500)
    typing.key()
  }
  assert.equal(shown, true)
})

test('the installer: words for both languages, and its copy goes with the app', () => {
  const { nsis } = JSON.parse(readFileSync(new URL('../electron-builder.json', import.meta.url), 'utf8')) as { nsis: { installerLanguages: string[] } }
  assert.deepEqual(nsis.installerLanguages, ['en_US', 'zh_CN'])
  const script = readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8')
  for (const language of [1033, 2052]) assert.match(script, new RegExp(`LangString keptPages ${language} `))
  // Not when a new version replaces the app, which may have to come back from it.
  assert.match(script, /macro customUnInstall\n\s*\$\{ifNot\} \$\{isUpdated\}/)
  // The copy, its folder once it is empty and what was downloaded of new versions;
  // nothing else of the person's. And the app's word to the installer.
  assert.deepEqual(script.split('\n').map((line) => line.trim()).filter((line) => /delete|rmdir/i.test(line) && !/^(;|LangString)/.test(line)), [
    'Delete "$EXEDIR\\start"',
    'Delete "$LOCALAPPDATA\\${APP_INSTALLER_STORE_FILE}"',
    'RMDir "$LOCALAPPDATA\\petalbook-desktop-updater"',
    'RMDir /r "$LOCALAPPDATA\\${PRODUCT_FILENAME}\\updates"',
  ])
  const bmp = readFileSync(new URL('../build/installerSidebar.bmp', import.meta.url))
  assert.deepEqual([bmp.toString('latin1', 0, 2), bmp.readInt32LE(18), bmp.readInt32LE(22), bmp.readUInt16LE(28)], ['BM', 164, 314, 24])
})

test('New Window is the first item of File, with the usual key', () => {
  let asked = 0
  const own = { newWindow: () => void asked++ } as unknown as MenuActions
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const file = menuTemplate(platform, strings.en, own, false).find((i) => i.label === strings.en.file)!
    const [first] = file.submenu as MenuItemConstructorOptions[]
    assert.deepEqual([first!.label, first!.accelerator], ['New Window', 'CmdOrCtrl+N'])
    ;(first!.click as () => void)()
  }
  assert.equal(asked, 3)
})

test('the menu of the other button: a new window for a link of the app, nothing where there is nothing', () => {
  const nothing = { link: false, file: false, editable: false, selection: false, suggestions: [] }
  const none = { openLink: () => {}, saveFile: () => {}, replace: () => {} }
  assert.equal(contextTemplate(strings.en, nothing, none), null)
  const labels = (on: Partial<typeof nothing>) => contextTemplate(strings.en, { ...nothing, ...on }, none)!.map((i) => i.label)
  assert.equal(labels({ link: true })[0], 'Open in New Window')
  assert.equal(labels({ selection: true }).includes('Open in New Window'), false)
})

test('the jump list asks the running app for a new window', () => {
  assert.equal(jumpTasks('C:\\PetalBook.exe', [], strings.en)[0]!.arguments, '--new-window')
  assert.equal(jumpTasks('electron.exe', ['C:\\a b'], strings.zh)[0]!.arguments, '"C:\\a b" --new-window')
})

test('the Linux package offers a new window on its launcher', () => {
  const read = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'))
  const release = read('electron-builder.json')
  const dev = read('electron-builder.dev.json')
  for (const [config, product, program] of [[release, release.productName, release.linux.executableName], [dev, dev.productName, dev.linux.executableName]]) {
    const { entry, desktopActions } = config.deb.desktop
    assert.equal(entry.Actions, 'new-window;')
    const exec = desktopActions['new-window'].Exec.replaceAll('"', '')
    assert.equal(exec, `/opt/${product}/${program} --new-window`)
  }
})
