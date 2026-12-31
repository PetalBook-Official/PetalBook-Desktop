// The bridge between the web content and this shell (apps.md §7), as far as
// S1 implements it: only what is listed here exists.
export const channel = 'petalbook:call'
export const bridgeVersion = 1
// The preload tells the shell whether its page holds unsent text; not a call the
// page can make.
export const unsentChannel = 'petalbook:unsent'

// `places.open` (below) is listed only where there is another place.
const everywhere = ['shell.info', 'link.openExternal', 'window.open', 'nav.changed', 'notify.show', 'notices.state', 'theme.set', 'places.list', 'downloads.state', 'downloads.show', 'update.state', 'update.check', 'update.download', 'update.restart'] as const
// Of the server's windows. The last is only listed: the one before takes `keep`.
const ofAccount = ['account.signIn', 'signin.finish', 'signin.external', 'account.reauthenticate', 'account.renew', 'account.signOut', 'account.signOut.keep', 'notify.watch'] as const
// Of those too, in a build whose engine keeps spaces of the server on this device.
// `account.signOut.export` and `account.signOut.everything` are only listed:
// `account.signOut` takes `changes`, and `everything` beside `discard`, then.
const ofCopies = ['copies.list', 'copies.set', 'copies.export', 'account.signOut.export', 'account.signOut.cancel', 'account.signOut.everything', 'engine.restart'] as const
// Of macOS alone. The second is only listed: `share.open` takes `pdf` then.
const ofMac = ['share.open', 'share.open.pdf'] as const
export type CallName = (typeof ofMac)[number] | (typeof everywhere)[number] | (typeof ofAccount)[number] | (typeof ofCopies)[number] | 'places.open' | 'titlebar.set' | 'menu.popup'

// Whose pages a window shows; `copies`: a server's, with spaces kept here.
export type Of = 'local' | 'account' | 'copies'

// The calls of one window, the same for its preload and for the check of a
// call. twoPlaces: there is another place than this window's. One with the system's frame has neither of the last two: that frame
// holds the title bar and, but on macOS, the menu.
export function callsOf(platform: NodeJS.Platform, integrated: boolean, of: Of = 'local', twoPlaces = of !== 'local'): CallName[] {
  const calls: CallName[] = [...everywhere, ...(twoPlaces ? ['places.open' as const] : []), ...(of === 'local' ? [] : ofAccount), ...(of === 'copies' ? ofCopies : []), ...(platform === 'darwin' ? ofMac : [])]
  if (!integrated) return calls
  return [...calls, 'titlebar.set', ...(platform === 'darwin' ? [] : ['menu.popup' as const])]
}
// Tells the preload that its window has no frame.
export const integratedArgument = '--petalbook-integrated-title-bar'

// Tells the preload that its window shows a server's pages.
export const accountArgument = '--petalbook-place-account'
export const copiesArgument = '--petalbook-keeps-spaces'
// Tells the preload of this computer's pages that there is a server's place too.
export const twoPlacesArgument = '--petalbook-two-places'

// What `notices.state` answers has changed.
export const noticesStateEvent = 'notices.stateChanged'
// nav.open: a notice was clicked.
export const eventsOf = (of: Of): string[] => ['app.focus', 'downloads.changed', 'menu.command', 'nav.open', noticesStateEvent, 'update.changed', ...(of === 'local' ? [] : ['account.changed']), ...(of === 'copies' ? ['copies.changed'] : [])]
export const eventChannel = 'petalbook:event'
// Whether the page listens to the menu's commands (menu.command).
export const commandsChannel = 'petalbook:commands'

// The last three: something of the kept spaces is not on the server, or is not what the
// person was shown; the person closed the window that asks for a folder; this computer
// has no room for a copy. Of what is sent to another app: no network, not there any
// more, and too much of it.
export type ErrorCode = 'unsupported' | 'denied' | 'failed' | 'unsent' | 'canceled' | 'disk_full' | 'offline' | 'gone' | 'too_large'
// Electron's invoke drops the fields of an error, so it crosses as a value.
export type Answer = { ok: true; value: unknown } | { ok: false; code: ErrorCode; message: string }
