# Hand checklist

[中文](checklist.zh-CN.md)

What the automated tests cannot check, once per system and build. Write the
system's version at the top of its column, and "ok" or what happened.

| Check | macOS | Windows 11 (IoT Enterprise LTSC 24H2, 10.0.26100, English) | Linux (two distributions) |
|---|---|---|---|
| Install as the README says; note the exact words of every warning | | The first build: SmartScreen says "Windows protected your PC" / "Microsoft Defender SmartScreen prevented an unrecognized app from starting. Running this app might put your PC at risk."; after More info, "Publisher: Unknown publisher" and Run anyway. No UAC or firewall prompt. Nothing is to be seen for 20 to 30 s after Run anyway | |
| First start shows the home page; menus and pages in the system's language | | ok in English; Chinese not tried | |
| The start screen: the window appears at once where it was last closed, with the icon and name; after about a second the bar and line, and the mark does not move; the interface fades in with no white gap and the window does not move | | | |
| A start that fails (rename `petalbook-engine`): the same window says that PetalBook cannot start; Copy Report, Restart and Quit work; switch to another app and back, then Tab: the buttons have the keyboard | | | |
| The start screen and the stopped view, light and dark, in the app's theme (also set unlike the system's) | | | |
| With reduced motion: no bar, only the line, and the interface comes without a fade | | | |
| With a screen reader: the line of a slow start and the failure are spoken | | | |
| Quit from the menu; no `petalbook-engine` process is left | | ok, about 0.9 s | |
| Close the last window; the same (on macOS the next row) | | ok (Alt+F4 just after typing), about 2 s | |
| macOS: close the last window (Cmd+W, the red button) just after typing: the app stays in the Dock with its menus, and `petalbook-engine` goes on; a click on the icon opens one window, of the place used last, where it was, with the text. The same with New Window (Cmd+N, the menu of the icon), Settings… and Check for Updates…, and after hiding (Cmd+H) or minimizing a window, which comes back and no second one with it | | not on Windows | not on Linux |
| A page that is busy (from the sources: in the developer tools, `setTimeout(() => { for (const end = Date.now() + 4000; Date.now() < end;); }, 3000)`, then type until it stops): close the window by its button, by the menu and by its key, and quit from the Dock or the taskbar: the window stays until the page goes on, nothing is asked, and the text is there at the next start. With 2000 for 4000, log out: the text is there as well. With 60000 the question comes after 5 seconds, once. On macOS no test covers the menu and Cmd+W, which act on the window in front | | | |
| macOS, with no window open: Cmd+Q ends the app and the engine; so do Quit in the menu of the icon, logging out and shutting down; with a download under way the question comes on a new window; Restart to Update installs and opens the app again. The app opened anew while it runs (Finder, Spotlight) opens one window | | not on Windows | not on Linux |
| Type and quit at once; start again: the text is there | | ok, 3 of 3, about 2 s; an earlier try lost its last two letters, perhaps because the click overtook the keys | |
| Kill the app (Force Quit, Task Manager, `kill -9`) while typing: the engine is gone within a second | | ok, 0.5 s; the text is there up to about the kill | |
| Kill `petalbook-engine` while typing: the stopped view, Restart, the text is there | | Was wrong: the view took the keyboard in mid-word and a space pressed Restart. Now ok: it waits for a pause, all the text is there | |
| Copy Report: no file path, page title or page text in it | | ok | |
| Start the app a second time: the first window comes forward | | ok | |
| A to-do whose time comes, with the window hidden: the system shows its name and its space, once also with two windows open; a click brings the window forward at its page. With the window in front, none | | | |
| macOS, every window closed after a page of the account was open: the notice comes within about a minute of its time, and a click opens a window at the page; after signing out none come, and those shown are gone | | | |
| Notices turned off for PetalBook in the system's settings, and with the switch in the preferences: none come. In the first case the switch in the preferences still shows them on; allowed again, the next one comes. The same on macOS with a build the system gives no notices to (unsigned): none come, and the app goes on | | | |
| What the shell says of notices (`notices.state`, from the sources in the developer tools: `await petalbookShell.call('notices.state')`): `unknown` before the first, `off` after one with notices turned off in the system's settings, `on` after one once they are allowed again (Linux: `unknown`, never `on`); after `off`, `unknown` again once the app was left and comes to the front; `on` stays after a restart and after a sign-out. Windows: with notices of the app, and then of all apps, turned off, note whether it says `off` | | | |
| Chinese input (Pinyin), in the title, the body and search | | not tried (needs a language download) | |
| Japanese input | | not tried (needs a language download) | |
| Paste from a browser and from an office suite; paste and match style | | From Edge ok, with links, Chinese, Arabic and Cyrillic; office suite, and paste and match style, not tried | |
| Select across blocks; drag a block | | Dragging works only when the handle is pressed within 0.3 s of reaching it; after that the handle goes away (Core). Selecting across blocks not tried | |
| Upload a picture by the button and by dropping it; download an attachment | | ok, .png, .txt and .zip. Fixed: the save dialog's title was the engine's address, and an opened .txt could not be saved (File > Save File As) | |
| Turn Wi-Fi off during a large download from a server: "Connection lost" or "Waiting for the network"; on again, Resume finishes it and the file is whole | | | |
| Download to another disk (a stick, a network folder): "Saving…" when it takes a while, the file is whole, nothing else is left beside it; a full one says that it could not save | | | |
| A downloaded program or document carries the system's mark (macOS `com.apple.quarantine`, Windows `Zone.Identifier`), also on another disk | | | |
| With a screen reader: the list, each row and its buttons by the file's name, progress; only done and failed are spoken by themselves | | | |
| The real save dialog: two downloads at once, and Quit or closing the window while the dialog is open | | | |
| The list of downloads over a page, light and dark: the shadow, clicks beside it, closing when the page is clicked | | | |
| Copy buttons; right-click menu; spelling suggestions (macOS) | | ok | |
| A link to another site opens in the system browser | | ok | |
| Find in page (Cmd/Ctrl+F), with Chinese text | | ok in English; Chinese not tried | |
| File > Print… (Cmd/Ctrl+P): on only while a page is shown; the system's dialog opens, its preview and the saved PDF are light and hold the page without the app around it, also from a dark theme; a space that lets nothing leave gives only the sentence; cancel, and print once more | | | |
| Windows without a printer (or the print spooler stopped): Print… says that it could not print, a cancel says nothing; Print… pressed again while the dialog is open changes nothing | | | |
| Narrow window: the phone layout, no horizontal scrolling | | ok (the home page and the editor) | |
| Window size and place come back, also after removing a second screen | | ok, also maximized; second screen not tried | |
| New Window from File, and from the dock menu (macOS), the taskbar or Start jump list (Windows), the launcher's icon menu (Linux, .deb): one more window, a little lower and to the right, of the same size; from the launcher also while the app is minimized | | | |
| A window near the right or bottom edge, and on a second screen: the new one is wholly on that screen | | | |
| Right click on a link of a page: Open in New Window; on a link to another site it is not offered | | | |
| Two windows, quit, start again: both come back where they were, also one maximized and one on a second screen; Cmd/Ctrl+N does nothing else in the page | | | |
| Sync a space with a repository over https, and over ssh | | https: reaching the server and its refusals ok, a whole sync not tried. **ssh fails**: "Can't open user config file NUL" (Core) | |
| Shut the computer down with the app open and everything saved: it is not held up, and Windows does not list PetalBook as holding it up | | ok, off after 10 s, not listed | |
| The same just after typing: at the next start the text is there | | ok; Windows shows "This app is preventing shutdown" for under a second. A forced shutdown (ordered from another session) lost the line being typed; now it is there, 2 of 2 | |
| Kill `petalbook-engine` while typing, Quit in the stopped view, then Keep Open: the stopped view is still there, and Restart works | | ok | |
| Kill the window's own process (a `PetalBook Helper (Renderer)` on macOS, a `PetalBook.exe` with `--type=renderer` elsewhere): a message offers Reload | | ok | |
| Start with a data folder that cannot be written: a message in the system's language, then the app ends | | ok in English | |
| The app's icon in the dock, the taskbar and the applications menu | | ok | |
| Installer size | | 138.6 MiB | |
| Cold start to the page | | 2.5 to 3 s; the first start after installing about 30 s | |
| Memory with one page open | | 94 MB private in all processes, the engine 6 MB of it (home page) | |

The Windows column is of a virtual machine (4 cores, 6 GB, on a busy host), so its
times are upper bounds. Most rows were seen with the first build of 0.1.0; what is
said to be fixed was seen again with a build that holds the fix.

Uninstalling on Windows removes the app, its shortcuts and its entry, and keeps the
pages in `%LOCALAPPDATA%\PetalBook`; the uninstaller says so.

## The integrated title row

With a Core release whose web draws the row (`titleBar` in `core.json` is `true`),
and in a development app with an interface of your own: the server's pages have the row
with `PETALBOOK_DEV_WEB`, this computer's with `PETALBOOK_DEV_ENGINE`, as their interface
is the one in the engine. Else every window has the system's frame, and these rows do not
apply. From the sources, `--system-title-bar` turns the row off, and
`npx electron . --integrated-title-bar` turns it on with the pinned engine; with an older
web such a window cannot be moved.

| Check | macOS | Windows 11 | Linux (two distributions) |
|---|---|---|---|
| The window controls are centered in the row, with the sidebar open and closed; nothing of the page is under them | | | |
| This computer's pages, with Sign In at the foot of the sidebar: the space's name is on the line below the controls (macOS), nothing is covered, also with the sidebar folded | | | |
| macOS: the three buttons are level with the row's text also after zooming to 125% and 80% and back | | | |
| Drag by the empty part of the row, by the sidebar's head and beside the controls; buttons in the row do not drag | | | |
| Double click on the row does what the system does with a title bar; right click on it | | | |
| Drag by a trackpad with three fingers (macOS), by touch and by pen | | | |
| Hover and press each control; on Windows, the snap layouts over Maximize | | | |
| Light, dark and "Match system"; change it in Settings and in the system while the app is open | | | |
| Another app in front: the row and the controls are muted; back: they are not | | | |
| Settings… (macOS: in the app's menu, elsewhere under File) and Command or Ctrl with the comma open the settings over the page; on macOS also with every window closed | | | |
| Full screen and back; the menu bar and the controls on macOS come down at the top edge | | | |
| Maximize, snap to a half, restore; on macOS also tile and Stage Manager: each time the bell is beside the controls | | | |
| The menu button and Alt open the menu; its shortcuts work; macOS has its menu bar and no such button | | | |
| Linux: the menu has the colors of the desktop's theme, also when the app is set to the other mode | | | |
| Zoom with the = and - keys, and with +, - and 0 of the number block (Windows, Linux: Num Lock on) | | | |
| Find in page: the bar is below the row, also after zooming and in a second window | | | |
| Settings, a dialog and the drawer of a narrow window: their close buttons are not under the controls, and over a long page the window is dimmed up to its right edge | | | |
| The narrowest window (600): no control of the page is under the window's; zoomed to 200%, it gets wider and still none is | | | |
| A second window: its own row, colors and controls | | | |
| A text file opened in its own window has the system's frame: its name is shown and it can be moved | | | |
| The start screen keeps the window's controls, and the window can be dragged by its top | | | |
| Kill `petalbook-engine`: a card in the middle of the window over the dimmed page, with the system's title bar and with the page's own title row; the window is moved by its top and its controls work | | | |
| The same with two windows: a card in each; Restart in one serves both | | | |
| The same in full screen, and while the window is made small: the card stays in the middle | | | |
| With reduced motion the card comes and goes without a fade | | | |
| With a screen reader the card is spoken as an alert dialog | | | |
| macOS: system language read from right to left, and "Reduce transparency" | | | |

## The account

The rows of "The development app" below hold for the app itself too; do them once with a
candidate. Besides:

- The first start shows the sign-in page of the server, and "Use on this computer without
  an account" leads to this computer's pages.
- Settings > About calls a candidate a test build, and a release not.
- A candidate for the server for testers, signed in, with a space kept, updated to a
  version for the official server: the sign-in page of that one, and this computer's pages
  as before. The candidate installed again: signed in as before, with its texts.
- macOS, unsigned packages: whether the system asks for the keychain after an update.

## Send a copy (macOS)

With a web app that has Share > Send a copy. `test/app/sending.test.ts` replaces the
menu, so what the system shows is looked at by hand.

| | macOS | | |
|---|---|---|---|
| Text, a link, an attachment, a Markdown export and a PDF each open the menu below what was pressed, also with the page zoomed, and each arrives whole in Mail and by AirDrop | | | |
| The dialog is usable again while the menu is open and after it is dismissed; the app's own menu button works after it | | | |
| The PDF against File > Print of the same page: paper size, margins, backgrounds, covers, code and diagrams; also zoomed | | | |
| A space that lets nothing leave: the PDF, should one be asked for, holds only the sentence | | | |
| Sign out after sending: `sending/` in the data folder has no `account-` folder left | | | |

## Updates

What `npm run test:update` shows on Linux with the AppImage, by hand on the other
systems. `updates.md` says what should happen.

Prepare: make a throwaway key and print its public half as `updates.md` says. Set
`PETALBOOK_UPDATES` to `http://localhost:8000` and that key, and run
`npm run package -- --win --x64` (or `--mac zip:arm64 dmg:universal`, signed) with `version` in
`package.json` at 0.1.0, 0.1.1 and 0.1.2; keep each `out/PetalBook-*`. For 0.1.2,
first replace `petalbook-engine` in `vendor-bin/` by a program that ends at once. On the
test computer, serve a folder on port 8000 that answers `Range`, with the packages
and the `updates.json` made by `scripts/updateList.ts` with 0.1.0 and 0.1.1.
Delete the key and the packages afterwards.

The Windows column is of the virtual machine above, with unsigned packages, Defender
on and a busy host: its times are upper bounds. What is empty was not tried.

| Check | macOS (signed) | Windows 11 |
|---|---|---|
| Install 0.1.0 for this user only. `%LOCALAPPDATA%\petalbook-desktop-updater\installer.exe` is there (Windows) | | ok; also in a folder with a space and Chinese letters, beside an installation for all users, which stays as it is |
| macOS: install 0.1.0 from the disk image for both chips and update: it becomes the app for this Mac's chip (`lipo -archs`), pages and settings are kept. The same with 0.1.0 started by `arch -x86_64` | on Apple silicon both ok, unseen, with an ad hoc signature whose requirement was loosened for the trial; not on an Intel Mac, not with the real signature | does not apply |
| Open two windows on different pages; Help (macOS: PetalBook) > Check for Updates…: a box says that 0.1.1 is being downloaded, the work goes on; then the menu has Restart to Update | | ok. 0.1.1 is also found without asking, 30 s after the start. The menu item comes about half a minute after the download: Windows looks through the installer first |
| Type, and at once Restart to Update: no installer wizard, no UAC prompt; 0.1.1 opens with both windows and pages where they were and the text; note the seconds until it is there | | ok, all the text is there. It was 46 to 81 s with nothing on the screen; now 30 to 55 s (three runs; two just before with the old installer: 58 and 77 s), of which 14 to 24 s are the installer (before 42 to 48 s) and 14 to 23 s the first start. Fixed earlier: the look through the installer is done before; the window used last lay behind the other one |
| Windows: meanwhile a small window says "Updating PetalBook", in the app's language and theme; it does not come in front again when put behind; it goes when 0.1.1 is there, which has the keyboard | not on macOS | ok, about 1 s after the last window closed, once 6 s on a busy disk; light and dark in the app; Chinese, 150% and 200%, and without animations only by themselves. Round corners and the shadow are there, though this machine draws them for no other window. Windows 10, a second screen, and putting it behind another window: not tried |
| Windows: end the installer in Task Manager as soon as the window is there; the same once the desktop icon has gone blank | not on macOS | 0.1.0 opens by itself within seconds; the second time, with nothing left, a box says that PetalBook must be installed again and that the pages are kept |
| Shortcuts, the taskbar pin and the entry in the system's list of apps still work; the list says 0.1.1 | | the desktop shortcut and the list: ok; the pin was not tried |
| Install 0.1.0 again, let 0.1.1 get ready, quit: it is installed out of sight and nothing starts; the next start is 0.1.1 | | ok, no window at any time; 14 s out of sight (before about 50 s). The first start afterwards can take 25 s |
| The same, but shut the computer down instead of quitting: the shutdown is not held up; the app starts afterwards | | |
| The same, but start the app within two seconds of quitting: note what happens, and that the next start works | | Fixed: the old version opened and was ended by the installer, each time. Now it gives way, and the installer opens 0.1.1 when it is done (48 s after quitting). In the few seconds without a program file Windows itself says "Problem with Shortcut" and offers to delete it: No |
| Put 0.1.2 in the list, let it get ready, quit, start twice: at the second failure 0.1.1 comes back by itself, with the pages, and Check for Updates… says that it is the newest | | ok, about 55 to 90 s until 0.1.1 is back (once 4 minutes, while the host was building); with the new installer 28 s, with the small window (tried from a prepared state, without a broken engine). Fixed: Restart in "PetalBook cannot start" did not count as the second start |
| Stop the server during a download, start it again, Check for Updates…: it goes on (the server's log shows a range) | | ok (the network was cut): 67 MB were kept and it went on from there |
| A metered connection (Windows: in the network's settings): the menu has Download Update, and nothing is fetched before | not on macOS | |
| Installed for all users: the menu has only Get the New Version | | ok. Fixed: in a folder with Chinese letters on an English system it took itself for an installation of this user, and the restart asked for an administrator |
| Run from the disk image, and an ad hoc signed build: only Get the New Version | | does not apply |
| A list changed after signing, an older list, a package with other bytes: refused, the running version goes on | | ok; the package is deleted |
| Once there are two stable releases on GitHub: install the older one, name `updates.petalbook.app` as 127.0.0.1 in the hosts file, Check for Updates…: the newer one comes from GitHub all the same; without the entry the next check asks our server again | | |
| Start the app while it runs, its window minimized: the window comes to the front, with one engine | | ok |
| Uninstall: `petalbook-desktop-updater` and `%LOCALAPPDATA%\PetalBook\updates` are gone, the pages are kept | | ok |
| Note what SmartScreen, Smart App Control and Defender say to the unsigned installer when the app runs it | | nothing at all, and no UAC prompt: the file does not carry the mark of a download. Opened by hand with that mark: the SmartScreen words at the top of this page. Smart App Control was only evaluating; with it on this is not tried |

## Measured so far

Linux x64 (Ubuntu 26.04), without a display server, engine of Core v0.2.0, on a
busy machine:

| | |
|---|---|
| `.deb` / AppImage | 105 MiB / 121 MiB |
| NSIS installer, built on Linux | 138 MiB |
| macOS zip, built on Linux, unsigned (arm64 / x64) | 122 MiB / 127 MiB |
| Installed (Linux) | 297 MiB |
| Cold start to the page (packaged) | 1.3 to 2.4 s |
| Memory with the home page open (PSS, all processes) | about 300 MiB, of it the engine 27 MiB |
| Quit just after typing | about 1.8 s |
| Engine gone after the app is killed | under 60 ms |

## The development app (PetalBook Dev)

Built as the README says, against a test server.

- Sign in with a password, and once with a mailed code; edit a page, quit at once, start again:
  still signed in, the text is there. On Linux without a key store: the sign-in
  page, as the credential is not kept.
- Leave the app off for more than a day and start it: signed in, with no page to
  sign in on. The same with the network off: what the device has is shown.
- Change the password on another device: this one asks to sign in and says why.
- Signed out, "Use on this computer without an account" and Continue: this computer's pages
  take the window's place, with the same size and position, no white in between and never
  two windows (with Wayland the system chooses the position). Also maximized and in full
  screen. Quit and start: the local pages again, with no sign-in page. Sign In at the foot
  of the sidebar leads back in the same way.
- The same with the network off: the sign-in page has the link under Try Again.
- Signed in, with pages of the account open: the local pages open in a window of their
  own, and the account's stays. Quit and start: the account.
- File > Pages on This Computer opens the local pages; File > Your Account comes
  back. Quitting with both open ends the app and the engine.
- With the server unreachable, the app starts and quits normally.
- With a local engine that cannot start (rename `petalbook-engine`), File >
  Pages on This Computer opens a window that says so; the account window can be
  used meanwhile, and closing the new one does not quit the app.
- With the network off, sign out: nobody is signed in at once, also after a new
  start; with "keep", the text not sent is offered after signing in again, with
  "delete" it is gone. With the network back, also only after the next start, the
  sign-in is no longer under "Signed-in devices". On Linux without a key store that
  holds only while the app stays open: after quitting with the network still off, the
  computer stays in that list until it is removed there.
- With the system's key store locked (the keychain, the keyring), start the app: what the
  device has is shown, and a question offers Sign In Again and Not Now. After Not Now,
  unlock it and start again: signed in.
- macOS, and Linux with a keyring: signing in and out shows no question of the system
  for the keychain.
- A file over the server's size limit: the page says that it is too large.

Through a provider (Google, Apple, GitHub, Microsoft, an organization's single sign-on), on a
server that lets desktops sign in this way. The macOS and Windows columns are to be filled in;
on Linux `npm test` and `test/app/providerSignIn.test.ts` cover what a stand-in for the browser can show.

| Check | macOS | Windows |
|---|---|---|
| The button opens the default browser (Safari, Chrome, Edge and Firefox once each), also one that was not running | | |
| After the sign-in the tab says to return to PetalBook, its address has no `code`, and nothing blocks `http://127.0.0.1` (HTTPS-only modes included) | | |
| PetalBook is in front and signed in without another click; also when minimized, on another desktop or behind a full-screen browser. Windows may only flash the taskbar button: note it | | |
| The system's firewall asks nothing | | |
| The first address of the tab (`http://127.0.0.1:…/start/…`) leads on at once, in each browser, and is not said to have been opened twice; Reload and Back during the sign-in and after it do no harm | | |
| Cancel in the app, then the same button again: a new tab, which signs in; the old tab does not | | |
| The tab closed and nothing else done: after 10 minutes the page says that it expired | | |
| The window that asked is closed, or the app quit, before the browser is done: nobody is signed in at the next start | | |
| Cancel in the app, then "Use on this computer without an account", with the browser still open: this computer's pages come, and going on in the browser says that the sign-in has ended and signs in nobody. Sign In in the sidebar then leads back, and the same button works | | |
| The last window is closed with the browser still open: nothing opens by itself when the browser goes on; the Dock's icon opens the sign-in page, which works | | does not apply |
| Two windows: both show the person afterwards; a button pressed in the second ends the first's attempt | | |
| Network off: no browser opens, and the page says that it did not work | | |
| Settings: link another provider, and prove who you are again through one; the browser signed in as somebody else is refused | | |
| No default browser (Linux: `xdg-mime` names none): the page says that it did not work, at once | does not apply | |
| Linux, on X11 and Wayland, installed and as an AppImage: the browser comes to the front, and afterwards the app does | does not apply | does not apply |

With an engine that keeps spaces (`PETALBOOK_DEV_ENGINE`), and a space kept on this computer:

- With the network off: write, quit, start, read and write again. With the network back,
  the server has the text once.
- End `petalbook-engine account` in the system's list of processes while writing: nothing is
  said and the text is saved. Rename the engine's file and end it again: after about 15
  seconds the row at the top says that PetalBook is not responding; with the name back,
  Restart saves the text.
- Sign out with changes that are not sent: send them, save them as files (the system's
  dialog for a folder), delete them. Afterwards `account/` has nothing of the person. Sign in
  as somebody else: nothing of the person before is shown.
- With the network off and two windows: in one, sign out and leave the question open; write
  in the other, then answer Delete. The question comes again with the new text, and the
  person is still signed in until that is answered too.
- Quit, damage the account's `local.db` below `account/`, start and sign out: the app asks
  whether to delete the data on this device and sign out. Staying keeps the folder; only
  deleting removes it.
- Keep a space with no room left for its copy (the data folder on a small, full disk):
  the page says to free up space, not only that it failed.
- Sleep for ten minutes with the lid closed, and wake on another network: what was written is
  sent within a minute.
- Behind a proxy set in the system, also one from an automatic configuration: the space is
  kept and sent.
- Windows, a metered connection: changes are sent; large files wait.
- macOS: `tmutil isexcluded` says that `account` is excluded.
- Windows: the data is in `%LOCALAPPDATA%`, and nothing of PetalBook is in `%APPDATA%`.
- Shut the computer down just after typing, with the network off: the text is there at the next start.
- An attachment opened from a page is downloaded; a picture in a page is shown.
