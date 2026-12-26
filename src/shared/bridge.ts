// The bridge between the web content and this shell (apps.md §7), as far as
// S1 implements it: only what is listed here exists.
export const channel = 'petalbook:call'
export const bridgeVersion = 1
// The preload tells the shell whether its page holds unsent text; not a call the
// page can make.
export const unsentChannel = 'petalbook:unsent'

const everywhere = ['shell.info', 'link.openExternal', 'window.open', 'nav.changed', 'theme.set', 'places.list', 'downloads.state', 'downloads.show', 'update.state', 'update.check', 'update.download', 'update.restart'] as const
// Of the server's windows. The last is only listed: the one before takes `keep`.
const ofAccount = ['account.signIn', 'signin.finish', 'account.renew', 'account.signOut', 'account.signOut.keep'] as const
export type CallName = (typeof everywhere)[number] | (typeof ofAccount)[number] | 'titlebar.set' | 'menu.popup'

// The calls of one window, the same for its preload and for the check of a
// call. One with the system's frame has neither of the last two: that frame
// holds the title bar and, but on macOS, the menu.
export function callsOf(platform: NodeJS.Platform, integrated: boolean, account = false): CallName[] {
  const calls = [...everywhere, ...(account ? ofAccount : [])]
  if (!integrated) return calls
  return [...calls, 'titlebar.set', ...(platform === 'darwin' ? [] : ['menu.popup' as const])]
}
// Tells the preload that its window has no frame.
export const integratedArgument = '--petalbook-integrated-title-bar'

// Tells the preload that its window shows a server's pages.
export const accountArgument = '--petalbook-place-account'

// nav.open comes when the web listens to it.
export const eventsOf = (account: boolean): string[] => ['app.focus', 'downloads.changed', 'menu.command', 'update.changed', ...(account ? ['account.changed'] : [])]
export const eventChannel = 'petalbook:event'

export type ErrorCode = 'unsupported' | 'denied' | 'failed'
// Electron's invoke drops the fields of an error, so it crosses as a value.
export type Answer = { ok: true; value: unknown } | { ok: false; code: ErrorCode; message: string }
