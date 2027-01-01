# Running mica

mica needs **Bun** 1.3.14 or newer, because the agent ships as a Bun-only bundle, and at least one
model provider. The agent is a pinned dependency that `bun install` installs.

To run it in a container, see [docker.md](docker.md). There is also
[a package for Ubuntu and Debian](linux-package.md), which needs none of this.

## The three commands

Build the UI once, then choose one of the three:

```bash
bun install
bun run build
bun run start --open
```

- **`mica`** (the `bun run start` script) starts the API and serves the built UI from the same
  origin, `http://127.0.0.1:30141` by default. With `--open`, it creates a pairing code and opens the
  browser with that one-use code in the URL fragment, which the UI clears after pairing. Without
  `--open`, it prints the local URL, and a pairing code as long as no device is paired.
- **`mica-server`** (the `bun run start:server` script) runs only the API and WebSocket endpoint, on
  the system where the Pi agent hosts run. It does not need a UI build. It also prints a pairing code
  as long as no device is paired.
- **`mica-ui`** (the `bun run start:ui` script) serves the built static UI on the client system, at
  `http://127.0.0.1:30142`. It connects directly to the saved server URL. `--open` opens the browser.

Pi's own directory is `~/.pi/agent` (`--pi-agent-dir`), and the server keeps its state in
`~/.mica/server` (`--state-dir`). `--help` lists every option.

After an upgrade, restart the server and agent hosts together, and finish active work first. The
handshake refuses hosts with another protocol version.

## Pairing

Make a code on the server system:

```bash
bun run start:server pair
```

It is shown as `XXXX-XXXX`, expires after five minutes, and works once. The UI stores the resulting
device credential in its saved connection. The credential is revocable, and the server never stores
it in plaintext. List paired devices or revoke one by id:

```bash
bun run start:server devices list
bun run start:server devices revoke <device-id>
```

The list prints ids, names, and creation times, never credentials. Revocation closes
the device's active connections and blocks its next command. Pairing again creates a
new device; forgetting a connection in the browser does not revoke the old server record.

If the server uses another `--state-dir`, pass the same one to these commands. The direct binary forms
are `mica-server pair`, `mica-server devices list` and `mica-server devices revoke <device-id>`.

## Server and UI on different machines

A reverse proxy forwards `https://mica.example.com` and WebSocket upgrades to
`http://127.0.0.1:30141`. The UI runs on the client and connects to `https://mica.example.com`:

```text
server: mica-server on 127.0.0.1:30141
proxy:  https://mica.example.com → http://127.0.0.1:30141
ui:     mica-ui on http://127.0.0.1:30142
```

The server allows `http://127.0.0.1:30142` and `http://localhost:30142`. If the UI is hosted at
another origin, allow that exact origin with `--allow-origin`. mica needs a host of its own: there is
no base-path support.

## Who can reach it

Binding to anything but loopback exposes the API to your network. The control channel requires a
valid device credential, and refuses a browser origin that is not listed even with one. Anyone with a
paired device has the same full access as you, including the settings panel. There are no user
accounts or read-only devices. Only `mica-runner` has less: it can offer its
machine to agents and nothing else.

[Who may connect](architecture.md#who-may-connect) explains the checks, and
[Before you expose this](docker.md#before-you-expose-this) what to put in front of the server.
