// A file name that stays in its folder and that all three systems accept.

const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i
const maxBytes = 240

export function cleanFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  let clean = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^[. ]+|[. ]+$/g, '')
  if (reserved.test(clean)) clean = `_${clean}`
  const dot = clean.lastIndexOf('.')
  const ext = dot > 0 && clean.length - dot <= 16 ? clean.slice(dot) : ''
  let base = [...clean.slice(0, clean.length - ext.length)]
  while (Buffer.byteLength(base.join('') + ext) > maxBytes) base = base.slice(0, -1)
  return base.join('') + ext || 'download'
}
