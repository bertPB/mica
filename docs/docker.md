# Running mica in Docker

The container runs the mica server. That is the side that owns the agent, your
sessions, your paired devices, and the code the agent edits. A browser is only a client.

There are two modes. Pick one before you start.

| Mode | What the container serves | When to use it |
| --- | --- | --- |
| `combined` | The API and the built UI, on one origin | You reach mica through one address, including from a phone |
| `server` | The API only | You serve the UI yourself on a laptop |

`combined` is the default in `docker-compose.yml`.

To install: [build and start](#build-and-start), [pair a browser](#pair-a-browser), then
[sign in to a model provider](#credentials-and-state). For a phone or another computer, read
[Before you expose this](#before-you-expose-this) and set up a [reverse proxy](#reverse-proxy).

All else, when you need it:

- [Your own code](#the-workspace), [GitHub](#let-the-agent-use-github) and
  [Google Cloud](#let-the-agent-use-google-cloud)
- [Backups and moving the state](#what-is-on-the-state-volume)
- [Updating](#updating)
- [What is in the image](#what-is-in-the-image), and its [memory limit](#memory-limit-and-image-size)
- [Logs](#collect-server-logs) and [when something does not work](#when-something-does-not-work)

## Build and start

### What the server needs

A Linux machine, amd64 or arm64, with Docker, the Compose plugin and git. A NAS works too.
That is all. Bun, node, and the agent itself are not installed on it. They live inside the
image.

The agent is already in the image. The repository depends on
`@earendil-works/pi-coding-agent` at a pinned version and `bun install` puts it in
`node_modules` during the build. The server runs one agent host per project directory
and talks to it over a unix socket; a host holds every live session for its directory,
rather than one child process per session. Do not install the agent on the server
separately. A second copy would drift from the version mica is tested against,
and nothing would use it.

### Build

On the server:

```bash
git clone https://github.com/bertPB/mica.git
cd mica
mkdir -p workspace
docker compose up -d --build --wait
```

The first build takes several minutes and about 12 GB of disk space. `--wait` returns once the
server answers. Until then, a starting server with no paired device makes a pairing code of its own,
which cancels one you just made.

`workspace` is where the agent works unless you [mount your own code](#the-workspace). Docker
would make a missing folder itself, owned by root, and the agent could not write in it. If your
account's id is not 1000 (`id -u` shows it), first set `PUID` and `PGID` in a `.env` file next to
`docker-compose.yml`.

The build installs dependencies with the committed lockfile and builds the UI. Build it
on the server rather than copying an image from your laptop. `@oh-my-pi/pi-natives` ships
binaries per architecture, so the image must be built for the machine that runs it.

Check that it is up:

```bash
curl http://localhost:30141/api/health
```

It must answer `{"ok":true,...}`. If you set `MICA_BIND` below, use that address
here instead of `localhost`. Publishing on one address stops the others answering.

## Pair a browser

Pairing codes are made on the server. A code lasts five minutes and works once.

```bash
docker compose exec mica /usr/local/bin/docker-entrypoint.sh pair
```

On the server itself, open `http://127.0.0.1:30141`. Anywhere else, open your HTTPS address, for
example `https://mica.example`, which takes a [reverse proxy](#reverse-proxy). Add a connection using
that same address, then enter the printed code. The browser stores a device credential.
Reloading reconnects without a new code.

To try a server that has no screen and no HTTPS address yet, forward the port from another computer
and open `http://127.0.0.1:30141` there while the command runs:

```bash
ssh -L 30141:127.0.0.1:30141 you@your-server
```

### On a phone

In `combined` mode the UI is installable, so a phone can keep it on the home screen and
run it without the browser address bar and toolbar. Use **Add to Home Screen** in Safari,
or **Install app** in Chrome. Nothing is cached. The icon on the home screen is only a
way in, so with the server down the app cannot load its own page at all, and you get the
browser's network error instead of the connection screen.

Pair from the installed app, not before. The credential lives in the browser's local
storage, and iOS gives a home screen app a storage area of its own. It does not copy
what Safari had, so the app opens on the connection screen and wants a code of its own.
That makes a second device record on the server. Chrome on Android shares its storage
with the installed app, so there a pairing does carry over.

Use your HTTPS address, the same one the browser uses. Chrome only offers to install on a
secure origin. Safari will add a plain HTTP page to the home screen, but the UI refuses a
remote `http://` server anyway, so the installed app would have nothing to connect to.

List or revoke devices:

```bash
docker compose exec mica /usr/local/bin/docker-entrypoint.sh devices list
docker compose exec mica /usr/local/bin/docker-entrypoint.sh devices revoke <device-id>
```

Revoking closes that device's connections at once. Forgetting a profile in a browser does
not revoke the server record, so revoke here as well when you lose a device.

## Before you expose this

Read this section before you put the container behind a public address.

### Trust model

A paired device has full read, write and shell access inside the container, as the
account you set with `PUID`. That is intended, and it is not something to be fixed.

It means a paired device can run any command the container can run, read and write
everything under `/workspace` and everywhere else the container can reach, and read
every credential on the state volume: your provider logins, the `gh` token if you
mounted one, the gcloud refresh token if you signed in. Pairing a device is the same act
as giving somebody a shell in the container as that account.

There is no read-only device. The one exception is
[`mica-runner`](desktop.md#mica-runner-a-pc-without-the-app): once it has connected, its device
can offer that machine to agents and nothing else.

So the question to ask before pairing is not "what may this device do" but "do I
trust whoever holds it, with this account, for as long as the credential lasts".
Revoke one you no longer trust:

```bash
docker compose exec mica /usr/local/bin/docker-entrypoint.sh devices list
docker compose exec mica /usr/local/bin/docker-entrypoint.sh devices revoke <device-id>
```

Everything below is about keeping unpaired strangers out. None of it narrows what a
device with full access can do.

### Kernel keyring for MCP sign-in

MCP servers that sign in with OAuth, such as Notion, keep their tokens in the OS
credential store. In this image that is the Linux kernel keyring, because there is no
Secret Service. Docker's default seccomp profile blocks it, so sign-in fails with
`PermissionDenied` or "OAuth startup cleanup failed".

`docker-compose.yml` therefore runs the container with
`docker/seccomp-keyring.json`. That file is Docker's default profile from
[moby/profiles](https://github.com/moby/profiles) at commit
`f862455628f78f84c937e967e4a03902fb1dee11` (Apache 2.0, see
`docker/LICENSE.moby-profiles`), plus one rule allowing `add_key`, `keyctl` and
`request_key`. Nothing else changes: seccomp stays on, no capabilities are added, and
the container is not privileged. Review the delta again when you move the pin.

What it costs:

- Kernel keyrings are not namespaced per container. A process on the host, or in
  another container, running as the same UID as `PUID` may be able to read these
  tokens.
- The keyring lives in kernel memory. It is not on the state volume, is not backed up,
  and is gone after a host reboot or when the keys expire. Sign in again when that
  happens.

A seccomp profile is applied when the container is created, so recreate it. No image
rebuild is needed:

```bash
docker compose config --quiet
docker compose up -d --force-recreate mica
```

Check the keyring with a throwaway entry. It prints only the result and deletes what it
wrote:

```bash
docker compose exec --user bun --workdir /app mica node --input-type=module -e "
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
const adapter = realpathSync('/app/packages/agent-host/node_modules/pi-mcp-adapter/package.json');
const { Entry } = createRequire(adapter)('@napi-rs/keyring');
let entry;
try {
  entry = new Entry('mica-keyring-check', 'smoke');
  entry.setPassword('ok');
  console.log(entry.getPassword() === 'ok' ? 'keyring ok' : 'keyring mismatch');
} catch (error) {
  console.log('keyring failed: ' + error.message);
  process.exitCode = 1;
} finally {
  try { entry?.deletePassword(); } catch {}
}"
```

On `keyring ok`, open **Settings > Extensions > MCP servers**, choose the server,
**Sign in**, then **Reload conversation tools**.

### Keeping strangers out

mica's own protection is a pairing code. The code is eight characters, lasts five
minutes, and works once. Ten wrong codes spend it, so it cannot be guessed at: eight
Crockford characters is one chance in 2^40 per try, and ten tries of that is nothing.

It is still not a second factor. Anyone who can reach the address during those five
minutes and gets the code gets a permanent credential. Guessing is not the worry.
Telling is. Make the code at the moment you pair, never in advance.

The cap has one cost worth knowing. Someone who can reach the socket can spend your
pending code on purpose, and you cannot pair while they keep doing it. That is loud and
temporary. Being paired into is neither.

The allowed origin list does not close that gap. It stops a browser page on another
origin. It does nothing to a script, because a caller that sends no `Origin` header is
allowed to upgrade and then authenticate.

So put a second layer in front of it. In rough order of strength:

1. **Do not publish it at all.** Reach the server over a VPN, such as Tailscale or
   Wireguard, and keep the host private. Nothing to attack.
2. **A sign-in page at the reverse proxy** that keeps a session cookie for your own
   hostname, such as Zoraxy Auth. A browser does send cookies on a WebSocket handshake,
   so the mica socket keeps working. Choose one with TOTP or passkeys. If you publish the
   address, this is the recommended layer.
3. **Restrict by address.** A proxy rule that allows only your home range is
   coarse, and it fights with mobile networks, but it stacks well with the options above.
4. **Basic auth at the proxy.** Avoid this one for mica. It works in Chrome and
   Firefox, which reuse cached credentials for a same origin WebSocket. Safari does not.
   WebKit bug 80362 is still open, and was reported failing on iOS 26 in March 2026. The
   symptom is confusing: the page loads, then the socket fails with 401 and the UI sits
   on the connection screen.

Whatever you choose, make the pairing code at the moment you pair, not in advance, and
run `devices list` afterwards to check that only your own devices are there.

### Artifact sharing

Artifact links at `/s/<token>` and `/s/<token>/<variation>` are deliberately
public and unauthenticated. A paired device creates a frozen snapshot using the
Artifacts pane; possession of its random link grants access to that snapshot,
not the agent, session transcript, or API. Do not share private content. Links
can be revoked in the pane and are removed when their session is deleted.

Open in browser uses the same route with a random address that is never listed or stored and
expires after 12 hours. Blocking `/s/*` turns it off too.

Forward `/s/*` to the mica server to make links reachable. With a separate
static UI, links use the connected server's address. If a proxy login covers the
whole host, recipients still need that login. Exempt only
`/s/*` if public sharing is intended, never `/api/*` or `/ws`. If public links
are unwanted, block `/s/*` at the proxy while leaving the paired application intact.

Snapshots carry a CSP sandbox and no-store caching. Scripts run without
same-origin access, and network resources are limited to the documented CDN
allowlist. React, Markdown, and Mermaid runtimes need those CDNs to be reachable.

### Notes for Zoraxy Auth

[Zoraxy](https://github.com/tobychui/zoraxy) is the proxy mica has been used behind. Nothing
needs configuring on the mica side. Two things are worth knowing.

Zoraxy sets the per host cookie by sending the browser to
`/.wellknown/zorxauth/session/set` on your own hostname. Zoraxy answers that path itself
and never forwards it, so it cannot collide with a mica route. It only becomes a
problem if you change that path to something under `/api/` or to `/ws`.

The session cookie lasts one hour by default, and it is not extended by ordinary traffic
on the host. When it runs out with a tab still open, the WebSocket cannot reconnect and
the UI drops to the connection screen, without asking for a new pairing code. Reloading
the page sends you through the sign in and back. Tick "remember me", which is seven days,
or raise `cookie_duration` in the Zoraxy Auth options if that gets annoying.

## About allowed origins

The server refuses a WebSocket from a browser origin it does not know. A WebSocket is
not covered by the browser same origin policy, so any page you have open could otherwise
reach the server and drive the agent.

An origin is the address the page was loaded from. It is not the network the device sits
on. A phone on public wifi that opens `https://mica.example` sends that same origin,
so it needs no entry of its own. The list is short and you set it once.

Set it with `MICA_ALLOWED_ORIGINS`, comma separated. Put it in your deploy tool's
environment, or in a `.env` file next to `docker-compose.yml`:

```
MICA_ALLOWED_ORIGINS=https://mica.example
```

Every setting in the compose file reads from the environment this way, with the value
after `:-` used when you set nothing. Do not replace those with plain literals. A literal
in the compose file wins over the environment, so your setting would be ignored with no
warning.

Write the scheme and the host, and a port only when it is not the scheme's default. A
trailing slash is tolerated. Anything else, including a path, is a different origin or no
origin at all.

- `combined` behind a proxy: list the public address, for example
  `https://mica.example`.
- `server` with the UI on a laptop: list the laptop's UI address, for example
  `http://127.0.0.1:30142`.

The server's own loopback addresses are always allowed and need no entry.

If an origin is missing, the browser loads the page but the socket is refused with HTTP
403, and the UI sits on the connection screen. The server log records
`refused a websocket upgrade`.

## Reverse proxy

Two settings matter whichever proxy you use:

- **WebSocket upgrade must be enabled** for the host. The UI derives `wss://<your-host>/ws`
  from the address you pair with. Without the upgrade, pairing stops at the handshake.
- **No base path.** Serve mica at the root of the host. There is no base path build.

The server also has to know the public address: set it in
[`MICA_ALLOWED_ORIGINS`](#about-allowed-origins).

The shipped `docker-compose.yml` publishes on loopback, `127.0.0.1:30141`. Which address
is right depends on how the proxy runs, and the wrong one looks like a dead host in the
proxy with a healthy container behind it.

**The proxy runs on the server itself.** Forward the host to `http://127.0.0.1:30141`.
Nothing to change.

**The proxy runs as a container, sharing a network.** Best of the three. Loopback inside the
mica container means nothing to another container, so drop the published port
entirely. Delete the `ports:` block, then:

```bash
docker network connect mica <your-proxy-container>
```

Point the proxy at `http://mica:30141`. Nothing is published, so nothing on the LAN can
reach the server except through the proxy.

**The proxy reaches the container by the server's own address.** This is the usual
arrangement if you already point it at other containers through something like
`192.168.1.20:8089`. Set the bind address and forward the proxy to
`http://192.168.1.20:30141`:

```
MICA_BIND=192.168.1.20
```

Understand the cost before you pick this one. The port is then open to your whole LAN, so
any device on the network can reach mica directly on port 30141 and pair with it if it has
a code, going around the proxy and whatever sign in you configured there. Only accept that
on a network you trust.

Never use `0.0.0.0`, and never plain `30141:30141`. Docker forwards a published port
before the server's firewall sees it, so the firewall will not contain the mistake.

## What is in the image

The agent needs more than the server does, because it works on your code. Node, pnpm,
moon, and Playwright CLI are pinned in the `Dockerfile`. Chromium and the git tools come
from Debian, so a rebuild can move them forward.

| Tool | Why it is there |
| --- | --- |
| Bun | Runs mica and the agent host |
| Node.js 24 | What pnpm and moon expect. It is also the runtime many repositories build with |
| pnpm | Installs dependencies in a pnpm repository |
| moon | Runs tasks in a moon repository |
| Chromium | Browser binary used by mica's browser tool |
| Liberation, DejaVu and Noto Color Emoji fonts | Text, symbols and emoji in pages and screenshots. There is no Chinese, Japanese or Korean font |
| Playwright CLI | Browser automation command on the agent's `PATH` (`@playwright/cli` 0.1.21) |
| gcloud | Google Cloud logins, and `gcloud` in your own repositories |
| python3 | What many repositories build or script with. `python3 -m venv .venv` gets you pip |
| uv | Manages Python versions and dependencies in Python projects |
| jq | Reads JSON in scripts; the agent's shell tool exposes a separate `jq` |
| git, gh, ssh | Reading repositories, pushing, opening pull requests |

### Python projects

On first start, the entrypoint seeds CPython 3.14 through uv into
`/home/bun/.mica/server/uv`. uv keeps its managed Python versions and its tool
installs there, on the state volume, so they survive a rebuild. The entrypoint claims
that directory for the configured PUID and PGID before it starts agents, but only when
the owner is wrong, because walking it every start cost 22 seconds.

uv's download cache is deliberately not on the volume. It lives at
`/home/bun/.cache/uv`, in the container layer, and goes with the container: 1.6 GB in
190,439 rebuildable files is not state, and keeping it on the volume meant backing it
up and walking it.

Do not reuse a `.venv` created on the host or in another image. A virtual environment
stores interpreter paths and native packages for one platform. Rebuild it in the
container when the image changes.

For a project with `uv.lock`, run:

```bash
rm -rf .venv
uv sync
uv run pytest
```

For a project with `requirements.txt`, run:

```bash
rm -rf .venv
uv venv --python 3.14
uv pip install -r requirements.txt
```

Use `python3 -m venv .venv` when the project does not use uv.

### Browsers

A repository's own Playwright (vitest browser mode, Playwright tests) downloads the
browser build its version needs. `PLAYWRIGHT_BROWSERS_PATH` points those downloads at
`/home/bun/.mica/server/ms-playwright`, on the state volume, so a redeploy keeps
them. Each build is about 280 MB. Playwright deletes builds that no installed version
still uses whenever it installs a new one.

Mica's own browser tool and its UI tests use the Debian `chromium` instead, and
need nothing from this directory.

mica's browser tool checks system browser paths first, including `/usr/bin/chromium`.
It runs headless, so the agent loads pages and takes screenshots without showing a window.
Keep `shm_size` in Compose because Chromium uses `/dev/shm` for renderer memory. Docker
gives a container 64 MB of that by default, and one real page needs more.

### Memory limit and image size

The container is capped at 6 GB of memory (`MICA_MEM_LIMIT`, any Docker size such as
`8g`). The agent hosts, language servers, terminals and browsers all count against it. A
machine that runs out of memory swaps, and swapping stalls every container on it, so a
cap that kills one process in here is the better failure. Raise it for large
repositories or many projects open at once.

gcloud is the one tool here that is not pinned, because Google's apt repository serves
only current versions and a pin would break a later rebuild. It is also the biggest
piece by a wide margin, about 800 MB, since it brings its own python and gsutil. If you
never touch Google Cloud, set `MICA_WITH_GCLOUD=0` before building to leave it out.

### Memory

The agent's long-term memory is one SQLite file, `<agent-dir>/.mica/memory.sqlite`,
inside the state volume, searched with SQLite's built-in FTS5 keyword index. It needs no
extra service and is on by default; `MICA_MEMORY=off` removes the agent's memory
tools, and the Memory pane can still list what was saved.

### Command output reduction

The image includes RTK v0.51.0 for amd64 and arm64. Release archives are checked
against pinned SHA-256 checksums before extraction. No runtime installation occurs.
The `commandOutput.rtk` setting accepts `auto` (default) or `off`. Supported bash
commands are rewritten before approval, and complete underlying output is kept in
the session's `local/command-output` artifacts. The model gets bounded output, not
the raw log. Byte reduction measurements do not imply billing savings.

Isolated synthetic fixtures (`bun scripts/measure-command-output.ts <rtk-binary>`),
measured with the verified v0.51.0 release, count stdout plus stderr bytes:

| Fixture | Before | After |
| --- | ---: | ---: |
| Git status | 1790 | 1790 |
| Git log | 6490 | 284 |
| Passing Bun tests | 3065 | 74 |
| Failing Bun test | 123 | 124 |
| ESLint warnings | 8752 | 608 |
| npm install (upstream passthrough) | 7665 | 7665 |

These are fixed fixture outputs, not repository runs. Reduction is not guaranteed;
the small failing-test fixture grows by one byte. No packages are installed.

RTK is installed in `/usr/local/bin` at image build time. The language servers are
package-local dependencies copied with `/app`: `typescript-language-server` for TS/JS
and pyright for Python. The Dockerfile checks their version entry points using Node.js
in the runtime stage. The agent host starts and owns the language-server processes on
demand and closes them with the host; they are not separate Compose services. Tool
execution runs as the configured PUID/PGID after the entrypoint drops privileges.
See [Code navigation](settings.md#code-navigation) for the `lsp` tool.

## Building through a deploy tool

Nothing extra to configure. Such tools normally run `docker compose pull`, then
`docker compose build`, then `docker compose up`, and a pull would fail here, because the
image is built locally and exists in no registry:

```text
pull access denied for mica, repository does not exist or may require 'docker login'
```

The compose file sets `pull_policy: never` on the service, so `pull` reports `Skipped`
and succeeds, and `up` uses the image the tool just built instead of building it again.
Keep that line if you edit the file. A tool that runs only `pull` and `up`, with no build
step, would keep the old image; have it run `docker compose up -d --build` instead.

If the build log shows `exporting to oci image format` and `sending tarball`, the build
ran in a `docker-container` builder, which packs the whole image (several GB) into a
tarball and loads it into Docker on every deploy, even when every layer is cached. Run
`docker buildx ls` on the server; if the builder marked `*` is not the `docker` driver,
`docker buildx use default` switches to the one that writes into Docker directly.

## Credentials and state

A fresh container has no accounts and none of your settings. Starting it and pairing a
browser is not enough. The agent refuses every model call until it has credentials.

In the paired mica UI, open **Settings**, then **Models & providers** >
**Providers**. Choose **Sign in** for your provider and verify that it shows as
signed in. To renew a login, choose **Sign in again**.

An API key in the environment still works for a provider that takes one. Put it in a
`.env` file next to `docker-compose.yml` and uncomment `env_file`. Subscription logins
cannot work that way, because they are grants rather than keys. A stored login goes before a
key in the environment, so to use the key, **Remove** the login under **Providers** first.

Signing in with a Claude account uses Pi's own login, and what you use through it is charged
as extra usage, not to your Claude plan. What Anthropic
[supports in other applications](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)
is an API key, in `ANTHROPIC_API_KEY`.

### Bring your own Pi setup

If you already use Pi on another machine, its folder `~/.pi/agent` holds your logins,
settings, skills and conversations. In the container that folder is `pi-agent/` in the
state volume. To carry it over, start the container once so that it prepares the state
directory, stop it, and copy the contents into `pi-agent/`. The example uses the default
`MICA_STATE` path:

```bash
docker compose stop
sudo cp -a /path/to/your/.pi/agent/. data/mica/pi-agent/
sudo chown -R 1000:1000 data/mica/pi-agent
docker compose start
```

Use your own `PUID` and `PGID` in the `chown` command.

Conversations need one decision that nothing else does. Every session records the absolute
directory it ran in:

```json
{"type":"session","version":3,"cwd":"/home/you/Projects/my-project"}
```

So a transcript is tied to where the work happened, and if that path does not exist in the
container the session still lists but cannot be reopened.

The reliable answer is to keep the path, not to rewrite thousands of files. Mount your
code inside the container at the same absolute path it has on your old machine:

```
MICA_WORKSPACE=/volume1/code
MICA_WORKSPACE_MOUNT=/home/you/Projects
```

`MICA_WORKSPACE` is where the code lives on the server. `MICA_WORKSPACE_MOUNT` is
where it appears inside the container. Match the second to your old path and every old
session opens as it did before. Nothing is rewritten, so nothing can be corrupted.

With this done, use container paths that match, so `/home/you/Projects/my-project`
rather than the server's path, when you open a folder in the UI.

### What is on the state volume

The state volume holds credentials, sessions, history and the paired device database. Back
up `./data/mica`. It is in `.gitignore`, so it will not be committed by accident.

Inside the container it is mounted at `/home/bun/.mica`, and what it holds belongs to
different owners:

| Path | Owner | What is in it |
| --- | --- | --- |
| `pi-agent/` | the agent | Credentials, conversations, skills, agents, MCP state |
| `server/` | mica | Preferences, paired devices, usage, quota samples, browser profiles, logs, the gcloud login, uv, Playwright browsers |
| `tmp/` | the container | Temporary files. Every start clears it except `pi-subagents-*`, which holds helper transcripts so their records survive a deploy |

The entrypoint links Pi's standard `/home/bun/.pi/agent` path to the `pi-agent/`
directory inside the volume, so an upgrade does not copy, hide or replace credentials
and sessions. Global skills and agents are at `/home/bun/.pi/agent/skills` and
`/home/bun/.pi/agent/agents`.


### Moving the state somewhere else

`MICA_STATE` overrides where that directory lives. Set it when the compose file
sits somewhere you do not control. A deploy tool that clones the repository may clone it
again, and `./data/mica` is then inside a directory that it replaces. None of your state is
tracked by git, so that would lose it.

Use an absolute path on local storage. Avoid an SMB or NFS mount: the paired-device and
agent databases use SQLite, which does not lock dependably over a network filesystem. A
folder that the server itself shares is fine, as long as the path you give here is local.

Move it with the container stopped, so nothing is written while you copy:

```bash
docker compose stop
sudo mkdir -p /volume1/docs/mica
sudo cp -a data/mica /volume1/docs/mica/agent-state
```

`cp -a` keeps the ownership, which has to stay the `PUID` and `PGID` you run as. Then
put the new path in the environment, in a `.env` file beside `docker-compose.yml` or in
your deploy tool:

```
MICA_STATE=/volume1/docs/mica/agent-state
```

Start it and check both halves came across:

```bash
docker compose up -d
curl http://localhost:30141/api/health
docker compose exec mica /usr/local/bin/docker-entrypoint.sh devices list
```

Your paired devices must all still be listed, and your sessions must still be in the
sidebar. Only then remove the old copy:

```bash
sudo rm -rf data/mica
```

Nothing inside a session refers to this path, so moving it breaks no history. Sessions
record the directory the agent ran in, which is the workspace mount below, not this one.

## The workspace

The agent can only work on paths it can see. Mount your projects directory:

```bash
MICA_WORKSPACE=/volume1/code docker compose up -d
```

Inside the container that path is `/workspace`, or what you set as `MICA_WORKSPACE_MOUNT`, and
a browser's first session starts there. After that, mica offers the folder you used last. Use
container paths in the UI when you open a folder, so `/workspace/my-project`, not the server's path.

Work in any other folder that is not on a volume, such as `/home/bun`, is lost when the container is
recreated, as an update does.

Set `PUID` and `PGID` to the account that owns those files. The entrypoint moves the
container user onto those ids before the server starts, so new files belong to you. It
does not change the ownership of files already in `/workspace`.

Two rules about ids. `PUID=0` is refused, because the agent would then write as root on
every mounted path. Do not set `user:` in the compose file either: it takes effect before
the entrypoint runs, so `PUID` and `PGID` are ignored and the state directory is never
prepared. The entrypoint checks for this and exits with a message rather than failing
later inside the device database.

Git refuses to read a repository owned by another user. The image sets
`safe.directory=*` for this reason, so a checkout owned by any id still works.

## Let the agent use GitHub

Without this, the agent cannot push or open a pull request. It reports no token, no SSH
key and no login, because the container has none of yours. The `gh` login on the server is on
the host filesystem, and nothing of it is mounted in.

The Code-session GitHub integration also uses the server container's `gh` login or
`GH_TOKEN`. For a fine-grained token used only for the integration, select the
repositories you need and grant read access to Pull requests, Issues, Checks,
Commit statuses, and Actions. Omit permissions for surfaces you do not use.
You do not need write permissions unless you also want agents to push or open PRs
through their regular Git or CLI tools. No webhook or GitHub App is needed.

### What it costs you

Decide this before you do it. Mounting your `gh` login hands the container your whole
GitHub account, everything that login can reach.

The risk is not someone breaking in. It is that the thing holding the credential is an
agent that reads text it did not write: repository files, dependency code, issue bodies,
web pages you point it at. Any of that can carry instructions aimed at it. That needs no
attacker on your network.

Weigh it against what the mica state volume already contains: provider keys and
model grants. The container is already trusted with real secrets; mounting repositories
widens that access.

If you would rather bound it, skip the mount and use a fine-grained personal access
token instead. Put `GH_TOKEN` in a `.env` file next to `docker-compose.yml` and uncomment
`env_file` there, which passes it to the container. Give the token an expiry, and limit it to
the repositories you want touched. For pushing or opening PRs, grant Contents and
Pull requests write access as needed. `gh` reads `GH_TOKEN` on its own.

### From Settings, until the container is recreated

Settings > General > GitHub signs the container in without a terminal. `gh` keeps that
login in `~/.config/gh`, which is not on a volume, so it is lost when the container is
recreated, as an upgrade does. A restart keeps it. For a login that stays, mount one as
below or set `GH_TOKEN`. Settings then shows the account and offers no sign-in or
sign-out, because the next start would undo it, and signing out would end the login on
the host too.

### Doing it

Everything here goes in your `.env` beside `docker-compose.yml`, or in your deploy tool's
environment. No file needs editing, which matters when a deployment tool owns
the compose file.

```
MICA_GH_HOSTS=/home/you/.config/gh/hosts.yml
GIT_AUTHOR_NAME=Your Name
GIT_AUTHOR_EMAIL=you@example.com
```

The two `GIT_AUTHOR_` variables matter on their own. Without them a commit inside the
container fails with "Author identity unknown", whatever you do about tokens. Settings >
General can set the name and email address too, but only until the container is recreated,
because `~/.gitconfig` is not on a volume.

Then recreate the container, because a changed mount needs more than a restart:

```bash
docker compose up -d
```

Check it took:

```bash
docker compose exec mica gh auth status
```

That must name your account. If it says you are not logged in, look at the next part.

### How it works, and what can go wrong

`gh` rewrites its own configuration when it starts, so it cannot use a read-only file.
The entrypoint copies your file to a private one inside the container and points `gh` at
the copy, so `gh` can do as it likes and your own file is never written to. It also runs
`gh auth setup-git`, which is what lets `git push` authenticate.

Four things to know:

- **The login must not expire.** Newer versions of `gh` make logins that expire and are
  replaced at every renewal. The host and the container would each renew their own copy,
  and the other one would stop working. Sign in on the host with
  `gh auth login --no-expiring`.
- **The copy happens at start.** Sign in again on the server and the container keeps the old
  token until you restart it.
- **The token has to be in the file.** `gh` can keep it in a system keyring instead, and
  then there is nothing to mount. Check with
  `grep -c oauth_token ~/.config/gh/hosts.yml` on the server. Zero means a keyring, and you
  want the `GH_TOKEN` route instead.
- **Ownership does not matter.** The copy is made by root before the container drops to
  your `PUID`, so the file on the host can belong to anyone.

## Let the agent use Google Cloud

Two things want this: the agent's Vertex AI provider and `gcloud` in your own repositories.
Both read the same login, and `gcloud` is already in the image.

### Sign in

Set the project and the region first, in your `.env` beside `docker-compose.yml` or in
your deploy tool's environment. The agent counts Vertex as signed in only when a
credential, a project and a region are all there, so with these empty it stays off:

```
GOOGLE_CLOUD_PROJECT=my-project
GOOGLE_CLOUD_LOCATION=europe-west1
```

Then sign in once. The container has no browser window, so ask for the paste flow. Use
`-u bun`, which runs the command as the account the agent runs as:

```bash
docker compose exec -u bun mica gcloud auth application-default login \
  --no-launch-browser
```

It prints a URL. Open it on your own machine, sign in, and paste the code back. Check it
took, which prints an access token and nothing about your account:

```bash
docker compose exec -u bun mica gcloud auth application-default print-access-token
```

A new agent picks the login up straight away, so no restart is needed.

`-u bun` matters. An `exec` without it runs as root, because `gosu` only changed the
first process, and gcloud writes the credentials file readable by its owner alone. The
agent then cannot read it, and gcloud itself starts warning that it cannot write its
logs. If that has already happened, hand the directory back without a restart:

```bash
docker compose exec -u 0 mica chown -R 1000:1000 /home/bun/.mica/server/gcloud
```

Use your own `PUID` and `PGID` there if they are not 1000. A restart also repairs it,
because the entrypoint claims that directory on every start.

### Where the login is kept

`CLOUDSDK_CONFIG` sends gcloud's directory to `/home/bun/.mica/server/gcloud`, inside the state
volume. Left at gcloud's own default it would sit in `$HOME`, which is not on a volume,
and every rebuild would ask you to sign in again.

The Vertex provider does not read `CLOUDSDK_CONFIG`. It reads `GOOGLE_APPLICATION_CREDENTIALS`, and
otherwise looks in `$HOME/.config/gcloud`. So the entrypoint links `$HOME/.config/gcloud`
to the gcloud directory on every start, and both tools then agree on one place. A link
rather than a variable, because gcloud writes a new credentials file every time you sign
in, and a link needs nothing to happen afterwards. The link is skipped when something is
already mounted at that path.

Two other routes, if the default does not suit you:

- **A service account key.** Mount the key file and name it in
  `GOOGLE_APPLICATION_CREDENTIALS`. Narrower than your own account, and the better
  choice if you care about what the agent can reach.
- **A gcloud directory you already have on the host.** Mount it, then set
  `MICA_GCLOUD_CONFIG` to where it lands inside the container. The container writes
  to that directory, so it is shared with your own gcloud, not copied like the `gh`
  login is.

### What it costs you

The credentials file holds a refresh token for your Google account, with the
cloud-platform scope. The agent in the container can read it, and so can anyone who
pairs a device. That is the same bargain as the `gh` mount above. A service account key
with only the roles you need is the narrower option.

## Build the UI on a laptop

You do not need this in `combined` mode. Use it when you prefer the UI to run locally,
or when you want to develop against a remote server.

On the laptop, from a clone of this repository:

```bash
bun install
bun run build
bun run start:ui --open
```

That serves the built UI at `http://127.0.0.1:30142`. The build has no server address
baked into it. You type the address once, at pairing time, and the browser stores it.

Add the laptop's origin on the server, in the `.env` file or your deploy tool's environment,
then run `docker compose up -d` there:

```
MICA_ALLOWED_ORIGINS=https://mica.example,http://127.0.0.1:30142
```

In the UI, add a connection pointing at the server's public address and enter a fresh
pairing code.

## Updating

```bash
git pull
docker compose up -d --build
```

Sessions and paired devices live in the volume, so they survive a rebuild.

### Going back to an older image

The device database records which shape it is in, and the server refuses to start on a
shape it does not know. If an older image cannot read the database, the log says
`Unsupported mica auth database schema version: <n>`.

Back up `data/mica` before an update if you want the option to go back. Restoring that
directory restores the older shape along with your paired devices.

## Collect server logs

The server writes one JSON line for each useful event. The default level is `info`.
Use `debug` when you need request timing, history source, and event detail:

```
MICA_LOG_LEVEL=debug
MICA_DOCKER_LOG_MAX_SIZE=50m
MICA_DOCKER_LOG_MAX_FILES=5
```

Put these values in the `.env` file beside `docker-compose.yml`, or in your deploy tool's
environment. Recreate the container after you change them:

```bash
docker compose up -d --build
```

The compose file keeps five rotated Docker log files, with each file limited to 50 MB.
Change `MICA_DOCKER_LOG_MAX_SIZE` or `MICA_DOCKER_LOG_MAX_FILES` when you
need a different limit.

To send logs for a broken session, include the time range and the container state:

```bash
docker compose logs --no-color --timestamps --since "30m" mica > mica-incident.log
docker inspect mica --format 'restart_count={{.RestartCount}} started_at={{.State.StartedAt}} finished_at={{.State.FinishedAt}} status={{.State.Status}}' >> mica-incident.log
```

Every line includes a timestamp. WebSocket lines include a connection id and a request
id. Session lines include the session id. Logs include state, counts, error codes, and
timings. When an agent host fails, the server also records a bounded tail of its stderr.
That text comes from the agent, extensions, shell commands, and providers. It may contain
prompts, tool arguments, tool output, or credentials. Treat incident logs as private.

## Watchdog and debugger

A blocked event loop cannot notice itself. No timer fires and no signal handler runs,
so nothing inside the process can act, and Docker restarts on exit rather than on
unhealthy. One wedged server sat through twenty-six failed health checks. The
watchdog is what turns that into a restart. It probes `/api/health` from inside the
container and, after enough failures in a row, kills the server so the restart policy
replaces it.

| Variable | Default | What it does |
| --- | --- | --- |
| `MICA_WATCHDOG` | unset | `off` disables it. Unset means on, unless `MICA_INSPECT` is on |
| `MICA_WATCHDOG_FAILURES` | 6 | Failures in a row before it gives up |
| `MICA_WATCHDOG_INTERVAL` | 15 | Seconds between probes |
| `MICA_WATCHDOG_GRACE` | 90 | Silence allowed at startup, while a large session store is read for the first time |

The defaults are about a minute and a half of silence after the grace period. Leave
`MICA_WATCHDOG` unset unless you mean to force an answer: the entrypoint's rule
below only works while it is unset.

### Subagent check-ins

A different watchdog, on a different subject: this one watches the agents, not the
container. Every running subagent is looked at on an interval by a cheap read-only
agent, which is handed the last 24 KiB of its transcript and judges whether it is
progressing, stuck, or off-track. Every verdict shows on the helper's row. One that
finds trouble is also steered into the parent conversation, naming the agent and what
to do about it.

| Variable | Default | What it does |
| --- | --- | --- |
| `MICA_AGENT_CHECKIN_MINUTES` | 3 | Minutes a background subagent runs between check-ins. `0` disables them |
| `MICA_AGENT_CHECKIN_AGENT` | `Explore` | Agent type that reads the transcript. Wants to be read-only and cheap |

Each check-in is one model call of roughly 10k input tokens, so the interval is a cost
knob as much as a latency one: ten agents running for an hour is two hundred
check-ins. Foreground subagents are watched too, for the reader only: their spawner
is blocked awaiting them and could not read a warning until the thing it warns about
is over, so none is sent to it.

`MICA_INSPECT=on` starts Bun's inspector on `127.0.0.1:6499` inside the
container, for the one thing this container cannot explain about itself: a server
that stops answering with no error and no log. Bun 1.3.14 cannot service a debugger
pause while JavaScript remains in a tight synchronous loop ([upstream issue
#32548](https://github.com/oven-sh/bun/issues/32548)). For that case, collect external
process samples and persistent execution markers before reproducing it.
Set `MICA_INSPECT` to an `address:port` for a different port.

Turning the inspector on turns the watchdog off, because a process paused at a
breakpoint is supposed to be unresponsive and the watchdog would kill it under you.
Setting `MICA_WATCHDOG` yourself overrides that.

The inspector is loopback inside the container and deliberately not published: an open
inspector runs arbitrary code in there. Copy the complete `ws://127.0.0.1:6499/...`
URL, including its generated path, from the container startup log. Bun does not expose
a `/json/list` discovery endpoint.

Attach from inside the container, or forward the loopback port over SSH. Never
publish it.

## When something does not work

- **The connection screen stays after entering a code.** Check the server log for
  `refused a websocket upgrade`. The origin is missing from `MICA_ALLOWED_ORIGINS`.
- **The proxy reports the host as down, but the container is healthy.** It is reaching an
  address the port is not published on. See [Reverse proxy](#reverse-proxy) and set
  `MICA_BIND`, or put both containers on one network. Check what is published with
  `docker port mica`.
- **Pairing hangs, and the log shows no upgrade at all.** The proxy is not forwarding the
  WebSocket upgrade for that host.
- **The agent cannot see your code.** The path you opened is one of the server's. Use the
  `/workspace` path instead.
- **New files are owned by the wrong user.** `PUID` and `PGID` do not match the account
  that owns the workspace.
- **`PUID and PGID must not be 0`.** Use the id of a real account, for example 1000.
- **`/home/bun/.mica/server is not writable`.** The compose file sets `user:`. Remove it and use
  `PUID` and `PGID`, or chown the host directory to that id.
- **`/home/bun/.pi/agent is not writable`.** Ensure
  `${MICA_STATE}/pi-agent` belongs to the configured `PUID` and `PGID`; the
  entrypoint exposes that directory through Pi's standard path.
- **The page loads through the proxy but the socket fails with 401.** Basic auth at the
  proxy, in Safari. See "Before you expose this".
- **A tab that worked all morning drops to the connection screen, and the mica log
  shows no refusal.** The session of the proxy's sign-in page ran out. Reload the page and
  sign in again.

Read the log with:

```bash
docker compose logs -f mica
```
