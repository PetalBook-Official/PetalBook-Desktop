import assert from 'node:assert/strict'
import { test } from 'node:test'
import { quit, trial } from './helpers.ts'

// The system language is taken from the environment on Linux only.
test('a Chinese system gets Chinese menus and pages', { skip: process.platform !== 'linux' }, async (t) => {
  const app = trial()
  t.after(app.clean)
  const run = await app.launch({ LANG: 'zh_CN.UTF-8', LANGUAGE: 'zh_CN', LC_ALL: 'zh_CN.UTF-8' })
  const menus = await run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map((i) => i.label))
  assert.deepEqual(menus, ['文件', '编辑', '显示', '前往', '窗口', '帮助'])
  assert.equal(await run.page.evaluate(() => navigator.language), 'zh-CN')
})

test('a system in Taiwan or Hong Kong gets Traditional Chinese ones', { skip: process.platform !== 'linux' }, async (t) => {
  for (const locale of ['zh_TW', 'zh_HK']) {
    const app = trial()
    t.after(app.clean)
    const run = await app.launch({ LANG: `${locale}.UTF-8`, LANGUAGE: locale, LC_ALL: `${locale}.UTF-8` })
    const menus = await run.electron.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map((i) => i.label))
    assert.deepEqual(menus, ['檔案', '編輯', '檢視', '前往', '視窗', '說明'], locale)
    assert.equal(await run.page.evaluate(() => navigator.language), 'zh-TW', locale)
    await quit(run)
  }
})
