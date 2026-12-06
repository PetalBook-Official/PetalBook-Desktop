# PetalBook Desktop

PetalBook 的桌面应用：一个 Electron 外壳，在本机运行 PetalBook 引擎，显示它的网页端。

The PetalBook desktop app: an Electron shell that runs the PetalBook engine on
this machine and shows its web app.

**状态：还没开始写代码（S1 之前）。** / **Status: no code yet (before S1).**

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
- 外壳和 Core 之间只有两条线：引擎的 `--app-launch` 启动协议，和网页端与外壳之间的桥。
  The only links to Core are the engine's `--app-launch` protocol and the
  bridge between the web app and the shell.

设计见 Core 的 [`docs/design/apps.md`](https://github.com/PetalBook-Official/PetalBook-Core/blob/main/docs/design/apps.md)
（§6 桌面客户端，§7 外壳和网页端的约定，§12 仓库和构建）。
The design is Core's `docs/design/apps.md` (§6 the desktop client, §7 the
contract between a shell and the web content, §12 repositories and builds).

## 第一步：S1 试做 / First: S1, the spike

一个人，大约两周（apps.md §6.7）。 One person, about two weeks (apps.md §6.7).

- 一个窗口的 Electron 应用：context isolation 和 sandbox 打开，Node integration 关闭，
  preload 只暴露 `window.petalbookShell`。它启动 `petalbook-engine serve … --app-launch`，
  传入密钥，等就绪行，用一次性票据（或自定义 scheme）进入，显示本地网页端。
  An Electron app with one window, context isolation and the sandbox on, Node
  integration off, a preload exposing only `window.petalbookShell`. It spawns
  `petalbook-engine serve … --app-launch`, passes the secret, waits for the
  ready line, enters through the ticket (or a custom scheme) and shows the
  local web app.
- 从菜单退出、关掉最后一个窗口：引擎在 §6.3 的时限内退出，最后一次提交做完。
  Quitting from the menu or closing the last window: the engine exits within
  the timeouts of §6.3, with its last commit made.
- 杀掉外壳（`kill -9`、任务管理器）：引擎一秒内自己退出，不留孤儿进程。
  Killing the shell (`kill -9`, Task Manager): the engine exits by itself
  within a second; no orphan process.
- 打字时杀掉引擎：从崩溃界面重启，到过引擎的内容都在。
  Killing the engine while typing: restart from the crash view; what reached
  the engine is there.
- 在 Windows 11、macOS（支持的最老版本）和两个 Linux 发行版上测：安装包大小、冷启动到首屏、
  打开一页时的内存、编辑器清单（中文和日文输入法、跨块选择、从浏览器和办公软件粘贴、拖动块、
  上传图片、窄窗口的手机布局）。
  Measure on Windows 11, macOS (the oldest supported) and two Linux
  distributions: installer size, cold start to first paint, memory with one
  open page, and the editor checklist (Chinese and Japanese IME, selection
  across blocks, paste from a browser and an office suite, dragging a block,
  image upload, the phone layout in a narrow window).
- 根据测量决定用 loopback 还是自定义 scheme（§6.4）。
  Decide loopback or custom scheme (§6.4) on the measurements.
- **完成的样子 / Done looks like:** 一份带数字和决定的短报告；外壳固定一个 Core 发布，
  手动触发时在三个系统上构建。 A short report with the numbers and the decisions;
  the shell pinning a Core release and building on all three systems by manual
  dispatch.
- **测试 / Tests:** 外壳监督进程的超时（用假引擎）和桥的发送方、载荷检查的 TypeScript 测试；
  杀进程的检查是一份手工清单，每个系统跑一次，记在报告里。 TypeScript tests of the
  supervisor's timeouts with a fake engine and of the bridge's sender and
  payload checks; the kill checks are a written checklist run by hand once per
  system, recorded in the report.

Core 那边已经准备好的 / Ready on Core's side (v0.2.0):
`--app-launch`（从 stdin 读密钥，输出就绪 JSON 行，stdin 关闭即正常停止）、
`POST /app/ticket` 和 `GET /app/enter`、`--git` / `PETALBOOK_GIT`、一个引擎服务多个空间
（`--data`）以及空间与自己仓库的同步。
`--app-launch` (the secret on stdin, a JSON ready line, a normal stop when stdin
closes), `POST /app/ticket` and `GET /app/enter`, `--git` / `PETALBOOK_GIT`,
one engine serving several spaces (`--data`), and a space's sync with a
repository of its own.

之后 / After S1: S2 登录服务器账号 / sign-in to a server account; S3 打包、签名、更新 /
packaging, signing and updates.

## 许可 / Licence

AGPL-3.0，和 Core 一样（见 `LICENSE`）。贡献的条件和 Core 相同，见 `CONTRIBUTING.md`。
AGPL-3.0, like Core (see `LICENSE`). Contributions are on Core's terms; see
`CONTRIBUTING.md`.
