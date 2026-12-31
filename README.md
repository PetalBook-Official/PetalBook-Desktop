# PetalBook Desktop

PetalBook 的桌面应用：一个 Electron 外壳，在本机运行 PetalBook 引擎，显示它的网页端。

The PetalBook desktop app: an Electron shell that runs the PetalBook engine on
this machine and shows its web app.

**状态：本机页面在 Linux 和 Windows 11（虚拟机）上跑过。** 应用启动后先显示官方服务器的登录页；不登录也能
使用本机页面，引擎在本机运行，可以同时开多个窗口。`core.json` 目前固定的 Core v0.3.0 的界面还不能通过应用登录，
要等下一个 Core 发布。macOS 的安装包还没有在真机上检查过，也没有签名。自行更新已写好，等地址和密钥确定后启用（[`docs/updates.zh-CN.md`](docs/updates.zh-CN.md)）。

**Status: this computer's pages have run on Linux and on Windows 11 (a virtual
machine).** The app opens on the sign-in to the official server; without an account
this computer's pages can be used all the same, with the engine running here and as many
windows as are wanted. The interface of Core v0.3.0, which `core.json` pins now, does not
know the sign-in through the app yet; that takes the next Core release. The macOS packages
have not yet been checked by hand, and nothing is signed. Updating itself is written and waits for an address and a key
([`docs/updates.md`](docs/updates.md)).

## 这个仓库放什么 / What this repository holds

只有外壳：主进程、preload、打包和构建脚本。引擎和网页端都在
[PetalBook Core](https://github.com/PetalBook-Official/PetalBook-Core)，
这里只用 Core 的发布产物，不读它的源码。

The shell only: the main process, the preload, packaging and the build script.
The engine and the web app live in
[PetalBook Core](https://github.com/PetalBook-Official/PetalBook-Core); this
repository takes Core's release artefacts and never its source.

- **`core.json`** 固定用哪个 Core 发布，以及每个产物的 SHA-256。构建下载这些产物，
  哈希不对就拒绝。升级 Core 就是一个改这个文件的 PR。
  Pins the Core release and the SHA-256 of each artefact. The build downloads
  them and refuses any whose hash differs; raising Core is a pull request that
  changes this file.
  账号页面的界面用其中的 `petalbook-web-official-<标签>.tar.gz`（用 `VITE_PETALBOOK_OFFICIAL=1` 构建，带官方
  服务器的默认内容）；没有这个文件时用 `petalbook-web-<标签>.tar.gz`，但候选版和正式版会被拒绝。
  The interface of the account's pages is its `petalbook-web-official-<tag>.tar.gz` (built
  with `VITE_PETALBOOK_OFFICIAL=1`, the official server's defaults); without that file it is
  `petalbook-web-<tag>.tar.gz`, but a candidate and a release are refused.
  其中 `titleBar` 表示这个发布的网页端会不会画窗口的标题行：为 `false` 时，窗口保留系统边框。
  Its `titleBar` says whether that release's web app draws the window's title
  row; with `false`, windows keep the system's frame.
  `accountEngine` 表示这个发布的引擎有没有 `account` 命令，也就是能不能把服务器上的空间保留在这台电脑上：
  为 `false` 时，应用不启动它，界面也不提供保留。
  Its `accountEngine` says whether that release's engine has the `account` command,
  which keeps spaces of the server on this computer; with `false` the app does not
  start it and the interface offers no keeping.
- 外壳和 Core 之间只有两条线：引擎的 `--app-launch` 启动协议，和网页端与外壳之间的桥。
  The only links to Core are the engine's `--app-launch` protocol and the
  bridge between the web app and the shell.

设计见 Core 的 [`docs/design/apps.md`](https://github.com/PetalBook-Official/PetalBook-Core/blob/main/docs/design/apps.md)
（§6 桌面客户端，§7 外壳和网页端的约定，§12 仓库和构建）。
The design is Core's `docs/design/apps.md` (§6 the desktop client, §7 the
contract between a shell and the web content, §12 repositories and builds).

## 安装（未签名版本） / Installing (unsigned builds)

安装包由 `Build` 工作流生成（手动触发，或打 `v*` 标签时放进一个草稿发布）。
The packages come from the `Build` workflow (run by hand, or attached to a draft
release on a `v*` tag).

**macOS 13+**

1. 打开 dmg（苹果芯片和 Intel 用同一个），把 PetalBook 拖进“应用程序”。
   Open the dmg (one for Apple silicon and Intel) and drag PetalBook into
   Applications.
2. 打开它，关掉系统的警告。Open it and close the warning.
3. 到“系统设置 > 隐私与安全性”，点“仍要打开”（尝试打开后约一小时内可用），用登录
   密码确认。每下载一个新版本要做一次。
   In System Settings > Privacy & Security, choose Open Anyway (offered for about
   an hour after the attempt) and confirm with your login password. Once for each
   downloaded build.

如果 macOS 说应用“已损坏”，那是构建的问题，请报告原文。如果你信任这个构建，也可以在
终端里执行下面的命令。If macOS says the app is damaged, that is a fault of the
build: please report the exact words. For a build you trust, this also works:

```sh
xattr -dr com.apple.quarantine /Applications/PetalBook.app
```

**Windows 10+**：SmartScreen 提示时选“更多信息 > 仍要运行”。
At the SmartScreen notice choose More info > Run anyway.

**Linux**：推荐 `.deb`（`sudo apt install ./PetalBook-…-linux-amd64.deb`），它依赖系统
的 git。AppImage 也用系统的 git；在限制非特权用户命名空间的系统上（如 Ubuntu 24.04
起）它可能拒绝启动，因为本应用不在关闭沙盒的情况下运行。
Prefer the `.deb`, which depends on the system's git. The AppImage uses the
system's git too; where unprivileged user namespaces are restricted (Ubuntu
24.04 and later) it may refuse to start, as the app does not run with the
sandbox off.

## 数据在哪里 / Where your data is

`~/Library/Application Support/PetalBook`（macOS）、`%LOCALAPPDATA%\PetalBook`（Windows）、
`~/.local/share/petalbook`（Linux，跟随 `XDG_DATA_HOME`）。页面是 `spaces/` 下的
Git 仓库。菜单“帮助 > 打开数据文件夹”可以直接打开。
Pages are Git repositories under `spaces/`. Help > Show Data Folder opens it.

保留在这台电脑上的服务器空间在 `account/` 下，macOS 的“时间机器”不备份它。
The spaces of a server that are kept on this computer are under `account/`, which
Time Machine leaves out.

macOS 上发送到其他应用的文件先放在 `sending/` 下：下次启动时清空，运行时超过一天的会删除，退出账号时删除账号的那部分。
“时间机器”也不备份它。
On macOS, files sent to another app are first put under `sending/`, which is
emptied at the next start, loses what is older than a day while the app runs, and
what is of the account at a sign-out. Time Machine leaves it out too.

系统上一条通知是否显示出来记在 `notices.json` 里，它属于这台电脑，退出账号后保留。
Whether the system showed the last notice is kept in `notices.json`; it is this
computer's and stays over a sign-out.

卸载应用不会删除这个文件夹。Uninstalling the app keeps this folder.

## 构建与运行 / Building and running

需要 `.node-version` 指定的 Node；Linux 上还需要 git。
Needs the Node of `.node-version`, and git on Linux.

```sh
npm ci
npm run fetch        # the pinned engine, git and interface, checked by SHA-256
npm start            # run unpackaged, for the server in build/server.json
npm run check        # TypeScript
npm test             # unit tests, with a fake engine
npm run test:app     # the running app with the real engine
npm run test:sources # the two sources of updates, on every system
npm run test:update  # Linux: packaged AppImages that update themselves
npm run package -- --linux          # or --mac dmg:universal, --mac zip:arm64, --win --x64
npm run smoke        # check the packaged app of this system
npm run icons        # redraw the pictures in build/ from build/icon.svg and icon-small.svg
```

为别的系统打包前先取它的引擎：`npm run fetch -- --os mac --arch arm64`。
给两种芯片的 dmg 要先取 `arm64` 和 `x64` 两份，打包后用 `npm run smoke -- --arch universal` 检查。
dmg 只能在 macOS 上做；在 Linux 上可以用 `--mac zip` 试打包，但没有签名。
Fetch another system's files first (as above); the dmg for both chips needs those of
`arm64` and of `x64`, and is checked with `npm run smoke -- --arch universal`. A dmg can only be made on macOS;
from Linux `--mac zip` packages without the signature, so it is not for use.

试验时用 `--data-root=/绝对路径` 指到别的数据目录。
For trials, `--data-root=/absolute/path` uses another data directory.

在 macOS 上关掉最后一个窗口后应用留在程序坞，其他系统上则退出。从源码运行时，`--without-window=stay`
或 `--without-window=quit` 可以在任何系统上试用其中一种。
On macOS the app stays in the Dock when its last window is closed; elsewhere it quits. A
run from the sources can try either on any system with `--without-window=stay` or
`--without-window=quit`.

**升级 Core / Raising Core**：只改 `core.json`（版本和每个产物的 SHA-256），然后跑
上面的检查。Change `core.json` only (the version and each artefact's SHA-256),
then run the checks above.

应用连接的服务器在构建时编入：普通构建用 `build/server.json`（官方服务器），候选版用 `PETALBOOK_ORIGIN`
（见 [`docs/updates.zh-CN.md`](docs/updates.zh-CN.md) 的“发布版连接的服务器”）。`npm start` 使用普通应用的
数据目录，试验时请加 `--data-root`；要连接自己的服务器，用下面的开发版。
The server the app speaks to is compiled in: that of `build/server.json` (the official
one) for an ordinary build, that in `PETALBOOK_ORIGIN` for a candidate (see "The server of
a release" in [`docs/updates.md`](docs/updates.md)). `npm start` has the data folder of the
ordinary app, so use `--data-root` for trials; for a server of your own take the development
app below.

## 开发版（连接自己的服务器） / The development app (with a server of your own)

“PetalBook Dev” 是另一个应用：它用自己的数据目录显示一个 PetalBook 服务器（界面来自本机，
数据来自服务器），用密码、邮件验证码或其他账号登录。不登录也能使用：登录页的“不使用账号，仅在本机使用”在同一个
窗口中打开本机页面，侧栏的“登录”返回。空间菜单在账号与本机页面之间切换，仍在同一个窗口（窗口里有未发送
的文字时另开窗口）；“文件”菜单让另一处有自己的窗口。应用启动时回到上次使用的一处。
除了名称、图标、数据目录和允许 http，普通构建与它相同，只是连接官方服务器。
PetalBook Dev is a separate app with its own data folder. It shows one PetalBook
server (the interface from this computer, the data from the server), signed in
with a password, a mailed code or another account. It is of use without an account too:
"Use on this computer without an account" on the sign-in page opens this computer's pages
in the same window, and Sign In in their sidebar leads back. The space menu switches between
the account and this computer's pages in the same window (in another one where the window
holds unsent text); the File menu gives the other place a window of its own. The app starts
in the one used last. But for the name, the icon, the data folder and plain http, an
ordinary build is the same, for the official server.

在 Mac 上，`npm ci` 之后一条命令，地址换成你的服务器，目录换成你构建的界面（在 Core `main` 的
`web` 目录中运行 `npm ci` 和 `npm run build`，结果在 `web/dist`）：
On a Mac, after `npm ci`, one command with your server's address and the folder of
the interface you built (`npm ci` and `npm run build` in `web` of Core's `main` make
`web/dist`):

```sh
PETALBOOK_DEV_SERVER=http://petalbook.example:8090 PETALBOOK_DEV_WEB=/path/to/PetalBook-Core/web/dist npm run start:dev
```

每次启动都会重新复制这个目录。不写 `PETALBOOK_DEV_WEB` 时使用 `core.json` 固定的界面；Core v0.3.0 的
界面还不会通过应用登录，用它无法登录服务器，所以在固定下一个 Core 之前需要写上。
The folder is copied anew at each start. Without `PETALBOOK_DEV_WEB` the interface
that `core.json` pins is used; that of Core v0.3.0 does not know the sign-in through
the app and cannot sign in to a server, so the folder is needed until a newer Core is
pinned.

本机页面的界面在引擎里，不受 `PETALBOOK_DEV_WEB` 影响：固定的引擎显示的是 Core v0.3.0 的旧界面，侧栏
没有“登录”。要让本机页面也用你构建的界面，或试用保留在这台电脑上的空间，再用 `PETALBOOK_DEV_ENGINE`
写上你自己构建的引擎。在 Core 中运行 `make release-engine`，得到 `petalbook-engine`（含界面）和 `web/dist`；
只用 `go build` 构建的引擎没有界面。
The interface of this computer's pages is in the engine, and `PETALBOOK_DEV_WEB` does not
change it: the pinned engine shows the older one of Core v0.3.0, with no Sign In in the
sidebar. For your interface there too, and to try the spaces kept on this computer, name
an engine you built in `PETALBOOK_DEV_ENGINE`. `make release-engine` in Core makes
`petalbook-engine`, with the interface in it, and `web/dist`; an engine of `go build`
alone has none.

```sh
PETALBOOK_DEV_SERVER=http://petalbook.example:8090 PETALBOOK_DEV_WEB=/path/to/PetalBook-Core/web/dist PETALBOOK_DEV_ENGINE=/path/to/PetalBook-Core/petalbook-engine npm run start:dev
```

使用你自己的界面时，窗口没有系统标题栏，与将来的安装包一样；在命令末尾加 `-- --system-title-bar` 可以
恢复系统标题栏。
With an interface of your own the window has no title bar of the system's, as the packaged
app will have none; `-- --system-title-bar` at the end of the command brings it back.

要带自己名称和图标的安装包，用 `npm run package:dev -- --mac --arm64`（Intel 用 `--x64`），
同样写上这两个变量，结果在 `out/dev/`。地址也可以写进 `build/dev-server.json`（照 `build/dev-server.example.json`；
该文件不提交）。地址会编进构建里，不要把这样的包发给别人。只有开发版允许 http；这样连接时
通行密钥不可用，复制按钮也可能无效。
For a package with its own name and icon, `npm run package:dev -- --mac --arm64`
(`--x64` on Intel), with the same two variables, writes to `out/dev/`. The address may also be written to
`build/dev-server.json` (as `build/dev-server.example.json` shows; it is never
committed). It is compiled into the build, so do not pass such a package on.
Only a development build may use http; over it passkeys are missing and copy
buttons may not work.

用 Google、Apple、GitHub、Microsoft 或组织的单点登录时，应用打开系统浏览器，登录后回到应用，不用再点一次。
浏览器把结果带到 `http://127.0.0.1:<端口>/callback`：端口由系统分配，只在等待期间监听（最长 10 分钟）。
服务器需要允许桌面应用这样登录（`GET /oauth/clients/desktop` 有回答）；不允许时页面会说明这种方式不可用，
也不会打开浏览器。浏览器先打开应用自己的一次性地址 `http://127.0.0.1:<端口>/start/…`，再转到服务器：
在 Linux 上，电脑的其他用户能读到程序的启动参数。该地址被打开两次时，这次登录立即终止；在 Linux 上，
其他用户的连接会被拒绝。
Signing in with Google, Apple, GitHub, Microsoft or an organization's single sign-on
opens the system's browser and comes back to the app without another click. The
browser brings the answer to `http://127.0.0.1:<port>/callback`, on a port the system
gives, which listens only while the app waits (10 minutes at most). The server has to
let desktops sign in this way (`GET /oauth/clients/desktop` answers); with one that does
not, the page says that this way is not available and no browser opens. The browser is
opened at an address of the app's own that is good once, `http://127.0.0.1:<port>/start/…`,
and goes on to the server from there: on Linux the other users of a computer can read what
a program is started with. Opened twice, it ends the sign-in at once, and on Linux
connections of other users are refused.

登录后，服务器把这台电脑当作一台设备，应用自己更新会话。设备的凭据用系统的密钥库（macOS 钥匙串、
Windows DPAPI、Linux 的 Secret Service 或 KWallet）加密后保存在数据目录的 `account-<服务器的编号>.json` 中（每个服务器一个）。
没有密钥库的 Linux 上，凭据只留在内存里，磁盘上只记下是谁：每次启动都要重新登录；断开网络时退出登录后，
如果在网络恢复前退出应用，服务器就无从得知，这台电脑会留在“已登录的设备”中，需要在那里移除。密钥库
暂时打不开时，不会因此退出登录：应用会询问是现在重新登录，还是稍后再说。页面始终拿不到凭据，
`/api/app/` 和 `/oauth/` 也不对页面开放。
After signing in, this computer is a device to the server, and the app renews
the session by itself. The device's credential is in `account-<number of the server>.json` in the data
folder, one for each server, locked by the system's key store (the Keychain on macOS, DPAPI on
Windows, the Secret Service or KWallet on Linux). On a Linux without a key store
it stays in memory and only who signed in is written: the person signs in again
at each start. When they sign out there without a network and quit before it is
back, the server is never told: this computer stays under "Signed-in devices" until
it is removed there. A key store that only does not open now signs nobody out: the
app asks whether to sign in again or wait. The page never gets the credential, and
`/api/app/` and `/oauth/` are closed to it.

账号页面的已知限制：服务器接受了连接却一直不回答时（例如服务器或代理卡住），窗口是空白的，没有提示；
服务器恢复后用“显示 > 重新载入”。服务器关闭时，页面会说明无法连接并提供重试。上传的进度不显示；
超过 32 MiB 的文件要等服务器读到它的上限才会被拒绝，提示里也没有文件大小；在 Windows 上，这样的拒绝
可能随连接一起丢失，页面只会说明上传失败。网页端会在上传前按服务器的上限检查附件，所以平时不会遇到。
Known limits of the account's pages: when a server takes the connection but
never answers (a stuck server or proxy, for example), the window stays empty
and says nothing; use View > Reload once the server is back. With the server
down, the page says that it cannot be reached and offers Retry. Uploads show no
progress. A file over 32 MiB is refused only once the server has read up to its
limit, and the message then lacks the file's size. On Windows that refusal can be
lost with the connection, and the page then says only that the upload failed. The
web app checks an attachment against the server's limit before it sends it, so
this is rarely met.

## 已知限制 / Known limits

- `core.json` 固定的 Core 版本还不认识外壳（网页端不读 `window.petalbookShell`）：刚打完字就退出
  要等约两秒，让网页把草稿发给引擎。The pinned Core's web app does not know the
  shell yet: quitting right after typing takes about two seconds while the page
  sends its draft.
- 同样因为这一点，菜单里的“设置…”在已打开的窗口里暂时没有反应，要等固定下一个 Core 发布；
  macOS 上没有任何窗口时，它会新开一个设置页。For the same reason Settings… in
  the menu does nothing in an open window until a newer Core release is pinned;
  on macOS with no window open it opens one on the settings.
- Windows 上还不能通过 ssh 同步（引擎传给 ssh 的 `NUL` 它打不开），要等 Core 修复；https 不受影响。
  On Windows, syncing over ssh does not work until Core is fixed (the engine
  names `NUL` to an ssh that cannot open it); https is not affected.
- 第一个空间的名字可能是英文的（“My notes”），中文系统也一样，要等下一个 Core 版本。
  The first space may be named in English until the next Core release.
- 网页端仍会显示管理入口（设计 §6.5 要求在应用里隐藏，需要 Core 改）。The web app
  still shows the administration entries, which §6.5 wants hidden (Core's side).
- AppImage 没有自带 git（设计 §6.6），留到 S3。The AppImage carries no git yet
  (§6.6); S3.
- 拼写检查只在 macOS 上开启：其他系统上 Chromium 要从第三方下载词典。Spell
  checking is on for macOS only; elsewhere Chromium would download dictionaries
  from a third party.
- 手工检查清单见 [`docs/checklist.zh-CN.md`](docs/checklist.zh-CN.md)。The hand
  checklist is [`docs/checklist.md`](docs/checklist.md).
- 退出时，应用等页面最后发出的文字送到服务器，最多 2 秒。若电脑极忙，请求在窗口关闭后还没到达
  应用，或 2 秒后仍未处理，这段文字可能送不出去。网页在有未保存的文字时会先拦住关闭，所以很少遇到。
  At quit the app waits up to 2 seconds for the last text a page sent to reach the server.
  On a very busy computer a request that has not come to the app when the windows have
  closed, or is not dealt with after 2 seconds, may be lost. The web app holds up the
  closing while it has unsaved text, so this is rare.

## 许可 / Licence

AGPL-3.0，和 Core 一样（见 `LICENSE`）。贡献的条件和 Core 相同，见 `CONTRIBUTING.md`。
AGPL-3.0, like Core (see `LICENSE`). Contributions are on Core's terms; see
`CONTRIBUTING.md`.
