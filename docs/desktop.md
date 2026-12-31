# The mica desktop app

The desktop app is a window that loads the mica UI and pairs with a mica
server. The Pi agent hosts and session state stay on the server, whether it runs on
another machine or on the same one.

It is the same UI a browser gets. `packages/desktop` holds only the window around it, so
the two cannot drift apart.

## What the app adds over a browser tab

- A window of its own, with its size and position remembered between runs.
- Links in a transcript open in your real browser instead of doing nothing.
- A `mica://pair` link pairs the app with a server.

## What you need to build it

Bun, for the UI, and Rust with the platform build tools.

| Platform | What to install |
| --- | --- |
| macOS | `xcode-select --install`, and Rust from `https://rustup.rs` |
| Linux | Rust, plus `pkg-config libwebkit2gtk-4.1-dev libssl-dev libdbus-1-dev librsvg2-dev libxdo-dev libayatana-appindicator3-dev build-essential` |
| Windows | Rust, the Visual Studio C++ build tools, and WebView2, which Windows 11 already has |

Build on the machine you want to run it on. A macOS app has to be built on macOS. There
is no cross build here.

The Tauri CLI is not a dependency of this package. The commands fetch a pinned version
with `bunx`, which Bun then caches. It is a 36 MB native binary that nothing but this
package uses, and depending on it would put it in the server's Docker image, which never
builds a desktop app. So the first `dev` or `build` after a fresh checkout spends a
moment downloading it.

## Run it while you change it

```bash
bun run --cwd packages/desktop dev
```

That starts the Vite dev server on port 30142 and opens a window on it. Editing the UI
reloads the window. Editing the Rust rebuilds the app, which takes longer.

## Build the app

```bash
bun run --cwd packages/desktop build
```

The first build compiles the whole Rust dependency tree and takes a few minutes. Later
builds are quick. The result lands in
`packages/desktop/src-tauri/target/release/bundle/`, as a `.dmg` and a `.app` on macOS,
a `.deb` and an AppImage on Linux, and an installer on Windows.

## Pair it with a server

The app starts on the connection screen, the same one the browser shows. You need the
server address and a one-use pairing code.

Get a code from the machine that runs the server:

```bash
mica-server pair
```

In Docker, run it inside the container:

```bash
docker compose exec mica /usr/local/bin/docker-entrypoint.sh pair
```

Then add a connection in the app with the server address, for example
`https://mica.example`, and paste the code. The code lasts five minutes and works
once. The app stores the credential it gets back, so you only do this once per machine.

The address has to be `https`, unless the server is on this same machine. See "Why the
address must be https" below, because it decides which of the choices further down are
open to you.

### Pairing links

A `mica://pair` link does the same thing in one step:

```text
mica://pair?code=ABCD-EFGH&server=https://mica.example&name=Home
```

`code` is required. `server` names the server to pair with, and `name` is the label the
connection gets in the app. Opening such a link reloads the window, because the page
reads a pairing while it starts. Do not send one to yourself while a turn is running.

The scheme is claimed differently per platform. macOS records it when the app is
installed. The Windows installer records it, and a debug build records it on first run.
Linux records it on every run, which needs the `xdg-mime` and `update-desktop-database`
commands on the system.

## Why the server lets the app in

The page in the window is not served over the network, so it has an origin of its own.
The server refuses a browser origin it does not know, so it has to know this one.

| Platform | The origin the window sends |
| --- | --- |
| macOS, Linux | `tauri://localhost` |
| Windows | `http://tauri.localhost` |

All of these are trusted by default, in `packages/server/src/origin-guard.ts`. You do not
have to pass `--allow-origin` for the desktop app.

Trusting them takes nothing away. A name under `.localhost` only ever resolves to the
machine itself, so no site on the internet can claim it, and the guard already lets in a
client that sends no `Origin` header at all.

Note that the guard names the scheme, not just the host. A page on some other custom
scheme, say `someapp://localhost`, is still refused.

## Why the address must be https

The connection screen refuses a plain `http` address for anything except `localhost`,
`127.0.0.1` and `::1`. `normalizeServerUrl` in `packages/ui/src/lib/connections.ts`
enforces it, and it throws "Remote server URLs must use https". The browser does the
same, so this is not a rule about the desktop app.

The reason is the credential. It is a bearer token, meaning whoever holds it is the
device. Over plain `http` it crosses your network in the clear on every connection, and
anyone watching that network keeps it.

This is a rule the product sets, not one the webview forces. The window is a secure
context, but WebKit and WebView2 only apply the mixed content rules to a page whose
scheme is `https`, and the custom scheme is not, so a plain `ws://` socket would work as
far as the webview is concerned. It is the connection screen that says no.

What it means in practice: reaching your server from another machine needs a certificate for
the address you use, whoever terminates it. If a reverse proxy already terminates TLS for
you, use that address. Pointing the app straight at `http://192.168.1.20:30141` will be
refused, however local that network is.

## It cannot sign in to a proxy

Read this only if your server sits behind a sign-in page that guards the whole host, such as
Zoraxy Auth. Without one, use the same address your browser uses and skip this.

A browser gets past a sign-in page because it loads the page, signs in, and keeps the
cookie for that host. The desktop app never loads a page from your server, so it has no
cookie and no form to fill. The proxy answers the socket with the sign-in page, the upgrade
fails, and the app sits on the connection screen.

The app uses `/ws` for pairing and session commands. It also uses `/api/health`
for connection diagnostics, `/api/sessions/<id>/files` for uploads, and `/ws/tunnel`
for previews.

**Let the proxy skip the sign-in check for `/ws` to allow pairing.** If the proxy
protects the other paths, those features need exceptions too. Your proxy already
terminates TLS for that host, so this needs no additional certificate.

What guards the socket afterwards is the thing built for it. The first frame must carry a
device credential or a live pairing code, or the server closes the socket. Two things to
know. Never exempt `/bridge/`, which is how a running agent asks for approval. And while
you have a pairing code open, for those five minutes, anyone who reaches `/ws` and has
the code can pair, which is the same exposure `docs/docker.md` already describes for a
published address.

**Going round the proxy on your own network is harder than it sounds.** Setting
`MICA_BIND` to the server's address does publish the port to your LAN, but the connection
screen still refuses a plain `http` address, so you would need a certificate for that
LAN address as well. Unless you already serve a trusted certificate on it, this option
costs more work than the exception above, not less.

In Zoraxy, this is an authentication exception on the mica host. Zoraxy's own SSO
keeps them per host, as `ZorxAuthExceptionRules`, and matches them against the URL path.
A plain pattern is a prefix, so `/ws` would also exempt a path such as `/wsadmin`. Ask
for the exact path instead:

```json
{ "RuleType": 0, "PathPattern": "^/ws$", "IsRegex": true }
```

Basic Auth keeps a separate list, `BasicAuthExceptionRules`, and it has no regex flag.
Its patterns are prefixes only, and they are matched against the whole request line
including the query. Avoid Basic Auth here in any case, because Safari does not send
cached credentials on a WebSocket handshake.

## mica-runner: a PC without the app

`mica-runner.exe` offers a Windows machine to sessions and projects without a window. The agent
stays on the server, as with the app; only its shell and file operations run on the machine.

Build it on Windows, from the checkout. It needs Rust and the Visual Studio C++ build tools, not
Bun or WebView2 for the program itself:

```powershell
bun run --cwd packages/desktop build:runner
```

The result is `packages/desktop/runner/target/release/mica-runner.exe`, one file that runs on a
fresh Windows. Without Bun, run `cargo build --release` in `packages/desktop/runner`.

| Command | |
| --- | --- |
| `mica-runner pair <pair link, or code> [--server <url>] [--name <device name>]` | Pair this machine. A bare code needs `--server`. |
| `mica-runner allow always` or `allow ask` | Whether each session or project is approved without asking. `ask` is the default and opens the same dialog as the app. |
| `mica-runner run` | Connect and stay connected. |
| `mica-runner status` | Exits with 0 only while the server accepts this machine and answers. |

- **`run` has to run in the desktop session of the signed-in user**, for example from a scheduled
  task at sign-in. It opens no console window there on Windows 11 24H2, Windows Server 2025 and
  later. Older versions can show one for an instant. A second `run` for the same user ends at once.
- **Its device can only offer this machine.** It cannot read conversations or files on the server,
  send prompts, change settings or pair devices, so somebody who takes over the machine does not get
  the server with it. The program limits its own device each time it connects, also one that was
  paired before this existed, and only pairing again undoes it. Devices in mica then says "Own
  machine only". It needs a server and a runner that both know this, so update the server first and
  then the runner. The desktop app keeps full access, because it is a mica client as well.
- **`allow always` lets everyone who can use the paired server run anything here as this user**,
  with administrator rights if `run` has them. Only the command on this machine changes it. That is
  no barrier against an agent that already works here, because it can run the command too. Going
  back to `ask` ends the access that was given and what runs under it.
- **Its files are in `%LOCALAPPDATA%\mica-runner`.** The credential is encrypted for the Windows
  user. `runner.log` moves to `runner.old.log` at 1 MB. It holds no commands or output.
- A change made with `pair` or `allow` reaches a running `run` within seconds, or after the attempt
  to connect that is under way.
- When the device is removed in mica, `run` stops trying and waits until it is paired again.

The core is shared with the app: `packages/desktop/pc`. To test it all on Linux, install Rust and
run `bun test src/pc/runner.test.ts` in `packages/server`, which starts the program against a real
server with fake commands. `cargo test --workspace` in `packages/desktop/runner` runs the unit tests.

## Copying files

A project's threads can copy a file between the project's PCs and the server, for example a build
from the PC it was made on to the VM that tests it. Everything goes through the server, over the
connection the app or `mica-runner` already has. A program from before this keeps working for
everything else, and the agent is told to have it updated. Update the server first, then
[`mica-runner.exe`](#mica-runner-a-pc-without-the-app) or the app on each PC; the other order works too, and
copying starts once both ends are new.

## The screen of a VM

On a machine that `Setup-MicaVm.ps1` set up, sessions and project threads get the tool `screen`: list
windows, read the elements of a window, take pictures, start apps, and run a list of steps with the
real mouse and keyboard. A project's coordinator and subagents do not get it, and the desktop app never
offers it, so agents cannot use it on your own PC.

- **It needs a runner that offers it.** `mica-runner` does so when
  [agent-desktop](https://github.com/vercel-labs/agent-desktop) 1.4.1, with exactly the expected
  checksum, is in `C:\Program Files\mica-screen`. It is a separate program by Vercel Labs, under the
  Apache License 2.0, and not part of mica. The [setup script](../packages/desktop/vm/README.md)
  puts it there. Update the server first, then run the script again with a new `mica-runner.exe`.
  An older runner keeps working for everything else.
- **One thread at a time has the mouse and keyboard**, from its first action that needs them until its
  turn ends, it is stopped, it loses access, or it has not used the screen for two minutes. Another one
  waits 8 seconds and is then told who has it. Reading, pictures, setting text, switches and clicks
  marked `background` work meanwhile.
- **Apps start with the rights of a normal user**, unlike commands, because files cannot be dragged from
  File Explorer into an app that runs as administrator.

## What is not in it

No bundled server, no automatic updates, and no tray icon. The desktop app cannot run agents on
its own. It needs a server to pair with.
