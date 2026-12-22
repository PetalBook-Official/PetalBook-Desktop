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
