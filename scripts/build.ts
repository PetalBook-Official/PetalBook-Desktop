// Bundles the shell into dist/. A sandboxed preload can load no other file, so
// each is one file.
import { cpSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build, type BuildOptions } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const common: BuildOptions = { absWorkingDir: root, bundle: true, external: ['electron'], logLevel: 'warning' }

rmSync(new URL('../dist', import.meta.url), { recursive: true, force: true })
await build({
  ...common,
  entryPoints: { main: 'src/main/main.ts' },
  outdir: 'dist',
  outExtension: { '.js': '.cjs' },
  platform: 'node',
  format: 'cjs',
  target: 'node24',
})
await build({
  ...common,
  entryPoints: ['src/preload/app.ts', 'src/preload/crash.ts', 'src/preload/find.ts'],
  outdir: 'dist/preload',
  outExtension: { '.js': '.cjs' },
  platform: 'node',
  format: 'cjs',
  target: 'chrome140',
})
await build({ ...common, entryPoints: ['src/pages/crash.ts', 'src/pages/find.ts'], outdir: 'dist/pages', format: 'iife', target: 'chrome140' })
cpSync(new URL('../src/pages', import.meta.url), new URL('../dist/pages', import.meta.url), {
  recursive: true,
  filter: (from) => !from.endsWith('.ts'),
})
