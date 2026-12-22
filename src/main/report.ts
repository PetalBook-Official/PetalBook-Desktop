// The text of "Copy report": versions, system and the engine's last lines,
// without data paths, page names, query strings or tokens (apps.md §11).
import { stripQueries } from './engine.ts'

export interface Places {
  root: string
  home: string
}

export function redact(line: string, places: Places): string {
  let out = stripQueries(line)
  // Values that name a page or a file.
  out = out.replace(/\b(path|page|title|file|name|dir|from|to)=("(?:[^"\\]|\\.)*"|\S+)/g, '$1=<redacted>')
  for (const [at, mark] of [
    [places.root, '<data>'],
    [places.home, '<home>'],
  ] as const) {
    if (!at) continue
    // As it is, and as a quoted log value writes backslashes.
    for (const form of [at.replaceAll('\\', '\\\\'), at]) out = out.replaceAll(form, mark)
  }
  // What follows a marked folder names spaces and pages.
  out = out.replace(/(<data>|<home>)[^"']*?(?=: |"|'|$| \w+=)/g, '$1/…')
  out = out.replace(/"[^"]*\.md[^"]*"/g, '"<page>"').replace(/[^\s"'=]+\.md\b/g, '<page>')
  return out.replace(/\b[A-Za-z0-9_-]{43}\b/g, '<token>')
}

export function buildReport(info: {
  app: string
  engine: string
  electron: string
  system: string
  state: string
  reason: string
  lines: string[]
  places: Places
}): string {
  return [
    `PetalBook ${info.app}`,
    `Engine ${info.engine || 'unknown'}`,
    `Electron ${info.electron}`,
    info.system,
    `State: ${info.state}${info.reason ? ` (${redact(info.reason, info.places)})` : ''}`,
    '',
    ...info.lines.map((l) => redact(l, info.places)),
    '',
  ].join('\n')
}
