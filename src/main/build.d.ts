// Compiled in by scripts/bundle.ts: the one server the app speaks to. null: a build
// with this computer's pages alone, for tests.
declare const __SERVER__: string | null
// development: "PetalBook Dev", an app of its own. test: a candidate, which is the same
// app as a release.
declare const __BUILD__: 'development' | 'test' | 'release'
// Its updates, and its server, may be on this computer without https.
declare const __TRIAL__: boolean
// Whether the engine in this build keeps spaces of a server (core.json's accountEngine).
declare const __KEEPS_SPACES__: boolean
// Whether a developer named the interface of the server's pages, and the engine, which
// has that of this computer's pages (scripts/build.ts).
declare const __OWN_WEB__: boolean
declare const __OWN_ENGINE__: boolean
// And where updates come from (build/updates.json); null: this build has none.
declare const __UPDATES__: { address: string; second?: { address: string; origins: string[] } | null; keys: string[] } | null
