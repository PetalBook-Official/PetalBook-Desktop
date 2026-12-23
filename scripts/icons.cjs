// Draws the icon files the packager takes for Windows, icon.ico, and for Linux,
// icons/ in the sizes its icon themes have folders for (1024 is not one of
// them), and the picture beside the first and last pages of the Windows
// installer. Up to 32 pixels they are icon-small.svg, flat and with a larger
// mark (Core's favicon); above, icon.svg, with its gradients and shadows. macOS
// takes PetalBook.icon, whose layers the system lights and shapes itself: change
// its Assets when the shapes here change.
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

// An .ico of PNGs: a header, a 16-byte entry for each image, then the images.
function ico(sizes, pngs) {
  const head = Buffer.alloc(6 + 16 * sizes.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(sizes.length, 4)
  let offset = head.length
  sizes.forEach((size, i) => {
    const at = 6 + 16 * i
    head.writeUInt8(size % 256, at) // 0 stands for 256
    head.writeUInt8(size % 256, at + 1)
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(pngs[i].length, at + 8)
    head.writeUInt32LE(offset, at + 12)
    offset += pngs[i].length
  })
  return Buffer.concat([head, ...pngs])
}

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false })
  await window.loadURL('about:blank')
  const read = (name) => `data:image/svg+xml;base64,${readFileSync(join(build, name)).toString('base64')}`
  const large = read('icon.svg')
  const small = read('icon-small.svg')
  const draw = async (size) => {
    const png = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => {
        const canvas = Object.assign(document.createElement('canvas'), { width: ${size}, height: ${size} })
        canvas.getContext('2d').drawImage(image, 0, 0, ${size}, ${size})
        resolve(canvas.toDataURL('image/png'))
      }
      image.onerror = reject
      image.width = image.height = ${size}
      image.src = ${JSON.stringify(size > 32 ? large : small)}
    })`)
    return Buffer.from(png.split(',')[1], 'base64')
  }
  mkdirSync(join(build, 'icons'), { recursive: true })
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) writeFileSync(join(build, 'icons', `${size}x${size}.png`), await draw(size))
  // 20 and 40 are what Windows shows at 125% and 250% scaling.
  const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
  writeFileSync(join(build, 'icon.ico'), ico(sizes, await Promise.all(sizes.map(draw))))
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
    image.src = ${JSON.stringify(large)}
  })`)
  writeFileSync(join(build, 'installerSidebar.bmp'), bitmap(width, height, pixels))
  app.quit()
})
app.on('quit', () => rmSync(profile, { recursive: true, force: true }))
