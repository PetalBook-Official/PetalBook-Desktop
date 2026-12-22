# Hand checklist

[中文](checklist.zh-CN.md)

What the automated tests cannot check, once per system and build. Write the
system's version at the top of its column, and "ok" or what happened.

| Check | macOS | Windows 11 (IoT Enterprise LTSC 24H2, 10.0.26100, English) | Linux (two distributions) |
|---|---|---|---|
| Install as the README says; note the exact words of every warning | | The first build: SmartScreen says "Windows protected your PC" / "Microsoft Defender SmartScreen prevented an unrecognized app from starting. Running this app might put your PC at risk."; after More info, "Publisher: Unknown publisher" and Run anyway. No UAC or firewall prompt. Nothing is to be seen for 20 to 30 s after Run anyway | |
| First start shows the home page; menus and pages in the system's language | | ok in English; Chinese not tried | |
| Quit from the menu; no `petalbook-engine` process is left | | ok, about 0.9 s | |
| Close the last window; the same | | ok (Alt+F4 just after typing), about 2 s | |
| Type and quit at once; start again: the text is there | | ok, 3 of 3, about 2 s; an earlier try lost its last two letters, perhaps because the click overtook the keys | |
| Kill the app (Force Quit, Task Manager, `kill -9`) while typing: the engine is gone within a second | | ok, 0.5 s; the text is there up to about the kill | |
| Kill `petalbook-engine` while typing: the stopped view, Restart, the text is there | | Was wrong: the view took the keyboard in mid-word and a space pressed Restart. Now ok: it waits for a pause, all the text is there | |
| Copy Report: no file path, page title or page text in it | | ok | |
| Start the app a second time: the first window comes forward | | ok | |
| Chinese input (Pinyin), in the title, the body and search | | not tried (needs a language download) | |
| Japanese input | | not tried (needs a language download) | |
| Paste from a browser and from an office suite; paste and match style | | From Edge ok, with links, Chinese, Arabic and Cyrillic; office suite, and paste and match style, not tried | |
| Select across blocks; drag a block | | Dragging works only when the handle is pressed within 0.3 s of reaching it; after that the handle goes away (Core). Selecting across blocks not tried | |
| Upload a picture by the button and by dropping it; download an attachment | | ok, .png, .txt and .zip. Fixed: the save dialog's title was the engine's address, and an opened .txt could not be saved (File > Save File As) | |
| Copy buttons; right-click menu; spelling suggestions (macOS) | | ok | |
| A link to another site opens in the system browser | | ok | |
| Find in page (Cmd/Ctrl+F), with Chinese text | | ok in English; Chinese not tried | |
| Narrow window: the phone layout, no horizontal scrolling | | ok (the home page and the editor) | |
| Window size and place come back, also after removing a second screen | | ok, also maximized; second screen not tried | |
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
pages in `%APPDATA%\PetalBook`; the uninstaller says so.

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
