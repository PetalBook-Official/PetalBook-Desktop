# 应用自行更新

[English](updates.md)

应用自己查找新版本，在后台静默下载，就绪后提供重启。过程中不询问，也绝不自行重启。
本文只讲桌面应用；网页端如何显示由 Core 决定。

## 更新程序由我们自己写

| | electron-updater 6.8（稳定版） | 自己写 |
|---|---|---|
| 信任谁 | 服务器：带哈希的列表没有签名（第 7 版才有，目前是 alpha）。AppImage 除此之外没有任何检查 | 编进应用的公钥 |
| 重放旧列表 | 察觉不到 | 拒绝 |
| 新版本无法启动 | 不处理 | 回到上一个版本 |
| 下载中断 | 从头开始 | 接着下载 |
| 发送的信息 | 每个安装有一个标识 | 平台、架构、版本 |
| 只下载差异 | 支持 | 不支持，下载整个文件（105 到 140 MB） |

难做对的部分仍交给打包工具和系统：Windows 上由 NSIS 安装程序替换应用，macOS 上由
Electron 的 `autoUpdater`（Squirrel.Mac）替换。我们自己的部分是列表、下载、检查和退回
（`src/main/updates/`），不需要新的依赖。以后可以加上差异下载，不影响旧版本读列表。

## 地址和公钥

`build/updates.json` 写着地址和公钥，两者都编进应用。地址是 `null` 时，应用没有更新功能，
发布检查也会拒绝发布：不能自行更新的版本会永远停在那里。

- 地址必须是 https，不跟随重定向。它与账号所在的服务器无关，页面和服务器都不能改变它。
- 试验时，构建时的 `PETALBOOK_UPDATES='{"address":"http://localhost:8000","keys":["…"]}'`
  代替该文件。它只接受本机地址，并把构建标记为开发版，发布检查会拒绝。
- 可以列多个公钥，以便更换：先发布同时认识新旧公钥的版本，再用新密钥签列表。

## 列表

`<地址>/updates.json`，最大 1 MiB：

```json
{ "signed": "<列表的文本>", "signatures": ["<base64>"] }
```

签名是 Ed25519，内容为字节 `petalbook-desktop-updates-v1\n` 加上 `signed` 的文本。应用的任一
公钥认可其中一个签名即可。文本如下：

```json
{
  "v": 1,
  "serial": 12,
  "releases": [
    {
      "version": "1.1.0",
      "date": "2027-02-01",
      "packages": [
        { "os": "linux", "arch": "x64", "name": "PetalBook-1.1.0-linux-x86_64.AppImage", "size": 126877696, "sha512": "<hex>" },
        { "os": "mac", "arch": "arm64", "name": "PetalBook-1.1.0-mac-arm64.zip", "size": 127926272, "sha512": "<hex>", "system": "13.0" }
      ]
    }
  ]
}
```

- 安装包在 `<地址>/<name>`；名称只含字母、数字、`.`、`_` 和 `-`。
- `serial` 每次发布列表都增大。比应用见过的更小的列表会被拒绝。
- 版本号是三个数字。只接受高于当前版本的，安装前会再检查一次。
- `system`（可省略）是能运行的最低系统版本；更旧的系统会得到适合它的最新版本。
- 旧版本留在列表中：在 Windows 和 macOS 上，退回要用当前版本的安装包。从列表中撤下的版本
  不再提供，已下载的在下次检查时丢弃（macOS 上就绪后除外，那时已交给系统）。

未覆盖的情况：控制地址或网络的人可以扣住新列表，这和离线看起来一样。上次成功检查的时间
在下面的状态中。

## 过程

1. 启动 30 秒后获取列表，之后每 4 小时一次。失败后 10 分钟重试，间隔逐次加长。
2. 安装包放在应用数据的 `updates` 文件夹。中断的下载会接着进行，重启应用后也一样。
   网络按流量计费时（Windows 上能知道，Linux 上有 NetworkManager 时能知道），只提示有新版本，
   等用户要求才下载。
3. 大小和 SHA-512 与已签名的列表比较，不符就删除。在此之前不运行也不交出任何东西；安装前会
   再算一次哈希。
4. 准备好该版本（见下文），应用说明已就绪。
5. **重启更新**走退出的流程：询问未完成的下载，发送或保留未发送的文字，关闭窗口，停止引擎。
   在其中选择保持窗口打开就取消重启。之后每个窗口在原位置打开原来的页面。不按的话，下次退出时
   安装，再启动时和平常一样。系统结束会话时不安装（macOS 除外），留到下次退出。

发送的只有对这些文件的请求，带 `User-Agent: PetalBook/<版本> (<系统>; <架构>)`：没有 cookie、
标识和语言，也没有账号或页面的任何信息。和所有请求一样，服务器能看到来源网络地址。

## 各系统

| | 方式 | 只提示的情况 |
|---|---|---|
| Linux，AppImage | 新文件放在旧文件旁边，先用空的数据文件夹在后台启动一次（`--smoke-test`），成功后以一次改名取代旧文件。文件名不变，即使其中有版本号，因为快捷方式指向它 | 所在文件夹不可写 |
| Linux，.deb | | 始终：由系统的软件包工具安装 |
| Windows | 静默运行安装程序（`/S --updated`，重启时加 `--force-run`） | 为所有用户安装，或文件夹不可写 |
| macOS | Squirrel.Mac 从本机地址取得 zip | 没有 Developer ID 签名，从磁盘映像运行，或文件夹不可写 |

**macOS 需要已签名的构建。** Squirrel.Mac 只接受满足当前版本代码签名要求的新版本，临时（ad hoc）
签名永远不满足。有证书之前，macOS 上的应用只提示。

“只提示”指：状态说明有新版本，菜单打开项目主页，不下载任何东西。

以后的版本必须保留 `--smoke-test`、`--data-root` 以及 `smoke.json` 中的 `ok`：上一个版本依赖它们。

## 出错时

- 没有网络、列表被拒绝、磁盘已满、安装包不符：当前版本继续运行，稍后再试。
- 没有完成的安装最多试三次，之后不再提供该版本。
- **两次无法启动的版本会换回上一个版本，并且不再提供**（更新的版本仍会提供）。启动在应用其他代码
  运行之前计数，页面出现 10 秒后算成功；更早退出两者都不算。第二次启动失败而应用还能处理时
  （引擎无法启动），立即退回；否则在第三次启动时退回。
- 为此，上一个版本保留到新版本成功启动：Linux 上是文件的副本，Windows 上是安装程序
  （electron-builder 的安装程序留在 `%LOCALAPPDATA%\petalbook-desktop-updater` 的那份），macOS 上是
  zip。没有的话先下载，检查相同。列表中没有当前版本时，更新后无法退回。

限制：

- 在 Windows 和 macOS 上，如果新版本的程序连我们的第一行代码都运行不到，就无法退回。Linux 上
  试启动能发现这种情况。
- 退回的是程序，不是数据。**每个版本必须让数据仍能被上一个版本读取**，至少到它成功启动一次为止。
  这是对引擎的要求，外壳无法检查。
- 在 Windows 上，安装期间（退出后几秒内）启动应用可能失败，再启动一次即可。
- 以用户权限运行的程序可以修改应用和它的文件夹。这里的检查保护的是从我们到这台电脑的路径，不针对这种情况。

## 给网页端（Core）

`window.petalbookShell` 的调用（桥版本 1；列在 `calls` 中，旧应用没有它们，据此辨认）。都不带参数。

| 调用 | 回答 |
|---|---|
| `update.state` | 下面的状态 |
| `update.check` | 立即检查；检查结束时返回状态，不等下载 |
| `update.download` | 下载因按流量计费而只提示的版本；立即返回状态 |
| `update.restart` | 重启到已就绪的版本。没有就绪的版本或窗口不在前面时为 `denied`。页面会关闭，回答可能收不到 |

事件 `update.changed` 在状态变化时把状态发给每个窗口。

```ts
interface UpdateState {
  // self：应用自行更新。tell：只提示有新版本。off：此构建没有更新功能，什么都不显示。
  mode: 'self' | 'tell' | 'off'
  step: 'none' | 'checking' | 'available' | 'downloading' | 'ready'
  // 当前版本。
  version: string
  // 新版本，从 'available' 起有值，否则为 null。
  next: string | null
  // 下载时为 0 到 1，否则为 null。
  progress: number | null
  // 上次成功检查的时间，1970 年起的毫秒数，或 null。
  checkedAt: number | null
  // 上次检查或下载失败的原因，或 null。offline：没有回应。refused：签名、序号或哈希不对。space：磁盘已满。
  problem: 'offline' | 'refused' | 'space' | 'failed' | null
  // mode 为 self 时的 'available'：等待 update.download。
  metered: boolean
  // 无法启动、已被当前版本换下的版本，或 null。
  returnedFrom: string | null
}
```

- 侧栏底部只在 `step: 'ready'` 时显示一行和一个按钮。
- “设置 > 关于”显示 `version`、`checkedAt`、`update.check` 按钮，以及 `step`、`problem`、`returnedFrom`
  的含义。`available` 时，`tell` 说明有新版本；`self`（按流量计费）提供 `update.download`。
- 已有就绪版本又在下载更新的版本时，仍为 `ready`。

在此之前由菜单承担：“帮助”（macOS 为应用菜单）中的“检查更新…”，以及适用时的“重启更新”、
“下载更新”或“获取新版本…”。只有用户点选“检查更新…”时才用对话框回答。

## 发布之前

1. 确定地址，写进 `build/updates.json`。`updates.json` 不得被缓存，服务器最好支持 `Range`。
2. 在密钥今后存放的地方生成密钥，绝不放在构建服务器上，并另存一份：
   `openssl genpkey -algorithm ed25519 -out updates-key.pem`。丢失后，已安装的应用再也无法更新。
   `node scripts/updateList.ts key --key updates-key.pem` 输出公钥，写进 `build/updates.json`。
3. macOS：Developer ID 证书、强化运行时和公证（目前 `electron-builder.json` 和 `scripts/sign.cjs` 是临时签名）。
4. Windows：代码签名证书。没有也能更新，但智能应用控制和一些杀毒软件会拦截未签名的安装程序。
5. 每次发布，把所有系统的安装包放在一个文件夹：
   `node scripts/updateList.ts add --key updates-key.pem --version 1.1.0 --files <文件夹> --list <当前的 updates.json> --out updates.json`。
   先上传安装包，最后上传列表。`withdraw` 用同样的选项（不含 `--files`）撤下一个版本。
6. 逐项完成[检查清单](checklist.zh-CN.md)中关于更新的部分。
