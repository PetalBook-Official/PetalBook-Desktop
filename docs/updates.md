# The app updates itself

[中文](updates.zh-CN.md)

The app looks for a new version by itself, fetches it quietly and, once it is
ready, offers a restart. Nobody is asked anything, and it never restarts by
itself. This describes the desktop app only; how the web app shows it is Core's.

## The updater is our own

| | electron-updater 6.8 (the stable line) | Our own |
|---|---|---|
| Who is believed | the server: the list with the hashes is not signed (that comes with version 7, an alpha). An AppImage has no check beyond it | a key built into the app |
| An old list served again | not noticed | refused |
| A version that does not start | nothing | the one before comes back |
| An interrupted download | starts again | goes on |
| What is sent | an identifier of the installation | platform, architecture, version |
| Only the difference | yes | no: whole files (105 to 140 MB) |

What is hard to get right stays with the packager and the system: the NSIS
installer replaces the app on Windows, Electron's `autoUpdater` (Squirrel.Mac)
on macOS. Ours is the list, the download, the checks and the way back
(`src/main/updates/`). It needs no further package. Fetching only the difference
can be added later without a change to the list's meaning for older apps.

## The address and the keys

`build/updates.json` holds the address and the public keys; both are compiled in.
While its address is `null` the app has no updater, and the release check refuses
to release it: a version that cannot update itself would stay behind for good.

- The address holds a folder for each channel, and the version decides which one a
  build looks at: `1.2.0` at `<address in the file>/stable`, `1.2.0-rc.1` at
  `…/beta`. Below, `<address>` is that folder.
- The address is https. Redirects are not followed, except those of GitHub (below). It has nothing to do with
  the server an account is on, and no page or server can change it.
- `second` is the releases page of the repository on GitHub, for when our address fails (below, "When our server fails").
- For trials `PETALBOOK_UPDATES='{"address":"http://localhost:8000","keys":["…"]}'`
  at build time replaces the file. It takes this computer's own address only and
  marks the build as a development build, which a release refuses.
- Several keys may be listed, so that a new one can be brought in (below, "Changing the
  key").

## The list

`<address>/updates.json`, at most 1 MiB:

```json
{ "signed": "<the list, as text>", "signatures": ["<base64>"] }
```

A signature is Ed25519 over the bytes `petalbook-desktop-updates-v1\n` followed by
the text of `signed`. One signature by one of the app's keys is enough. The text:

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

- A package is at `<address>/<name>`; a name holds letters, digits, `.`, `_`
  and `-` only.
- `channel` is `stable` or `beta`. A list is taken only by apps of that channel, so one
  that is copied to the other address is refused.
- `serial` grows with every list, in each channel by itself, up to 1,000,000. A list with a smaller one than the app has seen
  is refused. The app knows the number from its own state and from the last list,
  which it keeps, so losing one of them does not matter.
- A version is three numbers, or a candidate for them (`1.2.0-rc.1`), which comes
  before `1.2.0`. Only one higher than the running one is taken, and this is looked at
  again just before it is installed. Candidates are in the list of `beta` only.
- `system`, when given, is the oldest system version it runs on; an older system
  is offered the newest release that suits it.
- The list names the newest release and the one before; older ones leave it with their
  packages. The way back on Windows and macOS is the
  package of the version that runs. A release that is taken out is no longer
  offered; its download is ended, and one already downloaded or ready is dropped, as
  soon as a check has read the list (on macOS not once it is ready: the system has it
  then).

### When our server fails

Then the same list and the same packages are taken from the release on GitHub:

| | Address |
|---|---|
| The list | `<second>/latest/download/updates-stable.json` |
| A package | `<second>/download/v<version>/<name>` |

- Ours is asked first every time, for the list and for each package. GitHub is asked only
  when ours cannot be reached, answers with an error or a redirect, has a certificate
  that is not valid, gives a list or a package that is refused, sends nothing for a
  minute, or stays below 16 KB/s for ten minutes on end. GitHub is slow in mainland
  China (0.05 to 0.17 MB/s measured), so an address of ours that is only somewhat slow is
  kept. An error of this computer, such as a full disk, is no reason.
- The same limits hold for GitHub. When it is given up too, what has arrived stays, and the
  next check begins with ours.
- A package that was refused is not fetched again from the same source for a day, or until
  there is a list with another number (or the app starts anew).
- **Where a file comes from proves nothing.** The list from GitHub needs the same signature
  and channel and a number that is not lower than the one seen, a package the same size and hash.
- A download goes on at GitHub where it stopped, and the hash of the whole decides; if it
  is wrong, all of it is fetched once more. When a later check reaches our list again
  while a package is still on its way from GitHub because ours was away or too slow, the download
  goes back to ours.
- GitHub leads on to another host for files. Only `github.com` and its hosts for the
  files of releases are asked (`scripts/updateSource.ts`), only over https; a redirect to
  any other is not followed. They get the same few headers as our server, no cookie and
  nothing about the person. If GitHub moves its files to a new host, installed apps have no
  second source until their next update.
- **`beta` has no second source.** `latest` on GitHub is never a pre-release, and the
  newest pre-release can be found only through GitHub's API, which limits requests.
- The person is told nothing of it. If both fail, the app says what was wrong with ours.

Not covered: someone who controls the address or the network can withhold a new
list, which looks the same as being offline. The time of the last check that
worked is in the state below.

## What happens

1. 30 seconds after the start and then every 4 hours the list is fetched. After
   a failure it is tried again after 10 minutes, then at growing intervals up to 4
   hours. Failures of the list and of a package are counted apart: a good list does
   not make a package that fails be fetched sooner.
2. The package goes into the folder `updates` of the app's data. An interrupted
   download goes on where it stopped, also after a restart and after an error of the
   server. On a metered connection (known on Windows, and on Linux with
   NetworkManager) the app only says that there is a version, until the person asks
   for it.
3. Size and SHA-512 are compared with the signed list. What differs is deleted.
   Nothing is run or handed on before, and the hash is taken again right before
   the installation.
4. The version is made ready (below), and the app says so.
5. **Restart to update** goes the way of Quit: unfinished downloads are asked
   about, unsent text is sent or kept, windows are closed, the engine stops.
   Whoever keeps a window open there cancels the restart. Afterwards every
   window opens with its page where it was. Not pressed, the version is installed
   at the next quit, and the next start is an ordinary one. When the system ends
   the session nothing is installed (except on macOS); that waits for the next quit.

What is sent is a request for these files with
`User-Agent: PetalBook/<version> (<os>; <arch>)`: no cookie, no identifier, no
language, nothing about accounts or pages. As with every request, the server
sees the network address it comes from.

## By system

| | How | Only tells |
|---|---|---|
| Linux, AppImage | The new file is placed beside the old one (under a name of its own for each data folder), started once out of sight with an empty data folder (`--smoke-test`) and, if that works, takes the old one's name with one rename. The file's name stays as it is, also with a version in it, because shortcuts point there | its folder cannot be written |
| Linux, .deb | | always: the system's package tool installs it |
| Windows | The installer is started once out of sight as soon as it is there (`--start-only`, which ends at once), because Windows looks through a new program at its first start, for half a minute at times. Then it runs silently (`/S /currentuser --updated`, `--force-run` for a restart) | installed for all users, or the folder cannot be written |
| macOS | Squirrel.Mac takes the zip from an address on this computer | the build has no Developer ID signature, it runs from the disk image, or the folder cannot be written |

**The chip on macOS.** What people download is one disk image for Apple silicon and
Intel. The updates are a zip for each chip, half as large: with its first update the
app becomes the one for its chip. An app for Intel that Apple silicon translates gets
the zip for Apple silicon.

**macOS needs a signed build.** Squirrel.Mac takes a version only if it satisfies
the code signature of the running one, which an ad hoc signature never does. Until
there is a certificate the app on macOS only tells.

**The window during a restart on Windows.** Replacing the app takes half a minute to a
minute, so a small window says "Updating PetalBook" meanwhile (`build/updating.nsh`).

- It is the new version's installer once more, started with `--start-only --updating`:
  the file has just been checked, Windows has looked through it, and it lies outside
  the folder that is replaced. electron-builder's own progress window was not taken: it
  is the whole wizard, in the language of Windows, without a dark look, and it ends
  with the installer, before the app is there.
- The app passes texts, theme and place on in variables of the environment
  (`PETALBOOK_…`, `showWhile` in `install.ts`). Closing the window changes nothing.
- It has the corners and the shadow of a dialog in the app, on Windows 10 too and
  without a graphics driver, where Windows itself rounds nothing: it is one picture
  with an alpha for each pixel, drawn once with GDI+, a part of Windows, at the
  screen's scale. After that only the line is drawn. With the animations of Windows
  turned off there is no line and no fade, and the window is that much lower. A click
  on the shadow does not reach what is behind it.
- Its title is the window's name, and the second line is there as text, for a screen
  reader.
- It goes when a window of the app is on the screen. When the installer ends with an
  error, or no window comes within 90 seconds of its end, or after 10½ minutes in all,
  it goes too and starts the app that is there, old or new. When there is none left it
  says that PetalBook must be installed again, in an ordinary message box of Windows,
  which the keyboard and a screen reader can use as it is.
- It comes with a restart and with the way back, never when a version is installed at
  quit.

**What the installer leaves out when the app replaces itself** (`build/installer.nsh`,
`build/extract.nsh`): it sees from the app's files whether the app still runs, where
electron-builder starts PowerShell six times (20 s), and it unpacks right into the
emptied folder instead of unpacking and then copying.

"Only tells" means: the state says that there is a version and the menu opens the
project page. Nothing is downloaded.

Later versions must keep `--smoke-test` with `--data-root`, and `smoke.json` with
its `ok` and `late` (only the time ran out), and in the Windows installer
`--start-only`, `--updating` with its variables, and the file `start` beside it
(below): the version before relies on them.

## When it goes wrong

- No network, a refused list, a full disk, a package that differs: the running
  version goes on, and it is tried again later.
- A version whose trial start fails twice is left out. What is not its fault does
  not count: a full disk or another error of a file, a trial that ran out of time or
  was ended from outside, an AppImage that was replaced since the app started.
- An installation that did not take place is tried three times, then this version
  is left out. It does not count when the new file is missing or has changed.
- **A version that fails to start twice is replaced by the one before, and is not
  offered again** (a later one is). A start is counted before anything else of the
  app runs, and counts as a success 10 seconds after the version has shown what it
  needs:
  - With this computer's pages in front: the engine has started and the page is there.
  - With the account in front: its page is there, and not only the grey bars it shows until
    then, or what it says above them meanwhile (that the app was updated, that loading takes long). It is also there without a network and with nobody signed in. And then the engine of this computer's pages has
    started and answered, although nobody asked for these pages. Only a version on trial
    starts it for that, no ordinary start does, and it stays until the app ends.

  Quitting earlier counts as neither, and so does a page that is still waiting for a
  server that does not answer. When that lasts, the page shows the sign-in instead, and
  the version counts as started, as it does without a network. Signing out changes nothing. An engine that does not start,
  or a page of the account that has not come after 60 seconds, is a failed start; with the
  account in front nothing is said of the engine then. An engine that ends within the 10
  seconds is a failed start too, and Restart in the window that says so is the next one.
  When the second start fails while the app can still say so (the engine does not start or
  does not stay, or the account's page does not come), it goes back at once; otherwise at the
  third start.
- Going back is tried twice, also when the app cannot replace itself at that moment
  (its folder has become read-only). After that the version starts as it is and says
  what is wrong.
- As long as going back is possible, no further version is fetched. When it is not
  (nothing to go back to, or tried twice), a later version is taken as usual, as it
  may be the repair.
- For this the version before is kept until the new one has started: on Linux a
  copy of the file, on Windows its installer (the one electron-builder's installer
  leaves in `%LOCALAPPDATA%\petalbook-desktop-updater`), on macOS its zip. If it is
  not there it is fetched first, with the same checks. A running version that the
  list does not hold is updated without a way back.

Limits:

- On Windows and macOS a version whose program does not even get as far as our
  first line cannot bring the old one back. On Linux the trial start catches it.
- Going back brings back the program, not the data. **A version must leave the
  data readable for the one before it**, at least until it has started once. That
  is a rule for the engine, not something the shell can check.
- Opened on Windows while its installer is at work (up to half a minute after quitting),
  the app ends at once and leaves the file `start` beside the installer, which then
  opens the new version. For some seconds there is no program file at all: Windows
  then says that the shortcut has a problem. Later it works.
- A restart on Windows takes half a minute to a minute, most of it Windows looking
  through the new program at its first start. The window above is there from about a
  second after the last one closed; on a busy disk it took 6 seconds, as the
  installer's hash is taken first.
- Opened after a quit while the installer works, the app shows nothing until the new
  version opens (about 15 s, then its first start).
- A program that runs with the person's rights can change the app and its folder.
  The checks protect the way from us to the computer, not against that.

## For the web app (Core)

Calls of `window.petalbookShell` (bridge 1; listed in `calls`, so an older app
is recognized by their absence). None takes a payload.

| Call | Answer |
|---|---|
| `update.state` | the state below |
| `update.check` | looks now; answers with the state when the look is over, not the download |
| `update.download` | downloads what was only told because of a metered connection; answers with the state at once |
| `update.restart` | restarts into the version that is ready. `denied` when none is, or when the window is not in front. The answer may not arrive, as the page is closed |

The event `update.changed` carries the state whenever it changes, to every window.

```ts
interface UpdateState {
  // self: the app updates itself. tell: it only says that there is a version.
  // off: this build has no updater; show nothing.
  mode: 'self' | 'tell' | 'off'
  step: 'none' | 'checking' | 'available' | 'downloading' | 'ready'
  // The running version.
  version: string
  // The new one, from 'available' on; otherwise null.
  next: string | null
  // 0 to 1 while downloading, otherwise null.
  progress: number | null
  // The last look that worked, ms since 1970, or null.
  checkedAt: number | null
  // Why the last look or download did not work, or null. offline: no answer.
  // refused: signature, serial or hash. space: the disk is full.
  problem: 'offline' | 'refused' | 'space' | 'failed' | null
  // 'available' in mode self: waits for update.download.
  metered: boolean
  // The version that did not start and was replaced by this one, or null.
  returnedFrom: string | null
}
```

- The foot of the sidebar shows a line with a button only at `step: 'ready'`.
- Settings > About shows `version`, `checkedAt`, a button for `update.check`, and
  what `step`, `problem` and `returnedFrom` say. At `available` in mode `tell` it
  says that a version exists; in mode `self` (metered) it offers `update.download`.
- While a newer version than the ready one is downloaded, `ready` stays.

Until then the menu has it: Help (macOS: the app's menu) > Check for Updates…,
and, when it applies, Restart to Update, Download Update or Get the New Version.
Only this menu item, chosen by a person, answers with a message box.

## How a release goes out

1. Push the tag `v1.2.0` or `v1.2.0-rc.1`, on main. It alone gives the version:
   `package.json` is not edited, and what it says there is only the version of builds
   without a tag.
2. `build.yml` builds and signs, and makes a **draft** on GitHub with the
   packages and `SHA256SUMS`; a candidate is marked as a pre-release. Nobody sees it yet.
   It tests nothing again: it stops unless main passed on the same commit.
3. Try the packages, write the text, press **Publish**. This is the only step by hand.
4. `publish.yml` starts by itself. A pre-release goes to `beta`. A release goes to
   `stable`, and then to `beta` too, so that those who try candidates get it; only if a
   later candidate is out does `beta` stay as it is. For each channel it
   - checks the tag (on main), the files (all systems, `SHA256SUMS`), that the version
     is higher than the one in the channel, that `build.yml` made the files from this tag
     (GitHub's attestation), and that this version and the one before know the signing key;
   - uploads the packages and reads them back through the public address with the
     app's own code;
   - signs the list and puts it in place with one rename. From here the apps see it;
   - then turns the fixed download addresses (below) to this version, all in one step;
   - reads the list and these addresses back and removes all but this version and the
     one before.

   At the end the signed lists are attached to the release on GitHub, the one of `stable`
   also to the newest release, where the apps look when our server fails. The packages
   are there since the draft, so no list is there without them. Until then, and after a
   run that failed, the newest release has no list, and the apps have no second source.
   A list there is never replaced by one with a lower number (`scripts/attachLists.ts`).
   Do not delete the release of the version before or of a withdrawn one: its packages,
   or the list without it, are taken from there. Leave the newest version as GitHub's "Latest".

**When it fails**, the version before stays in use until the list is replaced, and all is
well after it. Start it again: Actions > Publish > Run workflow, and choose the
**tag** under "Use workflow from". What is right already is not touched. A version that
is out is not changed: **files that differ need a new version number**, also after a
failed run, because the caches in between keep a file for a year under its name.

**To withdraw a version**: Actions > Publish > Run workflow, its tag, and tick
"Withdraw". The list, the fixed addresses and `desktop.json` go back to the version
before, in `beta` too. Whoever has it already keeps it; only a higher version reaches
them, so publish one soon. If a channel has no version before, that is the only way.
The list on GitHub is renewed as soon as the new one is on our server, also when the run
fails after that; start it again all the same.

**When our server is down**, the workflow cannot withdraw anything, and apps take the version
from GitHub. By hand: open the newest release on GitHub, Edit, and delete
`updates-stable.json` from it (not the packages, and not the release). From then on an app that
cannot reach our server finds no list and stays as it is. One that is downloading the version
goes on, and one that has it ready installs it. Do not start old runs of Publish again
meanwhile, as they would put a list back. Our server still offers the version when it returns:
run Withdraw at once then, which also puts the new list on GitHub.

If the server has lost its list, the numbers go on from the lists attached to the
releases (`updates-stable.json`, `updates-beta.json`). So keep these, and leave "immutable releases" off in the repository's
settings, as the list is attached after publishing.

**Fixed download addresses**, for the website: `<address>/download/mac`, `windows`,
`linux-appimage` and `linux-deb` answer with a redirect (302, never cached) to the
newest file of the channel under its full name. `<address>/download/desktop.json` says
which it is:
`{"version":"1.2.0","files":{"mac":{"size":…},"windows":{…},"linux-appimage":{…},"linux-deb":{…}}}`.
A release that fails before the switch leaves them as they were, and the files they
lead to are never removed. The Android release has its own, below `android/`.
After a stable release the workflow starts that of the website, which shows version and
size. If this fails the release is out all the same; the summary of the run says so.

On macOS people download one `mac-universal.dmg`. The app updates itself with the zip
of its processor; one for Intel that runs translated on Apple silicon takes that for
Apple silicon.

The same without GitHub, into a folder, with an address of this computer:
`node scripts/publish.ts --tag v1.2.0 --prerelease false --files <folder> --to <folder>`
with `UPDATES_KEY` and `PETALBOOK_UPDATES` set (the head of the script). The folder holds
`stable` and `beta`.

### The server of a release

An app speaks to one server, which is compiled in. Nothing of the installed app changes
it: no switch, no variable, no file.

| | Server | |
|---|---|---|
| Candidate, `1.2.0-rc.1` | `PETALBOOK_ORIGIN` where it is built, `https://…`; on GitHub the secret `TEST_SERVER` | refused without it |
| Any other version, also a package or `npm start` of one's own | the one in `build/server.json` | refused when `PETALBOOK_ORIGIN` names another |
| Development build, "PetalBook Dev" | `PETALBOOK_DEV_SERVER` ([README](../README.md)) | an app of its own, which no release replaces |

- The address of a candidate is in no file of the repository and in no log. **Whoever has
  the package can read it there**: the workflow's own copy is kept for one day, and a
  published candidate is for everybody.
- A candidate and a release are the same app with the same data folder, as one updates to
  the other. What the device keeps of an account (the sign-in, cookies, texts that were
  not sent, kept spaces) belongs to its server. When the next version is for another
  one, the person signs in there; the new server gets nothing of the one before, and
  nothing of that is deleted. It is there again with a version for that server. Until
  then its server is told nothing either: a device signed out without a network stays in
  the list there. This computer's pages are the same in both.
- The pages of the account need the interface with the official server's defaults, the
  file `petalbook-web-official-<tag>.tar.gz` of a Core release. Without it in `core.json`
  a candidate and a release are refused.
- To try a packaged candidate on this computer, together with `PETALBOOK_UPDATES`
  `PETALBOOK_ORIGIN` may be `http://127.0.0.1:<port>`. The release check refuses such a
  package.

A candidate made by hand: `npm version --no-git-tag-version 1.2.0-rc.1` (not to be
committed), then `PETALBOOK_ORIGIN=https://… npm run package -- --linux`.

## What has to be set up once

1. **Two keys**: one for every day and a spare one, which stays offline.
   `openssl genpkey -algorithm ed25519 -out updates-key.pem` makes one;
   `node scripts/updateList.ts key --key updates-key.pem` prints its public half.
   Both public halves and the address go into `build/updates.json`. Without a key that
   is in there no installed app can be updated again.
2. **The server**: [`deploy/updates/`](../deploy/updates/README.md).
3. **The private network** (Tailscale): a tag for the runner; an access rule that lets
   this tag reach the port of the updates' own sshd (2022) on that one host and nothing
   else, not the host's own ssh; a federated identity for
   GitHub Actions with the scope `auth_keys` and this tag, for the subject of this
   repository's environment `release`. It takes the place of a lasting secret.
4. **The website** (can be left out): a GitHub App of the organization with the one
   permission "Actions: Read and write", installed on the website's repository only.
5. **GitHub**: the environments `release` and `signing`, both with "Selected branches and
   tags" and only the tag rule `v*`. Make them before the first tag: GitHub makes one
   that is missing by itself, without the rule. A ruleset for tags `v*` in the
   repository with **Restrict creations**, updates and deletions, and only the owner
   allowed past it: whoever can make such a tag reaches the environments.

   Optional: **a required reviewer** on both environments. Then the owner presses
   Approve before the keys can be used, once for the build and once each for publishing
   and for renewing the website. It buys this: someone who can push a tag or publish a
   release, with a stolen token for example, still cannot sign anything. It does not help
   against someone who has the owner's own account.

| Environment `release` | Secret | |
|---|---|---|
| `UPDATES_KEY` | yes | the everyday private key, the whole PEM file |
| `UPLOAD_HOST` | yes | the server's name or IPv4 address in the private network |
| `UPLOAD_PORT` | yes | the port of the updates' own sshd, 2022 |
| `UPLOAD_USER` | yes | `petalbook-upload` |
| `UPLOAD_KEY` | yes | the private ssh key of the account, without a passphrase |
| `UPLOAD_HOST_KEY` | yes | the line of `/etc/petalbook-updates/ssh_host_ed25519_key.pub` |
| `TAILSCALE_CLIENT_ID`, `TAILSCALE_AUDIENCE` | yes | of the federated identity |
| `TAILSCALE_TAG` | yes | `tag:…` |
| `SITE_APP_CLIENT_ID`, `SITE_APP_KEY` | yes | the client ID and a private key (the whole PEM file) of the GitHub App for the website; without them the website is not renewed |
| `UPDATES_SECOND_KEY` | yes | only while a key is changed: the private key before, which signs too |
| `UPDATES_OLD_KEY` | variable | only after a key was stolen: its public half, to read the list in place |
| `UPDATES_NEW_KEY_FOR` | variable | only as an exception: the one version (`1.2.0`) that may be published although the version before does not know the key |

Names are secrets too because the logs of a public repository can be read by everyone.
The workflow says at its start what is missing.

| Environment `signing` | Secret | |
|---|---|---|
| `CSC_LINK`, `CSC_KEY_PASSWORD` | yes | macOS: the Developer ID Application certificate with its key, as .p12 in base64, and its password |
| `NOTARY_KEY`, `NOTARY_KEY_ID`, `NOTARY_ISSUER` | yes | macOS: the App Store Connect API key (the text of the .p8), its ID and the issuer's |
| `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | yes | Windows: access to Azure Artifact Signing |
| `WINDOWS_SIGN_ENDPOINT`, `WINDOWS_SIGN_ACCOUNT`, `WINDOWS_SIGN_PROFILE`, `WINDOWS_SIGN_PUBLISHER` | variable | Windows: address, account, certificate profile and the certificate's name |
| `TEST_SERVER` | yes | the address of the server for candidates, `https://…`; not used for a release |

Without those of a system its packages are not signed and the build says so; with only a
part of them it stops. **A stable release without a signed macOS package stops**, as
that app could not update itself. Without a certificate updating works on Windows, but
Smart App Control and some virus scanners stop unsigned installers.

## Changing the key

An app takes a list if it knows one of the keys that signed it. So a release stops when
the version before knows none of them.

**Planned**: enter the new key as `UPDATES_KEY` and the old one as
`UPDATES_SECOND_KEY`, and write the new public half into `build/updates.json` in place
of the old one. Lists are signed with both from then on, so that an app that was not
opened for a long time still takes them. Leave the second key there as long as such
apps should come along; an app that knows only the old key stays behind afterwards.

**Stolen**: make a new key. The next version has the new and the spare one in
`build/updates.json`; it is published with the spare one as `UPDATES_KEY` and the public
half of the stolen one as `UPDATES_OLD_KEY`. Afterwards enter the new one as
`UPDATES_KEY`, keep the spare one offline again and remove `UPDATES_OLD_KEY`. **An app that
skipped that version** knows only the stolen and the spare key: it refuses lists that
are signed with the new one alone, still believes the stolen one, and has to be
installed again by hand. So say it on the website, and leave the release signed with the
spare key in place for some days before the next one.

Before a stable release go through the update rows of [the checklist](checklist.md).
