// Draws build/icon.svg (Core's mark) into the PNGs the packager takes:
// icon.png for Windows, icon-mac.png with Apple's margin, and icons/ for Linux
// in the sizes its icon themes have folders for (1024 is not one of them).
//   npm run icons
const { app, BrowserWindow } = require('electron')
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const build = join(__dirname, '..', 'build')
const profile = mkdtempSync(join(tmpdir(), 'pb-icons-'))
app.setPath('userData', profile)

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false })
  await window.loadURL('about:blank')
  const svg = `data:image/svg+xml;base64,${readFileSync(join(build, 'icon.svg')).toString('base64')}`
  mkdirSync(join(build, 'icons'), { recursive: true })
  for (const [name, size, margin] of [
    ['icon.png', 1024, 0],
    ['icon-mac.png', 1024, 100],
    ...[16, 24, 32, 48, 64, 128, 256, 512].map((size) => [`icons/${size}x${size}.png`, size, 0]),
  ]) {
    const png = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => {
        const canvas = Object.assign(document.createElement('canvas'), { width: ${size}, height: ${size} })
        canvas.getContext('2d').drawImage(image, ${margin}, ${margin}, ${size - 2 * margin}, ${size - 2 * margin})
        resolve(canvas.toDataURL('image/png'))
      }
      image.onerror = reject
      image.width = image.height = ${size}
      image.src = ${JSON.stringify(svg)}
    })`)
    writeFileSync(join(build, name), Buffer.from(png.split(',')[1], 'base64'))
  }
  app.quit()
})
app.on('quit', () => rmSync(profile, { recursive: true, force: true }))
