# The server of the updates

[中文](README.zh-CN.md)

What a server needs to hand out the app's updates: a folder, an account that may only
put files there, and a static part of nginx. No program of ours runs on it. How a
release gets there is in [`docs/updates.md`](../../docs/updates.md).

| File | Goes to |
|---|---|
| `sshd.conf` | `/etc/ssh/sshd_config.d/petalbook-updates.conf` |
| `nginx-http.conf` | nginx's `http` block, for example `/etc/nginx/conf.d/petalbook-updates.conf` |
| `nginx-server.conf` | included in a `server` block of the updates' own name |

## The folder and the account

As root:

```sh
useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin petalbook-upload
install -d -o root -g root -m 755 /srv/petalbook-updates /srv/petalbook-updates/desktop
install -d -o petalbook-upload -g petalbook-upload -m 755 /srv/petalbook-updates/desktop/stable /srv/petalbook-updates/desktop/beta
echo 'restrict <the public half of the upload key>' > /etc/ssh/petalbook-upload.keys
chmod 644 /etc/ssh/petalbook-upload.keys
sshd -t && systemctl reload ssh
```

- `/srv/petalbook-updates` and `desktop` stay root's: sshd refuses a chroot that
  others can write to, and the account can make no other folder.
- `android/stable` and `android/beta` are made the same way when they are needed; the
  rules hold for them already.
- sshd's main configuration must include `sshd_config.d` and have its usual line
  `Subsystem sftp …`; without that line sshd refuses sftp before it looks at our
  rules. If it has `AllowUsers` or `AllowGroups`, add the account.
- The ssh of Tailscale itself ("Tailscale SSH") does not read sshd's rules. It must
  not answer for this account.
- Room: two versions of each channel, about 1 GB each, and one more while a release
  goes up. The account can fill the disk the folder is on; a volume of its own avoids
  that.

**Why sftp with a chroot, and not rrsync:** it is a part of OpenSSH and runs inside
sshd, so there is no shell, no script and no further package; the kernel, not a check
of paths, keeps it in the folder; and the requests it may make are listed one by one.
Its rename replaces the list in one step. rsync would save sending parts of files,
which does not matter for packages that are new each time.

What a stolen upload key can do: remove files or put wrong ones there. No app takes
them, as the list is signed with another key.

## nginx

- `GET` and `HEAD` only, only the names we publish, no listing.
- `updates.json` is never kept (`no-store`); a package never changes under its name and
  is kept for a year; an error is not kept.
- The log has the path without the query string and no network address. nginx's error
  log always holds the whole request, so ordinary mistakes are not written there.
- A cache in front (a CDN) has to follow `Cache-Control`. Some keep only files with
  certain endings by themselves: `.AppImage` and `.deb` may need a rule.

Try it: `curl -I <address>/desktop/stable/updates.json` says `no-store`, a `POST` gets
403, and `<address>/desktop/stable/` gets 404.
