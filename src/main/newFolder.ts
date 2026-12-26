import { existsSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

// A name that is not there yet, with the day it is of.
export function newFolder(parent: string, day: Date, exists: (path: string) => boolean = existsSync): string {
  const two = (n: number) => String(n).padStart(2, '0')
  const name = join(parent, `PetalBook ${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`)
  let path = name
  for (let n = 2; exists(path); n++) path = `${name} (${n})`
  return path
}

// Whether a folder is root, or below it.
export function isInside(folder: string, root: string): boolean {
  const way = relative(root, folder)
  return !isAbsolute(way) && !/^\.\.([\\/]|$)/.test(way)
}
