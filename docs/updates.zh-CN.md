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

- 地址下每个渠道有一个文件夹，由版本号决定构建使用哪一个：`1.2.0` 用 `<文件中的地址>/stable`，
  `1.2.0-rc.1` 用 `…/beta`。下文的 `<地址>` 指这个文件夹。
- 地址必须是 https，不跟随重定向。它与账号所在的服务器无关，页面和服务器都不能改变它。
- 试验时，构建时的 `PETALBOOK_UPDATES='{"address":"http://localhost:8000","keys":["…"]}'`
  代替该文件。它只接受本机地址，并把构建标记为开发版，发布检查会拒绝。
- 可以列多个公钥，以便更换（见下文“更换密钥”）。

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
  "channel": "stable",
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
- `channel` 为 `stable` 或 `beta`。列表只被该渠道的应用接受，复制到另一个地址会被拒绝。
- `serial` 每次发布列表都增大，每个渠道各自计数，最大 1,000,000。比应用见过的更小的列表会被拒绝。序号既在应用的状态中，也在它保存的
  上一份列表中，丢失其中一个没有影响。
- 版本号是三个数字，或它的候选版本（`1.2.0-rc.1`），候选版本低于 `1.2.0`。只接受高于当前版本的，
  安装前会再检查一次。候选版本只出现在 `beta` 的列表中。
- `system`（可省略）是能运行的最低系统版本；更旧的系统会得到适合它的最新版本。
- 列表包含最新版本和它的上一个版本，更旧的连同安装包一起移除。在 Windows 和 macOS 上，
  退回要用当前版本的安装包。从列表中撤下的版本不再提供；检查一读到新列表，就停止它的下载，已下载或已就绪的也丢弃（macOS 上就绪后除外，那时已交给系统）。

未覆盖的情况：控制地址或网络的人可以扣住新列表，这和离线看起来一样。上次成功检查的时间
在下面的状态中。

## 过程

1. 启动 30 秒后获取列表，之后每 4 小时一次。失败后 10 分钟重试，间隔逐次加长，最长 4 小时。
   列表和安装包的失败分开计数：列表正常，不会让一直失败的安装包更早重新下载。
2. 安装包放在应用数据的 `updates` 文件夹。中断的下载会接着进行，重启应用或服务器出错后也一样。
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
| Linux，AppImage | 新文件放在旧文件旁边（每个数据文件夹用各自的名称），先用空的数据文件夹在后台启动一次（`--smoke-test`），成功后以一次改名取代旧文件。文件名不变，即使其中有版本号，因为快捷方式指向它 | 所在文件夹不可写 |
| Linux，.deb | | 始终：由系统的软件包工具安装 |
| Windows | 安装程序下载好后先在后台启动一次（`--start-only`，立即结束），因为 Windows 会在新程序第一次启动时扫描它，有时要半分钟。之后静默运行（`/S /currentuser --updated`，重启时加 `--force-run`） | 为所有用户安装，或文件夹不可写 |
| macOS | Squirrel.Mac 从本机地址取得 zip | 没有 Developer ID 签名，从磁盘映像运行，或文件夹不可写 |

**macOS 上的芯片。** 给人下载的是一个磁盘映像，苹果芯片和 Intel 都能用。更新则按芯片分成两个
zip，小一半：第一次更新之后，应用就换成本机芯片的版本。在苹果芯片上转译运行的 Intel 版，取的是
苹果芯片的 zip。

**macOS 需要已签名的构建。** Squirrel.Mac 只接受满足当前版本代码签名要求的新版本，临时（ad hoc）
签名永远不满足。有证书之前，macOS 上的应用只提示。

**Windows 上重启期间的窗口。** 替换应用需要半分钟到一分钟，期间有一个小窗口显示“正在更新
PetalBook”（`build/updating.nsh`）。

- 它就是新版本的安装程序，用 `--start-only --updating` 再启动一次：文件刚检查过，Windows 已扫描过，
  也不在被替换的文件夹里。没有采用 electron-builder 自带的进度窗口：那是整个安装向导，使用 Windows
  的语言，没有深色外观，并且随安装程序结束，那时应用还没有出现。
- 文字、主题和位置由应用通过环境变量传入（`PETALBOOK_…`，见 `install.ts` 的 `showWhile`）。
  关闭这个窗口没有影响。
- 圆角和阴影与应用中的对话框一致，在 Windows 10 上和没有显卡驱动时也一样，而那时 Windows 自己不画圆角：
  整个窗口是一张每个像素都带透明度的图，用 Windows 自带的 GDI+ 按屏幕缩放画一次，之后只重画进度线。
  关闭 Windows 的动画效果时，没有进度线和淡入淡出，窗口也相应矮一些。点击阴影不会传到后面的窗口。
- 标题就是窗口的名称，第二行也以文字形式存在，供屏幕阅读器读取。
- 应用的窗口出现后它就消失。安装程序出错结束、结束后 90 秒内没有窗口，或总共超过 10 分半钟时，它也会
  消失，并启动现有的应用，不论新旧。如果应用已不存在，就提示需要
  重新安装 PetalBook；用的是 Windows 的普通消息框，键盘和屏幕阅读器可以直接使用。
- 重启更新和退回时显示；退出时安装则从不显示。

**应用替换自己时，安装程序省去的步骤**（`build/installer.nsh`、`build/extract.nsh`）：根据应用的文件判断
应用是否还在运行，而 electron-builder 要启动六次 PowerShell（20 秒）；并且直接解压到已清空的文件夹，
不再先解压再复制。

“只提示”指：状态说明有新版本，菜单打开项目主页，不下载任何东西。

以后的版本必须保留 `--smoke-test`、`--data-root` 以及 `smoke.json` 中的 `ok` 和
`late`（只是超时），Windows 安装程序还必须保留 `--start-only`、`--updating` 及其变量，以及它旁边的 `start` 文件（见下文）：
上一个版本依赖它们。

## 出错时

- 没有网络、列表被拒绝、磁盘已满、安装包不符：当前版本继续运行，稍后再试。
- 试启动失败两次的版本不再提供。不是它的错就不计数：磁盘已满或其他文件错误，试启动超时或被外部
  结束，AppImage 在应用启动后被替换。
- 没有完成的安装最多试三次，之后不再提供该版本。新文件丢失或被改动时不计数。
- **两次无法启动的版本会换回上一个版本，并且不再提供**（更新的版本仍会提供）。启动在应用其他代码
  运行之前计数，页面出现 10 秒后算成功；更早退出两者都不算。引擎在这 10 秒内结束，算启动失败，
  在说明此事的窗口中按“重启”就是下一次启动。
  第二次启动失败而应用还能处理时（引擎无法启动或随即结束），立即退回；否则在第三次启动时退回。
- 退回最多试两次，应用当时无法替换自己（所在文件夹变为只读）也计数。之后照常启动该版本，并说明问题。
- 只要还能退回，就不下载别的版本。不能退回时（没有可退回的版本，或已试两次），照常接受更新的版本，
  因为它可能就是修复。
- 为此，上一个版本保留到新版本成功启动：Linux 上是文件的副本，Windows 上是安装程序
  （electron-builder 的安装程序留在 `%LOCALAPPDATA%\petalbook-desktop-updater` 的那份），macOS 上是
  zip。没有的话先下载，检查相同。列表中没有当前版本时，更新后无法退回。

限制：

- 在 Windows 和 macOS 上，如果新版本的程序连我们的第一行代码都运行不到，就无法退回。Linux 上
  试启动能发现这种情况。
- 退回的是程序，不是数据。**每个版本必须让数据仍能被上一个版本读取**，至少到它成功启动一次为止。
  这是对引擎的要求，外壳无法检查。
- 在 Windows 上，安装程序工作期间（退出后最多约半分钟）打开应用，应用会立即结束，并在安装程序旁边
  留下 `start` 文件，由安装程序装好后打开新版本。其中有几秒程序文件不存在，Windows 会提示快捷方式
  有问题，稍后再打开即可。
- 在 Windows 上重启更新需要半分钟到一分钟，大部分时间是 Windows 在新程序第一次启动时扫描它。
  上文的小窗口在最后一个窗口关闭约一秒后出现；磁盘繁忙时用了 6 秒，因为要先计算安装程序的哈希。
- 退出后安装程序工作期间打开应用，在新版本打开之前没有任何显示（约 15 秒，再加第一次启动的时间）。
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
“下载更新”或“获取新版本”。只有用户点选“检查更新…”时才用对话框回答。

## 发布的步骤

1. 在 main 上，`package.json` 的版本为 `1.2.0` 或 `1.2.0-rc.1`。推送标签 `v1.2.0` 或 `v1.2.0-rc.1`。
2. `build.yml` 构建、测试并签名，在 GitHub 上生成**草稿**，附上安装包和 `SHA256SUMS`；候选版本标为
   预发布。此时还没有人能看到它。
3. 试用安装包，写好说明，按 **Publish**。只有这一步需要手动完成。
4. `publish.yml` 自动开始。预发布进入 `beta`。正式发布先进入 `stable`，再进入 `beta`，让试用候选版本的人也能
   得到它；只有已经发布了更高的候选版本时，`beta` 才保持不变。对每个渠道，它会
   - 检查标签（在 main 上）、文件（各系统齐全，与 `SHA256SUMS` 一致）、版本高于该渠道现有的版本、文件确由
     `build.yml` 从该标签构建（GitHub 的 attestation），以及本版本和上一个版本都认识签名密钥；
   - 上传安装包，并用应用自己的代码通过公开地址读回；
   - 签好列表，以一次改名放到位。从这时起应用能看到新版本；
   - 然后一步把固定下载地址（见下文）全部指向这个版本；
   - 读回列表和这些地址，只保留这个版本和上一个版本，其余删除。

   最后把签好的列表附到 GitHub 的发布上。

**失败时**，列表被替换之前仍使用上一个版本，替换之后新版本已经可用。重新运行即可：
Actions > Publish > Run workflow，在 “Use workflow from” 中选择该**标签**。已经正确的部分不会改动。
已发布的版本不再更改：**文件有任何不同，就必须使用新的版本号**，运行失败之后也一样，因为途中的缓存会按文件名
保留一年。

**撤回一个版本**：Actions > Publish > Run workflow，选择它的标签，并勾选 “Withdraw”。列表、固定下载地址和
`desktop.json` 都回到上一个版本，`beta` 也一样。已经安装的人会继续使用它，只有更高的版本才能到达他们，所以要尽快
发布一个。某个渠道没有上一个版本时，只能这样做。

如果服务器丢失了列表，序号会从附在各次发布上的列表（`updates-stable.json`、`updates-beta.json`）接着增大。因此要保留这些附件，并且不要在仓库设置中开启
“immutable releases”，因为列表是在发布之后附上的。

**固定下载地址**，供网站使用：`<地址>/download/mac`、`windows`、`linux-appimage` 和 `linux-deb` 以重定向
（302，从不缓存）指向该渠道最新的文件，文件保留带版本号的完整名称。`<地址>/download/desktop.json` 说明是哪个版本：
`{"version":"1.2.0","files":{"mac":{"size":…},"windows":{…},"linux-appimage":{…},"linux-deb":{…}}}`。
切换之前失败的发布不会改变它们，它们指向的文件也从不删除。Android 的发布有自己的地址，在 `android/` 下。
正式发布成功后，工作流会启动网站的工作流，因为网站显示版本和大小。启动失败不影响发布本身，运行的摘要会说明。

macOS 用户下载同一个 `mac-universal.dmg`。应用自行更新时使用对应处理器的 zip；在苹果芯片上以转译方式运行的
Intel 版应用会换成苹果芯片版。

不经过 GitHub，用本机地址发布到一个文件夹：
`node scripts/publish.ts --tag v1.2.0 --prerelease false --files <文件夹> --to <文件夹>`，
并设置 `UPDATES_KEY` 和 `PETALBOOK_UPDATES`（见脚本开头）。该文件夹包含 `stable` 和 `beta`。

## 只需设置一次的内容

1. **两把密钥**：一把日常使用，一把备用并离线保存。
   `openssl genpkey -algorithm ed25519 -out updates-key.pem` 生成密钥，
   `node scripts/updateList.ts key --key updates-key.pem` 输出公钥。两个公钥和地址都写进
   `build/updates.json`。如果其中的密钥全部丢失，已安装的应用再也无法更新。
2. **服务器**：[`deploy/updates/`](../deploy/updates/README.zh-CN.md)。
3. **私有网络**（Tailscale）：给运行器的一个标签（tag）；一条访问规则，让该标签只能访问那一台
   主机上更新专用 sshd 的端口（2022），不能访问主机自己的 ssh；
   一个用于 GitHub Actions 的联合身份（federated identity），权限为 `auth_keys` 和该标签，主体（subject）为本仓库的
   环境 `release`。它代替长期有效的密钥。
4. **网站**（可省略）：组织的一个 GitHub App，只有 “Actions: Read and write” 权限，只安装在网站的仓库上。
5. **GitHub**：环境 `release` 和 `signing`，都选择 “Selected branches and tags”，只添加标签规则 `v*`。
   要在推送第一个标签之前建好：缺少的环境会由 GitHub 自动创建，而且没有这条规则。仓库还应有一条针对
   `v*` 标签的规则集，开启 **Restrict creations** 以及对更新和删除的限制，只允许所有者绕过：能创建这种标签的人就能
   用到这两个环境。

   可选：在两个环境上设置**必需的审批人**（required reviewer）。这样在使用密钥之前，所有者要按 Approve：构建一次，
   发布和更新网站各一次。它的作用是：能推送标签或发布版本的人（例如用盗来的令牌）仍然无法签名。对于已经控制
   所有者本人账号的人，它不起作用。

| 环境 `release` | 密钥 | |
|---|---|---|
| `UPDATES_KEY` | 是 | 日常私钥，整个 PEM 文件 |
| `UPLOAD_HOST` | 是 | 服务器在私有网络中的名称或 IPv4 地址 |
| `UPLOAD_PORT` | 是 | 更新专用 sshd 的端口，2022 |
| `UPLOAD_USER` | 是 | `petalbook-upload` |
| `UPLOAD_KEY` | 是 | 该账号的 ssh 私钥，不设口令 |
| `UPLOAD_HOST_KEY` | 是 | `/etc/petalbook-updates/ssh_host_ed25519_key.pub` 中的那一行 |
| `TAILSCALE_CLIENT_ID`、`TAILSCALE_AUDIENCE` | 是 | 来自联合身份 |
| `TAILSCALE_TAG` | 是 | `tag:…` |
| `SITE_APP_CLIENT_ID`、`SITE_APP_KEY` | 是 | 用于网站的 GitHub App 的 client ID 和私钥（整个 PEM 文件）；没有它们，网站不会更新 |
| `UPDATES_SECOND_KEY` | 是 | 仅在更换密钥期间：之前的私钥，与新密钥一起签名 |
| `UPDATES_OLD_KEY` | 变量 | 仅在密钥被盗之后：它的公钥，用于读取现有的列表 |
| `UPDATES_NEW_KEY_FOR` | 变量 | 仅作例外：允许在上一个版本不认识密钥时仍然发布的那一个版本（`1.2.0`） |

名称也存为密钥，因为公开仓库的日志人人可读。工作流一开始就会说明缺少哪些。

| 环境 `signing` | 密钥 | |
|---|---|---|
| `CSC_LINK`、`CSC_KEY_PASSWORD` | 是 | macOS：Developer ID Application 证书及其私钥（.p12 的 base64）和密码 |
| `NOTARY_KEY`、`NOTARY_KEY_ID`、`NOTARY_ISSUER` | 是 | macOS：App Store Connect API 密钥（.p8 的文本）、它的 ID 和 issuer ID |
| `AZURE_TENANT_ID`、`AZURE_CLIENT_ID`、`AZURE_CLIENT_SECRET` | 是 | Windows：访问 Azure Artifact Signing |
| `WINDOWS_SIGN_ENDPOINT`、`WINDOWS_SIGN_ACCOUNT`、`WINDOWS_SIGN_PROFILE`、`WINDOWS_SIGN_PUBLISHER` | 变量 | Windows：地址、账户、证书配置和证书上的名称 |

某个系统的密钥都没有时，它的安装包不签名，构建会说明；只有一部分时构建停止。**正式发布如果没有已签名的
macOS 安装包，就会停止**，因为那样的应用无法自行更新。Windows 上没有证书也能更新，但智能应用控制和一些
杀毒软件会拦截未签名的安装程序。

## 更换密钥

列表由多把密钥签名时，应用认识其中一把就会接受。因此，如果上一个版本一把都不认识，发布就会停止。

**计划内更换**：把新密钥设为 `UPDATES_KEY`，旧密钥设为 `UPDATES_SECOND_KEY`，并在 `build/updates.json` 中用新公钥
代替旧公钥。此后列表由两把密钥签名，很久没有打开的应用也仍会接受。只要还希望这些应用跟上，就保留第二把密钥；
去掉之后，只认识旧密钥的应用会停在原来的版本。

**密钥被盗**：生成一把新的。下一个版本的 `build/updates.json` 写入新密钥和备用密钥的公钥；发布它时，`UPDATES_KEY` 用
备用密钥，`UPDATES_OLD_KEY` 用被盗密钥的公钥。之后把新密钥设为 `UPDATES_KEY`，备用密钥重新离线保存，并删除
`UPDATES_OLD_KEY`。**跳过了那个版本的应用**只认识被盗密钥和备用密钥：它会拒绝只由新密钥签名的列表，
仍然相信被盗的密钥，用户必须手动重新安装。因此要在网站上说明，并让这个由备用密钥签名的版本保留几天，再发布
下一个。

正式发布之前，逐项完成[检查清单](checklist.zh-CN.md)中关于更新的部分。
