// Bundles the shell. A sandboxed preload can load no other file, so each is one
// file.
import { cpSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type BuildOptions } from 'esbuild'
import type { UpdateSource } from './updateSource.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
// Written into every build that must not be given to others; the release check refuses it.
export const developmentMark = 'petalbook-development-build'
// development: an app of its own, "PetalBook Dev". test: a candidate. Both it and a
// release are the app "PetalBook", with the same folder: one updates to the other.
export type Build = 'development' | 'test' | 'release'

// server: the one address the app speaks to; null for a build with this computer's
// pages alone, which holds neither an address nor the code that uses one.
// keepsSpaces: its engine is one that keeps spaces of a server.
// ownWeb, ownEngine: the interface, or the engine, is not the pinned one.
// updates: where new versions come from; null for a build that has no updater.
export async function bundle({ server, out, build: kind = 'development', keepsSpaces = false, ownWeb = false, ownEngine = false, updates = null }: { server: string | null; out: string; build?: Build; keepsSpaces?: boolean; ownWeb?: boolean; ownEngine?: boolean; updates?: UpdateSource | null }): Promise<void> {
  const common: BuildOptions = { absWorkingDir: root, bundle: true, external: ['electron'], logLevel: 'warning' }
  rmSync(out, { recursive: true, force: true })
  await build({
    ...common,
    entryPoints: { main: 'src/main/main.ts' },
    outdir: out,
    outExtension: { '.js': '.cjs' },
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    // loopback.ts reads import.meta.dirname only when run from the sources, where there is no __dirname.
    logOverride: { 'empty-import-meta': 'silent' },
    define: { __SERVER__: JSON.stringify(server), __BUILD__: JSON.stringify(kind), __TRIAL__: JSON.stringify(updates?.trial === true), __KEEPS_SPACES__: JSON.stringify(server !== null && keepsSpaces), __OWN_WEB__: JSON.stringify(server !== null && ownWeb), __OWN_ENGINE__: JSON.stringify(server !== null && ownEngine), __UPDATES__: JSON.stringify(updates && { address: updates.address, second: updates.second ?? null, keys: updates.keys }) },
    // So that nothing of the other build stays behind, not even a name.
    minifySyntax: true,
    ...(kind !== 'development' && server !== null && !updates?.trial ? {} : { banner: { js: `// ${developmentMark}` } }),
  })
  await build({
    ...common,
    entryPoints: ['src/preload/app.ts', 'src/preload/crash.ts', 'src/preload/find.ts', 'src/preload/downloads.ts', 'src/preload/start.ts'],
    outdir: join(out, 'preload'),
    outExtension: { '.js': '.cjs' },
    platform: 'node',
    format: 'cjs',
    target: 'chrome140',
  })
  await build({ ...common, entryPoints: ['src/pages/crash.ts', 'src/pages/find.ts', 'src/pages/downloads.ts', 'src/pages/start.ts'], outdir: join(out, 'pages'), format: 'iife', target: 'chrome140' })
  cpSync(join(root, 'src', 'pages'), join(out, 'pages'), { recursive: true, filter: (from) => !from.endsWith('.ts') })
}
