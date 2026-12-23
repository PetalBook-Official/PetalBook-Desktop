// The development build's icons: the same mark with an amber corner, so that the
// two apps are told apart.
//   npm run icons:dev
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
  const read = (name) => `data:image/svg+xml;base64,${readFileSync(join(build, name)).toString('base64')}`
  const large = read('icon.svg')
  const small = read('icon-small.svg')
  mkdirSync(join(build, 'dev', 'icons'), { recursive: true })
  for (const [name, size, margin] of [
    ['icon.png', 1024, 0],
    ['icon-mac.png', 1024, 100],
    ...[16, 24, 32, 48, 64, 128, 256, 512].map((size) => [`icons/${size}x${size}.png`, size, 0]),
  ]) {
    const png = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => {
        const canvas = Object.assign(document.createElement('canvas'), { width: ${size}, height: ${size} })
        const draw = canvas.getContext('2d')
        draw.drawImage(image, ${margin}, ${margin}, ${size - 2 * margin}, ${size - 2 * margin})
        const radius = ${(size - 2 * margin) * 0.19}
        const at = ${size - margin} - radius * 1.1
        draw.beginPath()
        draw.arc(at, at, radius, 0, 2 * Math.PI)
        draw.fillStyle = '#f59e0b'
        draw.fill()
        draw.lineWidth = radius / 5
        draw.strokeStyle = '#ffffff'
        draw.stroke()
        resolve(canvas.toDataURL('image/png'))
      }
      image.onerror = reject
      image.width = image.height = ${size}
      image.src = ${JSON.stringify(size > 32 ? large : small)}
    })`)
    writeFileSync(join(build, 'dev', name), Buffer.from(png.split(',')[1], 'base64'))
  }
  app.quit()
})
app.on('quit', () => rmSync(profile, { recursive: true, force: true }))
