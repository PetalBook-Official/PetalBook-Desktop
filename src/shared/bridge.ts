// The bridge between the web content and this shell (apps.md §7), as far as
// S1 implements it: only what is listed here exists.
export const channel = 'petalbook:call'
export const bridgeVersion = 1
// The preload tells the shell whether its page holds unsent text; not a call the
// page can make.
export const unsentChannel = 'petalbook:unsent'

export const calls = ['shell.info', 'link.openExternal', 'window.open', 'nav.changed', 'theme.set', 'places.list'] as const
// menu.command, nav.open and app.focus come when the web listens to them.
export const events: readonly string[] = []

export type CallName = (typeof calls)[number]
export type ErrorCode = 'unsupported' | 'denied' | 'failed'
// Electron's invoke drops the fields of an error, so it crosses as a value.
export type Answer = { ok: true; value: unknown } | { ok: false; code: ErrorCode; message: string }
