# 更新所用的服务器

[English](README.md)

服务器提供应用更新所需的部分：一个卷、一个只能往里放文件的账号、供它使用的 sshd，以及 nginx 的一段静态配置。
服务器上不运行我们的任何程序。所有内容都**加在**主机现有服务的旁边：不改动主机自己的 sshd、nginx 或其他服务的任何
文件。发布如何到达这里，见 [`docs/updates.zh-CN.md`](../../docs/updates.zh-CN.md)。

| 文件 | 位置 |
|---|---|
| `sshd.conf` | `/etc/petalbook-updates/sshd_config` |
| `petalbook-updates-sshd.service` | `/etc/systemd/system/` |
| `nginx-http.conf` | nginx 的 `http` 块，例如 `/etc/nginx/conf.d/petalbook-updates.conf` |
| `nginx-server.conf` | 在新增的、更新专用域名的 `server` 块中 include |

## 卷

**必须有。** 否则上传账号可能写满主机其他服务所需的磁盘。用一个文件作为卷，不需要空闲分区。两个渠道各三个约 1 GB 的
版本，加上余量和以后的 Android：10 GB。以 root 执行：

```sh
fallocate -l 10G /var/lib/petalbook-updates.img
mkfs.ext4 -q -m 0 /var/lib/petalbook-updates.img
mkdir /srv/petalbook-updates
echo '/var/lib/petalbook-updates.img /srv/petalbook-updates ext4 loop,nosuid,nodev,noexec,nofail 0 2' >> /etc/fstab
systemctl daemon-reload && mount /srv/petalbook-updates
```

`nofail`：这个卷出错不会妨碍主机启动。没有挂载它时，下面的 sshd 不会启动。在支持配额的文件系统上为该账号设置配额
也可以。

## 文件夹、账号和它的 sshd

```sh
useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin petalbook-upload
usermod -p '*' petalbook-upload
install -d -o root -g root -m 755 /srv/petalbook-updates /srv/petalbook-updates/desktop /etc/petalbook-updates
install -d -o petalbook-upload -g petalbook-upload -m 755 /srv/petalbook-updates/desktop/stable /srv/petalbook-updates/desktop/beta
install -m 644 sshd.conf /etc/petalbook-updates/sshd_config
install -m 644 petalbook-updates-sshd.service /etc/systemd/system/
ssh-keygen -q -t ed25519 -N '' -f /etc/petalbook-updates/ssh_host_ed25519_key
echo 'from="100.64.0.0/10,fd7a:115c:a1e0::/48",restrict <上传密钥的公钥>' > /etc/petalbook-updates/authorized_keys
chmod 644 /etc/petalbook-updates/authorized_keys
# 然后在 sshd_config 中把 ListenAddress 改为主机在私有网络中的地址。
/usr/sbin/sshd -t -f /etc/petalbook-updates/sshd_config
systemctl daemon-reload && systemctl enable --now petalbook-updates-sshd
```

- **专用的 sshd**，只监听私有网络地址的 2022 端口：只允许这一个账号，有自己的主机密钥，停止或出错都不影响主机的
  ssh。私有网络的访问规则只向工作流开放这个端口，因此它无法访问主机自己的 ssh 和其他账号。
- `usermod -p '*'`：没有密码，但也不是“已锁定”；sshd 会拒绝已锁定的账号，即使有密钥。该账号没有主目录，主机自己的
  sshd 找不到它的密钥。
- `from=` 是 Tailscale 的地址范围；其他私有网络的地址不同。
- `/srv/petalbook-updates` 和 `desktop` 始终属于 root：chroot 目录若能被他人写入，sshd 会拒绝；
  该账号也因此不能新建别的文件夹。
- 需要时用同样的方法建立 `android/stable` 和 `android/beta`，规则已经适用。
- 默认拒绝的防火墙需要允许来自私有网络的 2022 端口。

要全部移除：停止并禁用该服务，卸载卷，再删除这些文件、`fstab` 中的那一行和该账号。

**为什么用 sftp 加 chroot，而不用 rrsync：** 它是 OpenSSH 的一部分，在 sshd 内部运行，没有 shell 和脚本，
也不需要别的软件包；把它限制在文件夹内的是内核，而不是对路径的检查；允许的请求逐项列出；改名一步
替换列表。rsync 能省去重复传输文件的相同部分，但安装包每次都是新的，没有意义。

上传密钥被盗后能做的：删除文件，或放入错误的文件。应用不会接受它们，因为列表由另一把密钥签名；
但从网站下载的人会得到这些文件。如果正式的安装包有签名，macOS 和 Windows 会显示这些文件没有我们的签名。

## nginx

- 只允许 `GET` 和 `HEAD`，只提供我们发布的文件名，不列目录。
- `updates.json` 从不缓存（`no-store`）；安装包缓存一年；错误不缓存。因此**文件有任何不同，
  就必须使用新的版本号**：nginx、CDN 和浏览器会继续按旧名称提供旧文件。
- 日志只有不含查询字符串的路径，没有网络地址。nginx 的错误日志总是包含完整请求，所以普通错误不写入。
- `/desktop/stable/download/mac` 等地址重定向到最新的文件。具体是哪个版本，由渠道文件夹中的链接
  `desktop.json` 决定，发布时一步替换；nginx 读取它指向哪里（`$realpath_root`），因此不需要重新加载。
  只有这些地址会跟随链接，而且只跟随到上传账号自己的文件。Android 的发布有自己的链接
  `android/stable/android.json`，`nginx-http.conf` 中已预留它的一行。
- 重新加载之前先运行 `nginx -t`：这里的错误会使主机上的其他网站在下次重启时无法启动。
- 两个 nginx 文件必须同时使用：第一个用到的变量由第二个设置。
- 前面的缓存（CDN）必须遵守 `Cache-Control`。有些 CDN 默认只缓存特定后缀的文件，`.AppImage` 和
  `.deb` 可能需要单独的规则。

检查：`curl -I <地址>/desktop/stable/updates.json` 显示 `no-store`，`POST` 得到 403，
`<地址>/desktop/stable/` 得到 404。第一次发布之后，
`curl -I <地址>/desktop/stable/download/mac` 显示 302、`no-store` 和文件地址。
