// Draws build/icon.svg (Core's mark) into the PNGs the packager takes:
// icon.png for Windows and Linux, icon-mac.png with Apple's margin.
//   npm run icons
const { app, BrowserWindow } = require('electron')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const build = join(__dirname, '..', 'build')
const profile = mkdtempSync(join(tmpdir(), 'pb-icons-'))
app.setPath('userData', profile)

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false })
  await window.loadURL('about:blank')
  const svg = `data:image/svg+xml;base64,${readFileSync(join(build, 'icon.svg')).toString('base64')}`
  for (const [name, margin] of [
    ['icon.png', 0],
    ['icon-mac.png', 100],
  ]) {
    const png = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => {
        const canvas = Object.assign(document.createElement('canvas'), { width: 1024, height: 1024 })
        canvas.getContext('2d').drawImage(image, ${margin}, ${margin}, ${1024 - 2 * margin}, ${1024 - 2 * margin})
        resolve(canvas.toDataURL('image/png'))
      }
      image.onerror = reject
      image.width = image.height = 1024
      image.src = ${JSON.stringify(svg)}
    })`)
    writeFileSync(join(build, name), Buffer.from(png.split(',')[1], 'base64'))
  }
  app.quit()
})
app.on('quit', () => rmSync(profile, { recursive: true, force: true }))
