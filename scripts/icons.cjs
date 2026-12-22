// Draws build/icon.svg (Core's mark) into the PNGs the packager takes:
// icon.png for Windows, icon-mac.png with Apple's margin, and icons/ for Linux
// in the sizes its icon themes have folders for (1024 is not one of them), and
// the picture beside the first and last pages of the Windows installer.
//   npm run icons
const { app, BrowserWindow } = require('electron')
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const build = join(__dirname, '..', 'build')
const profile = mkdtempSync(join(tmpdir(), 'pb-icons-'))
app.setPath('userData', profile)

// A 24-bit BMP, the only kind the installer takes: rows from the bottom, blue
// first, each filled up to four bytes.
function bitmap(width, height, rgba) {
  const row = Math.ceil((width * 3) / 4) * 4
  const file = Buffer.alloc(54 + row * height)
  file.write('BM')
  file.writeUInt32LE(file.length, 2)
  file.writeUInt32LE(54, 10)
  file.writeUInt32LE(40, 14)
  file.writeInt32LE(width, 18)
  file.writeInt32LE(height, 22)
  file.writeUInt16LE(1, 26)
  file.writeUInt16LE(24, 28)
  file.writeUInt32LE(row * height, 34)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      for (let c = 0; c < 3; c++) file[54 + (height - 1 - y) * row + x * 3 + c] = rgba[(y * width + x) * 4 + 2 - c]
  return file
}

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
  const [width, height, mark] = [164, 314, 96]
  const pixels = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => {
      const context = Object.assign(document.createElement('canvas'), { width: ${width}, height: ${height} }).getContext('2d')
      context.fillStyle = '#fdf2f8'
      context.fillRect(0, 0, ${width}, ${height})
      context.imageSmoothingQuality = 'high'
      context.drawImage(image, ${(width - mark) / 2}, ${(height - mark) / 2}, ${mark}, ${mark})
      resolve([...context.getImageData(0, 0, ${width}, ${height}).data])
    }
    image.onerror = reject
    image.width = image.height = ${mark}
    image.src = ${JSON.stringify(svg)}
  })`)
  writeFileSync(join(build, 'installerSidebar.bmp'), bitmap(width, height, pixels))
  app.quit()
})
app.on('quit', () => rmSync(profile, { recursive: true, force: true }))
