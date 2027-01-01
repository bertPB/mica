# The server on a Windows PC

The mica server needs Linux. On a Windows PC it runs in WSL 2, in a distribution of its own called
`mica-server`. The [desktop app](desktop.md) sets it up at its first start. This describes what is in
it, how it is built, what controls it, and how to test it.

You need Windows 11 on an Intel or AMD processor, with virtualization turned on.

## Remove it

In the app, use Settings > General > Server on this PC > Remove. Your conversations, settings and projects
stay unless you tick the box, and setting up a server again finds them.

Uninstalling the app stops the server and its start at sign-in, and leaves everything in it on your disk, in
`%LOCALAPPDATA%\mica-server`. To delete that afterwards, **conversations and repositories included**, run
this in PowerShell:

```powershell
wsl --unregister mica-server
Remove-Item -Recurse "$env:LOCALAPPDATA\mica-server"
```

WSL itself stays in both cases, because other programs may use it. Without any, remove "Windows Subsystem for
Linux" in Settings > Apps.

## Build it

On Debian or Ubuntu, with [Bun](https://bun.sh) 1.4.5 and an account that can use `sudo`:

```bash
sudo apt-get install unzip xz-utils mmdebstrap debian-archive-keyring
bun scripts/build-local-server.ts out
```

This takes about six minutes and needs 3 GB of free space. `out` then holds:

| File | Size | On disk | |
| --- | --- | --- | --- |
| `mica-server-base.tar.xz` | 91 MB | 477 MB | Debian with git, GitHub's `gh`, Python and Node. Downloaded once. |
| `mica-server-bundle.tar.xz` | 147 MB | 642 MB | mica itself, with Bun and its packages. What an update brings. |
| `mica-server-base.packages.txt` | | | The Debian packages in the base, with their versions. |

`--without-base` makes only the bundle, and needs no `sudo`. The version is the one in the root
`package.json`.

**Licences.** The bundle has the licences of mica, Bun and `rtk` in its folder and in `licences/`, which
also lists every package. Each package keeps its own licence file. The base keeps Debian's copyright
files in `/usr/share/doc`. The source of each Debian package is on
[snapshot.debian.org](https://snapshot.debian.org), under the version in the list, so publish the list
next to the base.

## Use it

`wsl/mica-local.ps1` does everything, from Windows PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File mica-local.ps1 check
```

| Command | |
| --- | --- |
| `check` | What this PC needs next: `next` is `enable-wsl`, `restart`, `install`, `start`, `running` or `blocked`. |
| `enable-wsl` | Downloads and installs WSL (368 MB) and turns on Virtual Machine Platform. The only step that asks for an administrator. Windows usually has to restart after it. |
| `install -Base <file> -Bundle <file>` | Sets up the distribution. |
| `start`, `stop`, `status` | `start` answers with the address, normally `http://127.0.0.1:30141`. |
| `pair` | Makes a pairing code. A new code cancels one that is not used yet. |
| `update -Bundle <file>` | Goes back by itself when the new version does not start. |
| `rollback` | Back to the version before the last update. |
| `remove` | Removes everything, conversations and repositories too. With `-KeepData` only mica itself goes, and `install` finds the rest again. |

Each line of output is one JSON object, and the last one says `"ok": true`, or `"ok": false` with an
`error`.

Everything is in `%LOCALAPPDATA%\mica-server`. The server listens on this PC only. When port 30141 is
taken it uses the next free one and keeps to that. It stops when you sign out of Windows, and `start`
brings it back.

If you have no other distribution, `wsl` without a name opens this one. `wsl --set-default <name>` changes
that once you install another.

## What is where

Inside the distribution, `/opt/mica/versions` holds the running version and the one before it, owned by
root. Everything of yours is in `/home/mica`, which you reach from Explorer at
`\\wsl.localhost\mica-server\home\mica`. An update does not replace anything there.

Before a new version starts for the first time, `/var/lib/mica/before-update.tar` gets a copy of the
paired devices, settings, projects and memories. An update that fails puts it back. `rollback` first tries
the older version with everything as it is now, and puts the copy back only when that does not start.
`stateRestored` in its answer then is true, and changes to those four since the update are gone.
Conversations, repositories, project files and sign-ins to models always stay.

## What agents can reach

Agents work as the user `mica`, who cannot become root. In this distribution Windows drives are not
mounted and Windows programs do not start (`/etc/wsl.conf`). That alone is not enough: WSL offers the
drives on a virtual socket to every program in every distribution. So the server, everything it starts
and the login shell run under a filter of the kernel that refuses such sockets, and the folder that all
distributions share (`/mnt/wsl`) is hidden. Only Windows can change that, as root.

The network is the same as that of your other distributions. A program there that listens on a port can
be reached from here, as it can from Windows.

Agents cannot install Debian packages. You can, from Windows:

```powershell
wsl -d mica-server -u root apt install <package>
```

## Downloaded later

- **The browser for agents**: 219 MB, 772 MB on disk, the first time one uses it. That takes a minute or
  two.
- **The model that names conversations**: 560 MB, with the first conversation, in the background. Until
  then a conversation is named after the first words of the message. While it works it needs about 1.2 GB
  of memory, and it is unloaded two minutes later.
- **Fixes for Debian, Node, `gh` and the browser**: with each update of mica, when there is a connection.

## Test it

On a PC with a test installation, because it replaces the custom models of that server. The script plays
a model and lets an agent run a command, edit a file, fetch a web page and use a terminal.

```powershell
cmd /c "wsl -d mica-server --cd ~ --exec mica-shell -c ""cat > verify.ts"" < scripts\verify-local-server.ts"
wsl -d mica-server --cd ~ --exec mica-shell -c "/opt/mica/current/bin/bun verify.ts 30141 <pairing code>"
```

Without a code it checks that the device, the conversation and the file are still there, which is for
after a restart or an update. With `browser` instead of a code an agent uses its browser.
