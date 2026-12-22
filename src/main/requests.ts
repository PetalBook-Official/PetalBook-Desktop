// The page's requests as webRequest sees them, matched to the calls of the
// protocol handler. Electron does not tell the handler that a request was
// canceled, nor what kind of request it is.

export interface Asked {
  type: string
  // Aborted when the page's request ends without its answer.
  signal: AbortSignal
}

interface Entry {
  key: string
  type: string
  controller: AbortController
}

const keyOf = (method: string, url: string) => `${method} ${url.split('#', 1)[0]}`

export class Requests {
  private readonly all = new Map<number, Entry>()
  // Those no call of the handler has taken yet, by method and address.
  private readonly waiting = new Map<string, number[]>()

  began(id: number, method: string, url: string, type: string): void {
    const key = keyOf(method, url)
    this.all.set(id, { key, type, controller: new AbortController() })
    this.waiting.set(key, [...(this.waiting.get(key) ?? []), id])
  }

  // The oldest request of this method and address.
  take(method: string, url: string): Asked | undefined {
    const key = keyOf(method, url)
    const id = this.waiting.get(key)?.[0]
    if (id === undefined) return undefined
    this.leave(key, id)
    const entry = this.all.get(id)!
    return { type: entry.type, signal: entry.controller.signal }
  }

  ended(id: number, failed: boolean): void {
    const entry = this.all.get(id)
    if (!entry) return
    this.all.delete(id)
    this.leave(entry.key, id)
    if (failed) entry.controller.abort()
  }

  get size(): number {
    return this.all.size
  }

  private leave(key: string, id: number): void {
    const rest = (this.waiting.get(key) ?? []).filter((other) => other !== id)
    if (rest.length > 0) this.waiting.set(key, rest)
    else this.waiting.delete(key)
  }
}
