# Hand checklist

[中文](checklist.zh-CN.md)

What the automated tests cannot check, once per system and build. Write the
system's version at the top of its column, and "ok" or what happened.

| Check | macOS | Windows 11 | Linux (two distributions) |
|---|---|---|---|
| Install as the README says; note the exact words of every warning | | | |
| First start shows the home page; menus and pages in the system's language | | | |
| Quit from the menu; no `petalbook-engine` process is left | | | |
| Close the last window; the same | | | |
| Type and quit at once; start again: the text is there | | | |
| Kill the app (Force Quit, Task Manager, `kill -9`) while typing: the engine is gone within a second | | | |
| Kill `petalbook-engine` while typing: the stopped view, Restart, the text is there | | | |
| Copy Report: no file path, page title or page text in it | | | |
| Start the app a second time: the first window comes forward | | | |
| Chinese input (Pinyin), in the title, the body and search | | | |
| Japanese input | | | |
| Paste from a browser and from an office suite; paste and match style | | | |
| Select across blocks; drag a block | | | |
| Upload a picture by the button and by dropping it; download an attachment | | | |
| Copy buttons; right-click menu; spelling suggestions (macOS) | | | |
| A link to another site opens in the system browser | | | |
| Find in page (Cmd/Ctrl+F), with Chinese text | | | |
| Narrow window: the phone layout, no horizontal scrolling | | | |
| Window size and place come back, also after removing a second screen | | | |
| Sync a space with a repository over https, and over ssh | | | |
| Shut the computer down with the app open and everything saved: it is not held up, and Windows does not list PetalBook as holding it up | | | |
| The same just after typing: at the next start the text is there | | | |
| Kill `petalbook-engine` while typing, Quit in the stopped view, then Keep Open: the stopped view is still there, and Restart works | | | |
| Kill the window's own process (a `PetalBook Helper (Renderer)` on macOS, a `PetalBook.exe` with `--type=renderer` elsewhere): a message offers Reload | | | |
| Start with a data folder that cannot be written: a message in the system's language, then the app ends | | | |
| The app's icon in the dock, the taskbar and the applications menu | | | |
| Installer size | | | |
| Cold start to the page | | | |
| Memory with one page open | | | |

## The integrated title row

Only with a Core release whose web draws the row (`titleBar` in `core.json` is
`true`). Until then every window has the system's frame, and these rows do not
apply. From the sources, `npx electron . --integrated-title-bar` tries it with
the engine in `vendor-bin/`; with an older web such a window cannot be moved.

| Check | macOS | Windows 11 | Linux (two distributions) |
|---|---|---|---|
| The window controls are centered in the row, with the sidebar open and closed; nothing of the page is under them | | | |
| macOS: the three buttons are level with the row's text also after zooming to 125% and 80% and back | | | |
| Drag by the empty part of the row, by the sidebar's head and beside the controls; buttons in the row do not drag | | | |
| Double click on the row does what the system does with a title bar; right click on it | | | |
| Drag by a trackpad with three fingers (macOS), by touch and by pen | | | |
| Hover and press each control; on Windows, the snap layouts over Maximize | | | |
| Light, dark and "Match system"; change it in Settings and in the system while the app is open | | | |
| Another app in front: the row and the controls are muted; back: they are not | | | |
| Full screen and back; the menu bar and the controls on macOS come down at the top edge | | | |
| Maximize, snap to a half, restore; on macOS also tile and Stage Manager: each time the bell is beside the controls | | | |
| The menu button and Alt open the menu; its shortcuts work; macOS has its menu bar and no such button | | | |
| Linux: the menu has the colors of the desktop's theme, also when the app is set to the other mode | | | |
| Find in page: the bar is below the row, also after zooming and in a second window | | | |
| Settings, a dialog and the drawer of a narrow window: their close buttons are not under the controls, and over a long page the window is dimmed up to its right edge | | | |
| The narrowest window (600): no control of the page is under the window's; zoomed to 200%, it gets wider and still none is | | | |
| A second window: its own row, colors and controls | | | |
| The stopped view and the starting view have the system's frame; on macOS the stopped view is a sheet | | | |
| macOS: system language read from right to left, and "Reduce transparency" | | | |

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

- Sign in by username and password, edit a page, quit at once, start again:
  still signed in, the text is there.
- File > Pages on This Computer opens the local pages; File > Your Account comes
  back. Quitting with both open ends the app and the engine.
- With the server unreachable, the app starts and quits normally.
- With a local engine that cannot start (rename `petalbook-engine`), File >
  Pages on This Computer opens a small window that says so; the account window
  can be used meanwhile, and closing the small one does not quit the app.
- A file over the server's size limit: the page says that it is too large.
- An attachment opened from a page is downloaded; a picture in a page is shown.
