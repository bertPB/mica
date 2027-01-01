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
- **Open** in the Services pane shows a development server that runs on the mica server in your own browser, at
  `http://localhost` and the same port, or the next free one. Nothing has to be published for it.
- On Windows, it can [set up a server on this PC](#a-server-on-this-pc), and let agents
  [work on this PC](#let-agents-work-on-this-pc).

## What you need to build it

For Windows there is a [finished installer](https://github.com/bertPB/mica/releases/latest), which the
[README](../README.md#the-windows-app) explains. Build it yourself for macOS and Linux, or to change it.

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

On Windows this also builds `mica-runner.exe` and puts it in the installer, with `licences.txt`: the
licences of every library in the app and the runner. When a library has no licence text in its package, the
build stops and names it. Add the text of its repository to `packages/desktop/licences-extra.txt`. To compile and pack in two
steps, run `bun run --cwd packages/desktop build --no-bundle` and then
`bun run --cwd packages/desktop bundle`.

## A server on this PC

At its first start on Windows 11, a released app asks where your agents should run. "Set up a server on this PC"
installs one in WSL, connects to it and opens Settings, where you sign in to a model provider. The download
is about 240 MB, or 610 MB when WSL is missing. Windows then asks for permission, and usually has to
restart.

- **The question about your Windows folders** decides whether `mica-runner` may work for this server without
  asking each time. See [Let agents work on this PC](#let-agents-work-on-this-pc). After "No", agents only reach the
  server's own space.
- **Git.** Agents commit with the name and email Windows' git has. When it has none, the setup asks. After "Yes" it
  also offers to install Git for Windows if that is missing, for your account only.
- **You can close the window.** The setup goes on, and Windows tells you when it is done. After a restart or a
  shutdown it goes on when you open mica.
- **The server starts when you sign in to Windows**, and runs while the app is closed. The app starts it again when it
  has lost the connection to it.
- **Settings > General > Server on this PC** stops, starts and removes it, and changes the answer about your Windows
  folders. How to remove what an uninstalled app left: [local-server.md](local-server.md#remove-it).

An app you build yourself has the version `0.0.0` and no release to download from, so it offers neither this nor
[updates](#updates). To try them, build with a configuration of your own:

```json
{
  "version": "0.9.0",
  "plugins": {
    "releases": { "url": "http://127.0.0.1:8099" },
    "updater": { "pubkey": "<the public key from tauri signer generate>" }
  }
}
```

```bash
bun run --cwd packages/desktop build --config test.json
```

The app reads `<url>/download/v<version>/latest.json` for the signatures in `server.base.signature`,
`server.bundle.signature` and `platforms.windows-x86_64.signature`, and beside it the two files of
[local-server.md](local-server.md#build-it) and `mica-setup.exe`. `<url>/latest/download/latest.json` names the newest
version. Sign the files with `bunx @tauri-apps/cli@2.13.1 signer sign --app-version <version>`: the name of the file and the
version have to be in the signature.

## Updates

A released app on Windows looks for a new version when it starts and once a day. It asks GitHub for one small file and
sends nothing about you or your PC. It downloads the new version and then says so in the title strip and in
Settings > General > This app. Nothing is installed until you click **Update**.

- **One click updates the server on this PC too**, if you have one, and that first. The server restarts, so commands that
  are running on it are cut off, and mica asks before that. The agents go on afterwards.
- **Over a metered connection** the server is not downloaded by itself. Settings then has Download.
- **When something fails**, mica goes back to what worked and says what happened. That is also so when the PC was
  turned off in the middle: opening mica finishes it or goes back. If only the server cannot be updated, you can update
  the app alone.
- **Another server is never updated from here**, for example one in Docker. When a new app would no longer fit the server you are
  connected to, mica says so before the update. When they do not fit, it says which of the two is older.
- Each Windows account has its own app and server, and updates them by itself.

## Pair it with a server

To connect to a server you already have, you need its address and a one-use pairing code. The screen for it is the
one the browser shows.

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

## Let agents work on this PC

Turn on "Allow agent sessions on this PC" in Settings, in the app on Windows. The agent stays on the
server. Its shell and file operations run here, as your Windows user, by `mica-runner`, a program without
a window that the app installs and pairs by itself.

- **The window is not needed for it.** Work goes on while the window is closed or reloaded, and
  `mica-runner` starts again when you sign in to Windows. The dialog that asks for your approval appears
  without the window too.
- **The switch is for the server you are connected to.** Turning it off stops what that server's agents run
  here before the switch moves. When no server may use this PC, `mica-runner` ends and no longer starts.
- **Settings says so when it does not run or cannot connect**, and offers what helps.
- **Installing a newer app does not end a command.** `mica-runner` stays on the old version until nothing
  runs any more, and then changes to the one the app brought. That happens when the app is opened after
  the update. Approvals are forgotten then, so each session or project asks once more.
- **For the server on this PC** the switch is in Settings > Server on this PC, and turning it on means without asking
  each time.
- **Uninstalling the app** stops and removes `mica-runner`, if the app installed it. "Delete the application
  data" also removes its pairings.
- In Devices, the app and its `mica-runner` are one entry. Revoking it ends both.

It needs a server that knows this. An older one still works for everything else, and Settings says that it
has to be updated.

## mica-runner: a PC without the app

A Windows machine can also be offered to sessions and projects without the app. You then install and
pair `mica-runner.exe` yourself.

`mica-runner.exe` is one of the files of each [release](https://github.com/bertPB/mica/releases/latest), or
build it on Windows, from the checkout. That needs Rust and the Visual Studio C++ build tools, not
Bun or WebView2 for the program itself:

```powershell
bun run --cwd packages/desktop build:runner
```

The result is `packages/desktop/runner/target/release/mica-runner.exe`, one file that runs on a
fresh Windows. Without Bun, run `cargo build --release` in `packages/desktop/runner`. Put it at
`%LOCALAPPDATA%\Programs\mica-runner\mica-runner.exe`. The app, when it is installed later, then uses
that one and its pairings.

| Command | |
| --- | --- |
| `mica-runner pair <pair link, or code> [--server <url>] [--name <device name>]` | Pair this machine. A bare code needs `--server`. Pairing with a second server keeps the first. |
| `mica-runner unpair [--server <url>]` | Forget one server, or all. |
| `mica-runner allow always` or `allow ask`, with `[--server <url>]` | Whether each session or project is approved without asking, for one server or all that are paired now. `ask` is the default and opens a dialog. |
| `mica-runner run` | Connect and stay connected. |
| `mica-runner status` | Exits with 0 only while every server that may use this machine accepts it and answers. |
| `mica-runner version` | |

- **`run` has to run in the desktop session of the signed-in user**, for example from a scheduled
  task at sign-in. It opens no console window there on Windows 11 24H2, Windows Server 2025 and
  later. Older versions can show one for an instant. A second `run` for the same user ends at once.
- **Its device can only offer this machine.** It cannot read conversations or files on the server,
  send prompts, change settings or pair devices, so somebody who takes over the machine does not get
  the server with it. The program limits its own device each time it connects, also one that was
  paired before this existed, and only pairing again undoes it. Devices in mica then says "Own
  machine only". It needs a server and a runner that both know this, so update the server first and
  then the runner. The desktop app has a device of its own with full access, because it is a mica client.
- **`allow always` lets everyone who can use the paired server run anything here as this user**,
  with administrator rights if `run` has them. Only the command on this machine changes it. That is
  no barrier against an agent that already works here, because it can run the command too. Going
  back to `ask` ends the access that was given and what runs under it.
- **Replace its file while it runs** by renaming the old one first. It changes to the new file once nothing
  runs any more. A version from before this has to be stopped and started.
- **Its files are in `%LOCALAPPDATA%\mica-runner`.** `servers.bin` holds the credentials, encrypted for
  the Windows user. `runner.log` moves to `runner.old.log` at 1 MB. It holds no commands or output.
- A change made with `pair`, `unpair` or `allow` reaches a running `run` within seconds, or after the attempt
  to connect that is under way.
- When the device is removed in mica, `run` stops trying and waits until it is paired again.

What runs the commands is in `packages/desktop/pc`. To test it all on Linux, install Rust and
run `bun test src/pc/runner.test.ts` in `packages/server`, which starts the program against a real
server with fake commands. `cargo test --workspace` in `packages/desktop/runner` runs the unit tests.

## Copying files

A project's threads can copy a file between the project's PCs and the server, for example a build
from the PC it was made on to the VM that tests it. Everything goes through the server, over the
connection `mica-runner` already has. A program from before this keeps working for
everything else, and the agent is told to have it updated. Update the server first, then
the app, or [`mica-runner.exe`](#mica-runner-a-pc-without-the-app), on each PC; the other order works too, and
copying starts once both ends are new.

## The screen of a VM

On a machine that `Setup-MicaVm.ps1` set up, sessions and project threads get the tool `screen`: list
windows, read the elements of a window, take pictures, start apps, and run a list of steps with the
real mouse and keyboard. A project's coordinator and subagents do not get it. The app never installs the
program this needs, so agents cannot use the screen of your own PC.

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
- **Open menus and lists of choices show up with the window they belong to.** The answer says "a menu is
  open" or "a list is open", and their items are clicked by name. An app that shows a list in a window
  of its own that the driver leaves out, as rustyfiles does, costs about a second more per read while
  that list is open. Tooltips are only in a picture.
- **Apps start with the rights of a normal user**, unlike commands, because files cannot be dragged from
  File Explorer into an app that runs as administrator.

## What is not in it

No tray icon, and on macOS and Linux no updates. The desktop app cannot run agents on its own. It needs a server to
pair with, which on Windows can be one it sets up on the same PC. Agents cannot work on a PC with macOS or Linux.
