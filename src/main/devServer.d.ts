// Compiled in by scripts/bundle.ts: the server of a development build, null in
// the ordinary build.
declare const __DEV_SERVER__: string | null
// And where updates come from (build/updates.json); null: this build has none.
declare const __UPDATES__: { address: string; keys: string[] } | null
