# Development

## Development servers

```bash
bun run dev:server   # scratch server on :30141
bun run dev:ui       # vite on :30142; open the `pair:` link dev:server prints
```

The `pair:` link pairs a fresh browser on open (one use, five minutes; restart
`dev:server` for another). The development UI connects to its saved server URL
directly; it does not proxy `/api` or `/ws`. New sessions go to `.spike-scratch/dev/`;
the sidebar also lists your real history, read-only, and nothing of yours is written.

To see a UI state without spending quota, start a session on the **Scripted states**
model (`dev/states`) and send one word, such as `ask`, `approve`, `tools`, `slow`, `helpers`,
`think` or `error`; anything else lists them all. It is a scripted model loaded into every
dev host, so the question card, approval card, running helpers and the rest arrive
through the real host and server. `approve` asks only with approvals turned on in the
session menu. Pick the folder `.spike-scratch/dev/work`: the `helpers` agent lives there.
To exercise the static UI command instead, run `bun run build` and then
`bun run start:ui --open`.

For the desktop app, see [desktop.md](desktop.md#run-it-while-you-change-it).

## Checks

```bash
bun run type-check
bun run test
bun run build
bun run check        # Biome, formatting and linting; `check:fix` applies safe fixes
```

Tests run per package. A bare `bun test` at the repository root finds no files and still passes.
`bun run build` must produce `packages/ui/dist/index.html`. The browser tests of `packages/ui` need
Chromium at `/usr/bin/chromium`.

The split-runtime contract has focused checks:

```bash
bun test packages/protocol/src/protocol.test.ts \
  packages/server/src/auth/device-store.test.ts \
  packages/server/src/origin-guard.test.ts \
  packages/server/src/server.test.ts \
  packages/cli/src/args.test.ts \
  packages/ui/src/lib/client.test.ts \
  packages/ui/src/lib/connections.test.ts \
  packages/ui/src/serve-args.test.ts \
  packages/ui/src/serve.test.ts \
  packages/ui/src/lib/files-store.test.ts \
  packages/ui/src/store.test.ts \
  packages/ui/src/static-assets.test.ts
```

They cover one-use five-minute pairing, credentials stored only as hashes,
credential persistence and revocation, origin checks, the public minimal health route,
authenticated reads, protocol handshakes, and stale callbacks after a profile switch.
They also cover the UI server's GET, bodyless HEAD, 405, missing-build, help, and version
paths.

## Split smoke check

Use three terminals from the repository root:

```bash
bun run dev:server
```

```bash
bun run start:ui --open
```

```bash
bun run start:server pair --state-dir .spike-scratch/dev
```

In the browser at `http://127.0.0.1:30142`, add `Dev server`, use
`http://127.0.0.1:30141`, and enter the printed code. The existing scratch session list
must appear. Reloading must reconnect without another code. Open a server file: viewing,
Copy path, and Use in chat work, while Open in editor is absent for this remote profile.

List and revoke the paired device from a fourth terminal:

```bash
bun run start:server devices list --state-dir .spike-scratch/dev
bun run start:server devices revoke <device-id> --state-dir .spike-scratch/dev
```

The list shows the connection name but no credential. Within two seconds of revocation,
the browser must return to the connection screen. The deleted credential must fail to
reconnect; a new five-minute pair code must restore access as a new device.

Finally, check the external root route when the proxy is available. Start the backend on
loopback, allow the actual UI origin, and connect to
`https://mica.example.com`. The browser must use
`wss://mica.example.com/ws`, complete the HTTP 101 upgrade, authenticate, and show
the same server sessions. There is no base-path variant to test.

## The look of the UI

[`packages/ui/DESIGN.md`](../packages/ui/DESIGN.md) describes the design system. Read it before you
change how something looks.
