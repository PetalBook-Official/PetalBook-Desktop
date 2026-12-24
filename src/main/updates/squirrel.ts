// macOS: Electron's autoUpdater (Squirrel.Mac) replaces the app. It takes a zip
// from an address only, so the checked file is served to it on this computer,
// under a name nobody else knows.
import { randomBytes } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { type Installer, NotNow } from './install.ts'
import { isWhole, type Kept } from './state.ts'

export interface AutoUpdater {
  setFeedURL(options: { url: string }): void
  checkForUpdates(): void
  quitAndInstall(): void
  once(event: string, listener: (...args: never[]) => void): unknown
  removeListener(event: string, listener: (...args: never[]) => void): unknown
}

export class Squirrel implements Installer {
  readonly extension = 'zip'
  readonly byItself = true
  private readonly updater: AutoUpdater

  constructor(updater: AutoUpdater) {
    this.updater = updater
  }

  // Squirrel unpacks it, compares its signature with the running app's and
  // installs it when the app ends.
  async prepare(next: Kept): Promise<void> {
    if (!(await isWhole(next))) throw new NotNow('the package has changed')
    const secret = `/${randomBytes(32).toString('hex')}`
    let origin = ''
    const server = createServer((request, response) => {
      if (request.url === secret) {
        response.setHeader('content-type', 'application/json')
        return response.end(JSON.stringify({ url: `${origin}${secret}.zip` }))
      }
      if (request.url !== `${secret}.zip`) return response.writeHead(404).end()
      response.writeHead(200, { 'content-type': 'application/zip', 'content-length': statSync(next.file).size })
      createReadStream(next.file).on('error', () => response.destroy()).pipe(response)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    let done = () => {}
    let failed = (_error: Error) => {}
    try {
      await new Promise<void>((resolve, reject) => {
        done = resolve
        failed = reject
        this.updater.once('update-downloaded', done)
        this.updater.once('error', failed)
        this.updater.setFeedURL({ url: origin + secret })
        this.updater.checkForUpdates()
      })
    } finally {
      this.updater.removeListener('update-downloaded', done)
      this.updater.removeListener('error', failed)
      server.close()
      server.closeAllConnections()
    }
  }

  async current(folder: string): Promise<string> {
    return join(folder, 'running.zip')
  }

  async install(_next: Kept, restart: () => boolean): Promise<boolean> {
    if (restart()) this.updater.quitAndInstall()
    return true
  }

  async back(previous: Kept): Promise<boolean> {
    await this.prepare(previous)
    this.updater.quitAndInstall()
    return true
  }

  forget(): void {}
}
