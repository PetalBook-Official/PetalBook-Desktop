# The server of the updates

[中文](README.zh-CN.md)

What a server needs to hand out the app's updates: a volume, an account that may only
put files there, an sshd for it, and a static part of nginx. No program of ours runs on
it. Everything is **added beside** what the host runs already: no file of the host's own
sshd, nginx or other services is changed. How a release gets there is in
[`docs/updates.md`](../../docs/updates.md).

| File | Goes to |
|---|---|
| `sshd.conf` | `/etc/petalbook-updates/sshd_config` |
| `petalbook-updates-sshd.service` | `/etc/systemd/system/` |
| `nginx-http.conf` | nginx's `http` block, for example `/etc/nginx/conf.d/petalbook-updates.conf` |
| `nginx-server.conf` | included in a new `server` block of the updates' own name |

## The volume

**Not optional.** The upload account could otherwise fill the disk that the host's other
services need. A file as a volume needs no free partition. Three versions of about 1 GB
in each of the two channels, with some room, and later Android: 10 GB. As root:

```sh
fallocate -l 10G /var/lib/petalbook-updates.img
mkfs.ext4 -q -m 0 /var/lib/petalbook-updates.img
mkdir /srv/petalbook-updates
echo '/var/lib/petalbook-updates.img /srv/petalbook-updates ext4 loop,nosuid,nodev,noexec,nofail 0 2' >> /etc/fstab
systemctl daemon-reload && mount /srv/petalbook-updates
```

`nofail`: a fault of this volume does not stop the host's start. The sshd below does not
start without it. A quota for the account on a file system that has quotas does as well.

## The folder, the account and its sshd

```sh
useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin petalbook-upload
usermod -p '*' petalbook-upload
install -d -o root -g root -m 755 /srv/petalbook-updates /srv/petalbook-updates/desktop /etc/petalbook-updates
install -d -o petalbook-upload -g petalbook-upload -m 755 /srv/petalbook-updates/desktop/stable /srv/petalbook-updates/desktop/beta
install -m 644 sshd.conf /etc/petalbook-updates/sshd_config
install -m 644 petalbook-updates-sshd.service /etc/systemd/system/
ssh-keygen -q -t ed25519 -N '' -f /etc/petalbook-updates/ssh_host_ed25519_key
echo 'from="100.64.0.0/10,fd7a:115c:a1e0::/48",restrict <the public half of the upload key>' > /etc/petalbook-updates/authorized_keys
chmod 644 /etc/petalbook-updates/authorized_keys
# Then the host's address in the private network as ListenAddress in sshd_config.
/usr/sbin/sshd -t -f /etc/petalbook-updates/sshd_config
systemctl daemon-reload && systemctl enable --now petalbook-updates-sshd
```

- **An sshd of its own**, on port 2022 of the private address only: it lets in this one
  account, has its own host key, and stops or fails without touching the host's ssh. The
  access rule of the private network opens this port for the workflow and no other,
  so the workflow never reaches the host's own ssh, where other accounts are.
- `usermod -p '*'`: no password, but not "locked" either; sshd refuses a locked account
  even with a key. The host's own sshd finds no key for it, as it has no home.
- `from=` holds the addresses of Tailscale; another private network has others.
- `/srv/petalbook-updates` and `desktop` stay root's: sshd refuses a chroot that
  others can write to, and the account can make no other folder.
- `android/stable` and `android/beta` are made the same way when they are needed; the
  rules hold for them already.
- A firewall that is closed by default has to let port 2022 in from the private network.

To take it all away: stop and disable the service, unmount, and remove these files, the
line in `fstab` and the account.

**Why sftp with a chroot, and not rrsync:** it is a part of OpenSSH and runs inside
sshd, so there is no shell, no script and no further package; the kernel, not a check
of paths, keeps it in the folder; and the requests it may make are listed one by one.
Its rename replaces the list in one step. rsync would save sending parts of files,
which does not matter for packages that are new each time.

What a stolen upload key can do: remove files or put wrong ones there. No app takes
them, as the list is signed with another key; but someone who downloads from the website
would get them. macOS and Windows then show no signature of ours, where there is one.

## nginx

- `GET` and `HEAD` only, only the names we publish, no listing.
- `updates.json` is never kept (`no-store`); a package is kept for a year; an error is
  not kept. So **files that differ need a new version number**: nginx, a CDN and
  browsers go on giving the old ones under the old name.
- The log has the path without the query string and no network address. nginx's error
  log always holds the whole request, so ordinary mistakes are not written there.
- `/desktop/stable/download/mac` and the like redirect to the newest file. Which one it
  is says a link, `desktop.json`, in the channel's folder, which a release replaces in
  one step; nginx reads where it points (`$realpath_root`), so nothing is reloaded.
  Links are followed there only, and only to files of the upload account. The Android
  release has its own link, `android/stable/android.json`; its line in
  `nginx-http.conf` is prepared.
- Try with `nginx -t` before the reload: a mistake here would stop the host's other sites
  at the next restart.
- Both files are needed together: the first uses names that the second sets.
- A cache in front (a CDN) has to follow `Cache-Control`. Some keep only files with
  certain endings by themselves: `.AppImage` and `.deb` may need a rule.

Try it: `curl -I <address>/desktop/stable/updates.json` says `no-store`, a `POST` gets
403, and `<address>/desktop/stable/` gets 404. After the first release
`curl -I <address>/desktop/stable/download/mac` says 302, `no-store` and the file.
