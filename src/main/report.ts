// The text of "Copy report": versions, system and the engine's last lines,
// without data paths, page names, query strings or tokens (apps.md §11).
import { stripQueries } from './engine.ts'

export interface Places {
  root: string
  home: string
}

// The values a log line may keep as they are: numbers, codes and fixed words.
// What is not listed is redacted, so that a key the engine adds later cannot
// carry a title out.
const plain = new Set([
  'time', 'level', 'msg', 'version', 'api', 'listen', 'browser origins', 'method', 'status', 'state', 'code', 'ms', 'took', 'age',
  'attempt', 'tries', 'limit', 'bytes', 'at', 'seq', 'commits', 'commit', 'entries', 'records', 'pushed', 'pulled', 'added', 'updated', 'removed',
])
// Free text: what went wrong is kept, what it went wrong with is not.
const free = new Set(['error', 'err', 'reason', 'problem', 'panic'])

const fileCall = /^(open|create|mkdir|rename|remove|unlink|stat|lstat|read|write|link|symlink|readlink|chmod|chtimes|truncate|sync|close|fsync|readdirent)\w* \S/

// "rename Old.md My plan.md: file exists" becomes "rename <redacted>: file
// exists". A name may hold ": " itself, so all up to the last part that shows a
// path, a file or a quotation goes.
function scrub(text: string): string {
  const parts = text.split(': ')
  const last = parts.findLastIndex((part) => /["'`“/\\]|\.md\b/.test(part) || fileCall.test(part))
  if (last < 0) return text
  return [`${/^[a-z]+\b/.exec(text)?.[0] ?? ''} <redacted>`.trim(), ...parts.slice(last + 1)].join(': ')
}

function unquote(value: string): string {
  if (!value.startsWith('"')) return value
  try {
    return JSON.parse(value) as string
  } catch {
    return '<redacted>'
  }
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function redact(line: string, places: Places): string {
  let out = stripQueries(line)
  // The folders themselves name nothing; what is inside them does.
  for (const [at, mark] of [
    [places.root, '<data>'],
    [places.home, '<home>'],
  ] as const) {
    if (!at) continue
    // As it is, and as a quoted log value writes backslashes.
    for (const form of [at.replaceAll('\\', '\\\\'), at]) out = out.replace(new RegExp(`${escape(form)}(?![\\w/\\\\.-])`, 'g'), mark)
  }
  if (/^(time|level)=/.test(out)) {
    out = out.replace(/("(?:[^"\\]|\\.)*"|[^\s="]+)=("(?:[^"\\]|\\.)*"|\S*)/g, (whole, key: string, value: string) => {
      const name = unquote(key)
      if (plain.has(name)) return whole
      return `${key}=${free.has(name) ? JSON.stringify(scrub(unquote(value))) : '<redacted>'}`
    })
  } else out = scrub(out)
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
  // Of the engine of the account, where there is one.
  account?: { state: string; lines: string[] } | undefined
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
    ...(info.account ? ['', `Account: ${info.account.state}`, ...info.account.lines.map((l) => redact(l, info.places))] : []),
    '',
  ].join('\n')
}
