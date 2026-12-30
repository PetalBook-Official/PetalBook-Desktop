// Where a release is published to: one folder, here or on a server.
import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface Target {
  // The files and links with their sizes.
  list(): Promise<Map<string, number>>
  get(name: string, file: string): Promise<void>
  // Under another name first: what has the name is whole.
  put(file: string, name: string): Promise<void>
  remove(names: string[]): Promise<void>
  // `name` becomes a link to the file `to` beside it, in one step.
  link(to: string, name: string): Promise<void>
}

export class Folder implements Target {
  private readonly at: (name: string) => string
  private readonly folder: string
  constructor(folder: string) {
    if (!existsSync(folder)) throw new Error(`${folder} is not there`)
    this.folder = folder
    this.at = (name) => join(folder, name)
  }
  async list() {
    const files = readdirSync(this.folder, { withFileTypes: true }).filter((entry) => entry.isFile() || entry.isSymbolicLink())
    return new Map(files.map(({ name }) => [name, lstatSync(this.at(name)).size]))
  }
  async get(name: string, file: string) {
    copyFileSync(this.at(name), file)
  }
  async put(file: string, name: string) {
    copyFileSync(file, this.at(`${name}.part`))
    renameSync(this.at(`${name}.part`), this.at(name))
  }
  async remove(names: string[]) {
    for (const name of names) rmSync(this.at(name))
  }
  async link(to: string, name: string) {
    rmSync(this.at(`${name}.part`), { force: true })
    symlinkSync(to, this.at(`${name}.part`))
    renameSync(this.at(`${name}.part`), this.at(name))
  }
}

export interface Access {
  host: string
  port: number
  user: string
  // The private key, as its file holds it.
  key: string
  // The server's, as in its ssh_host_ed25519_key.pub.
  hostKey: string
}

export const isHost = (text: string): boolean => /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(text)
export const isUser = (text: string): boolean => /^[a-z_][a-z0-9_-]*$/.test(text)
// Type and key, without the comment; null when it is none.
export const hostKeyOf = (text: string): string | null => /^((?:ssh|ecdsa)-[a-z0-9-]+ [A-Za-z0-9+/]+=*)(?:\s.*)?$/.exec(text.trim())?.[1] ?? null

const quoted = (text: string) => `"${text.replace(/["\\]/g, '\\$&')}"`

// OpenSSH's sftp. Its rules on the server are deploy/updates/sshd.conf.
export class Sftp implements Target {
  private readonly folder: string
  private readonly own: string
  private readonly args: string[]
  private readonly host: string

  constructor({ host, port, user, key, hostKey }: Access, folder: string) {
    const known = hostKeyOf(hostKey)
    if (!isHost(host) || !isUser(user) || !known) throw new Error('the host, the user or the host key has the wrong form')
    this.host = host
    this.folder = folder
    // ssh reads a key from a file only.
    this.own = mkdtempSync(join(tmpdir(), 'pb-ssh-'))
    writeFileSync(join(this.own, 'key'), `${key.trim()}\n`, { mode: 0o600 })
    writeFileSync(join(this.own, 'known'), `updates ${known}\n`)
    const options = {
      IdentityFile: quoted(join(this.own, 'key')),
      IdentitiesOnly: 'yes',
      IdentityAgent: 'none',
      BatchMode: 'yes',
      StrictHostKeyChecking: 'yes',
      HostKeyAlias: 'updates',
      UserKnownHostsFile: quoted(join(this.own, 'known')),
      GlobalKnownHostsFile: '/dev/null',
      UpdateHostKeys: 'no',
      ConnectTimeout: '20',
      ConnectionAttempts: '3',
      ServerAliveInterval: '15',
      LogLevel: 'ERROR',
    }
    this.args = ['-F', '/dev/null', '-b', '-', '-P', String(port), ...Object.entries(options).flatMap(([name, value]) => ['-o', `${name}=${value}`]), `${user}@${host}`]
  }

  // Ends at the first command that fails.
  private run(commands: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      // Nothing of this process's environment, which holds the keys.
      const child = spawn('sftp', this.args, { env: { PATH: process.env['PATH'], LC_ALL: 'C' } })
      let [out, wrong] = ['', '']
      child.stdout.on('data', (data) => (out += data))
      child.stderr.on('data', (data) => (wrong += data))
      child.stdin.on('error', () => {})
      child.on('error', reject)
      child.on('close', (status) => (status === 0 ? resolve(out) : reject(new Error(`sftp: ${wrong.trim().replaceAll(this.host, '<host>') || `ended with ${status}`}`))))
      child.stdin.end(`${commands.join('\n')}\n`)
    })
  }

  private at(name: string): string {
    return quoted(`${this.folder}/${name}`)
  }

  async list() {
    const files = new Map<string, number>()
    for (const line of (await this.run([`ls -lna ${quoted(this.folder)}`])).split('\n')) {
      const parts = /^[-l]\S+\s+\S+\s+\d+\s+\d+\s+(\d+)\s.*[\s/](\S+)$/.exec(line.trimEnd())
      if (parts) files.set(parts[2]!, Number(parts[1]))
    }
    return files
  }
  async get(name: string, file: string) {
    await this.run([`get ${this.at(name)} ${quoted(file)}`])
  }
  async put(file: string, name: string) {
    // It keeps the file's mode, and the web server has to read it.
    chmodSync(file, 0o644)
    // -f: on the disk before it gets its name. The rename replaces what is there.
    await this.run([`put -f ${quoted(file)} ${this.at(`${name}.part`)}`, `rename ${this.at(`${name}.part`)} ${this.at(name)}`])
  }
  async remove(names: string[]) {
    await this.run(names.map((name) => `rm ${this.at(name)}`))
  }
  async link(to: string, name: string) {
    // -: one may be left of a broken run, or not.
    await this.run([`-rm ${this.at(`${name}.part`)}`, `ln -s ${quoted(to)} ${this.at(`${name}.part`)}`, `rename ${this.at(`${name}.part`)} ${this.at(name)}`])
  }
  close(): void {
    rmSync(this.own, { recursive: true, force: true })
  }
}
