# 更新所用的服务器

[English](README.md)

服务器提供应用更新所需的部分：一个文件夹、一个只能往里放文件的账号，以及 nginx 的一段静态配置。
服务器上不运行我们的任何程序。发布如何到达这里，见 [`docs/updates.zh-CN.md`](../../docs/updates.zh-CN.md)。

| 文件 | 位置 |
|---|---|
| `sshd.conf` | `/etc/ssh/sshd_config.d/petalbook-updates.conf` |
| `nginx-http.conf` | nginx 的 `http` 块，例如 `/etc/nginx/conf.d/petalbook-updates.conf` |
| `nginx-server.conf` | 在更新专用域名的 `server` 块中 include |

## 文件夹和账号

以 root 执行：

```sh
useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin petalbook-upload
install -d -o root -g root -m 755 /srv/petalbook-updates /srv/petalbook-updates/desktop
install -d -o petalbook-upload -g petalbook-upload -m 755 /srv/petalbook-updates/desktop/stable /srv/petalbook-updates/desktop/beta
echo 'restrict <上传密钥的公钥>' > /etc/ssh/petalbook-upload.keys
chmod 644 /etc/ssh/petalbook-upload.keys
sshd -t && systemctl reload ssh
```

- `/srv/petalbook-updates` 和 `desktop` 始终属于 root：chroot 目录若能被他人写入，sshd 会拒绝；
  该账号也因此不能新建别的文件夹。
- 需要时用同样的方法建立 `android/stable` 和 `android/beta`，规则已经适用。
- sshd 的主配置必须包含 `sshd_config.d`，并保留通常就有的 `Subsystem sftp …` 一行；没有这一行，sshd 在
  读到我们的规则之前就会拒绝 sftp。如果设置了 `AllowUsers` 或 `AllowGroups`，要加上该账号。
- Tailscale 自带的 ssh（“Tailscale SSH”）不读取 sshd 的规则，不得由它响应该账号。
- 空间：每个渠道两个版本，每个约 1 GB，发布过程中再多一个版本。该账号可以写满文件夹所在的磁盘；
  使用单独的卷可以避免影响其他服务。

**为什么用 sftp 加 chroot，而不用 rrsync：** 它是 OpenSSH 的一部分，在 sshd 内部运行，没有 shell 和脚本，
也不需要别的软件包；把它限制在文件夹内的是内核，而不是对路径的检查；允许的请求逐项列出；改名一步
替换列表。rsync 能省去重复传输文件的相同部分，但安装包每次都是新的，没有意义。

上传密钥被盗后能做的：删除文件，或放入错误的文件。应用不会接受它们，因为列表由另一把密钥签名；
但从网站下载的人会得到这些文件。如果正式的安装包有签名，macOS 和 Windows 会显示这些文件没有我们的签名。

## nginx

- 只允许 `GET` 和 `HEAD`，只提供我们发布的文件名，不列目录。
- `updates.json` 从不缓存（`no-store`）；安装包的内容不会在同一名称下改变，缓存一年；错误不缓存。
- 日志只有不含查询字符串的路径，没有网络地址。nginx 的错误日志总是包含完整请求，所以普通错误不写入。
- `/desktop/stable/download/mac` 等地址重定向到最新的文件。具体是哪个版本，由渠道文件夹中的链接
  `desktop.json` 决定，发布时一步替换；nginx 读取它指向哪里（`$realpath_root`），因此不需要重新加载。
  只有这些地址会跟随链接，而且只跟随到上传账号自己的文件。Android 的发布有自己的链接
  `android/stable/android.json`，`nginx-http.conf` 中已预留它的一行。
- 两个 nginx 文件必须同时使用：第一个用到的变量由第二个设置。
- 前面的缓存（CDN）必须遵守 `Cache-Control`。有些 CDN 默认只缓存特定后缀的文件，`.AppImage` 和
  `.deb` 可能需要单独的规则。

检查：`curl -I <地址>/desktop/stable/updates.json` 显示 `no-store`，`POST` 得到 403，
`<地址>/desktop/stable/` 得到 404。第一次发布之后，
`curl -I <地址>/desktop/stable/download/mac` 显示 302、`no-store` 和文件地址。
