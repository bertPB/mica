# mica on Ubuntu and Debian

One file with everything: the server, its page, an icon in the menu, and a service that keeps it running. It works
on a desktop and on a home server without a screen.

It is made for Ubuntu 24.04 and 26.04 and for Debian 13, on an Intel or AMD processor (amd64).

## Install it

[Download mica-amd64.deb](https://github.com/bertPB/mica/releases/latest/download/mica-amd64.deb), and in the folder
where it is:

```bash
sudo apt install ./mica-amd64.deb
```

Nothing starts yet. Each account on the computer decides for itself.

**With a screen:** click mica in the menu. It starts, and your browser opens it. From then on it runs in the
background while you are signed in.

**Without a screen:** run `mica` in the account the agents should work in. It starts, and runs from then on also while
nobody is signed in and after a restart. It prints how to open it from another computer, and a pairing code.

Agents work as your account: with your files, your git and your SSH keys, and with everything your account may do.
mica does not ask before that and does not separate them. If you want them apart from your files, use
[Docker](docker.md).

## The command

| | |
| --- | --- |
| `mica` | Opens mica in the browser, and starts it if it does not run. Without a screen: starts it and makes a pairing code |
| `mica start` | Starts it, now and from now on |
| `mica stop` | Stops it, and it stays off |
| `mica status` | Whether it runs, and where |
| `mica pair` | Makes a pairing code for another browser, the app or a phone |

Run it as yourself, not with `sudo`. What mica prints is in `journalctl --user -u mica`.

On a desktop it stops when you sign out. `loginctl enable-linger` keeps it running, also after a restart, and
`loginctl disable-linger` ends that.

## The address

Your first account has `http://127.0.0.1:30141`. Every other account on the computer has its own mica at a port of
its own, which `mica status` prints. Only this computer can reach it.

To reach it from elsewhere, tunnel it with SSH, as `mica` explains, or put a proxy with HTTPS in front of it and allow
its address. [Who can reach it](running.md#who-can-reach-it) says what to think of. Options go in
`~/.config/mica/service.env`, in one line:

```bash
MICA_OPTIONS=--port 30200 --allow-origin https://mica.example.com
```

`mica stop`, then `mica start` uses them. The options are those of the [`mica` in the source](running.md), except
`--state-dir`, which has to stay as it is.

## A new version

mica looks once a day whether there is one. It asks GitHub for one small file and sends nothing about you or your
computer. When there is one, the foot of the sidebar says so, and Settings > General has the command that downloads and
installs it. Nothing is installed by itself.

Every account's mica restarts right after the installation. Commands that are running are cut off, and the agents go on
afterwards. You can run the command in a terminal of mica too.

**Going back** to an older file needs `sudo apt install --allow-downgrades ./mica-amd64.deb`. An older mica may not be
able to read what a newer one has written. It then does not start and says so, and changes nothing. Install the newer
one again.

## When you already have mica

The package uses the same folders as mica from source, `~/.mica/server` and `~/.pi/agent`, so your conversations and
settings are there at once. Stop the other one first. Two at the same time on the same data are refused.

mica in Docker has its own conversations and settings, and the package does not show them.

## The browser of the agents

Agents open web pages in Chromium or Chrome. Without one they say so.

- **Debian:** `sudo apt install chromium`
- **Ubuntu:** [Google Chrome](https://www.google.com/chrome/). Chromium from Ubuntu is a snap, which may not open the
  folder that mica keeps its profiles in.

## Remove it

```bash
sudo apt remove mica
```

Run it in a terminal outside of mica. Your conversations, settings and projects stay, also with `apt purge`. To delete
them, **conversations included**, remove `~/.mica`, `~/.pi` and `~/.config/mica` in each account that used mica.
`~/.pi` also holds the settings of the Pi agent itself, if you use that without mica.

If you signed in to GitHub in mica's settings, git asks `gh` for that login, and the package brought `gh`. Install `gh`
yourself to keep using it.

## Build it

On Debian or Ubuntu, with [Bun](https://bun.sh) 1.4.5:

```bash
sudo apt-get install unzip
bun scripts/build-deb.ts out
```

The version is the one in the root `package.json`. An own build has `0.0.0` and never looks for a new version.
