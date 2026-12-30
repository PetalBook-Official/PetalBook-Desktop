// Whether this build is signed, by what the environment has:
//   node scripts/signing.ts mac|win|linux [the tag]
// Writes signed=true|false for the next steps of the workflow. A stable release
// for macOS is signed or not made at all; anything else goes on with a notice.
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isCandidate } from '../src/main/updates/list.ts'

const needed: Record<string, string[]> = {
  mac: ['CSC_LINK', 'CSC_KEY_PASSWORD', 'NOTARY_KEY', 'NOTARY_KEY_ID', 'NOTARY_ISSUER'],
  win: ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'WINDOWS_SIGN_ENDPOINT', 'WINDOWS_SIGN_ACCOUNT', 'WINDOWS_SIGN_PROFILE', 'WINDOWS_SIGN_PUBLISHER'],
  linux: [],
}

export function signingFor(os: string, tag: string | null, env: Record<string, string | undefined>): { signed: boolean; notice?: string } {
  const names = needed[os]
  if (!names) throw new Error('say "mac", "win" or "linux"')
  if (names.length === 0) return { signed: false }
  const missing = names.filter((name) => !env[name]?.trim())
  if (missing.length === 0) return { signed: true }
  if (missing.length < names.length) throw new Error(`Signing for ${os} is set up only in part. Missing: ${missing.join(', ')}`)
  if (os === 'mac' && tag && !isCandidate(tag)) throw new Error(`A stable release needs a signed macOS package: without one the app there cannot update itself. Missing: ${missing.join(', ')}`)
  return { signed: false, notice: os === 'mac' ? 'The macOS packages are not signed: the app there only tells of new versions.' : 'The Windows installer is not signed: Windows warns before it runs.' }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { signed, notice } = signingFor(process.argv[2] ?? '', process.argv[3] || null, process.env)
    if (notice) console.log(`::notice::${notice}`)
    if (process.env['GITHUB_OUTPUT']) appendFileSync(process.env['GITHUB_OUTPUT'], `signed=${signed}\n`)
    else console.log(`signed=${signed}`)
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}
