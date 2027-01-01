# Architecture

## Processes

The agent has no server mode: no daemon, no HTTP API, nothing a browser can talk to.
mica supplies the backend and keeps the process boundary explicit:

```
mica (combined) ──local browser──▶ server + UI
mica-ui (static) ──HTTPS + WebSocket──▶ mica-server ──unix socket──▶ agent host
                                                   │
                                                   └─ in-process: session listing, history, model catalog
```

`mica` is the one-system convenience command: one process runs the API and serves
the built UI. `mica-server` runs only the API and WebSocket endpoint, so it can stay
with the agent on a server system. `mica-ui` serves the static web application on
the client system. The UI connects to the server's root URL; it does not proxy the API.

Live sessions belong to an agent host, one per project directory, reached over a unix
socket. Unsubscribing a view and short connection losses remove only that socket's
subscription; they do not stop the host immediately. The supervisor detaches quiet
sessions after the idle timeout (default 15 minutes) or the viewer grace period
(default 10 minutes after the last viewer leaves). A value of `0` disables only
that timer. Listing and
detached history read from disk; attached history uses the live host.

The server owns settings, provider credentials, workspaces, files, git operations, tool execution,
and which models are hidden from the picker. The UI owns only appearance preferences,
saved connection profiles, and its device credential.

A socket protocol of mica's own was chosen over ACP deliberately. ACP is a real,
substantial surface, but its event mapper flattens everything into standard chunk
kinds, losing branching, paged history, cost and token stats, subagent trees, model
cycling, and compaction control.

mica started on [oh-my-pi](https://github.com/can1357/oh-my-pi) (`omp`), a fork of Pi, and moved to
Pi itself. omp is still a pinned dependency, because conversations from that time read their
attachments through it, but nothing launches it.

## Work on a PC

The agent stays on the server. For a session or thread on a paired Windows PC, each shell or file
operation is sent to that PC over the connection `mica-runner` opened, and runs there only while the
user's approval for that session or project is active. The desktop app installs and pairs
`mica-runner`, but takes no part in the work. See [desktop.md](desktop.md#let-agents-work-on-this-pc).

## Who may connect

The first WebSocket message authenticates a paired device or completes a five-minute,
one-use pairing code. Ten wrong codes spend the pending code, so it cannot be ground
down. A successful pair creates a revocable device credential; credentials are never
placed in URLs, cookies, or logs.

The control channel is also gated by an exact browser-origin allowlist, not by the bind
address. Binding to loopback does **not** keep a browser out: WebSocket is exempt from
the same-origin policy, so without this check any page you happened to have open could
connect to `127.0.0.1` and drive the agent, including writing settings that outlive the
process.

For a browser, the `Origin` value must exactly match one configured allowed origin,
including its scheme, hostname, and port. An unknown browser origin receives HTTP 403
even when it has a valid device credential. An originless native or script client may
upgrade, but must authenticate in its first WebSocket frame. Wildcard binds include the
loopback origins needed by the combined local browser; all other browser origins must be
listed explicitly.

The desktop app is the one exception to listing an origin yourself. Its window is not
served over the network, so it has a fixed origin per platform, `tauri://localhost` on
macOS and Linux and `http://tauri.localhost` on Windows. Those are trusted by default.
The check names the scheme as well as the host, so another custom scheme is still
refused.

`/api/health` is public and returns only `ok` and the protocol version. Every other
`/api/*` read requires `Authorization: Bearer <device-credential>` and returns a 401
`unauthorized` error when it is missing or invalid. `/bridge/*` remains private behind
its bridge-token and child-token checks. Static UI files are public, and so are
[shared artifacts](using-mica.md#artifacts) under `/s/*`. Keep the UI on a
dedicated trusted origin because that origin can read its saved device credential. The UI cannot
be shown in a frame on another page, such as a dashboard: its files are served with
`X-Frame-Options: DENY`, so that no page can trick you into clicking in it.

## Live delivery

Before live delivery, every WebSocket subscription or transferred subscription receives an
out-of-band `session-sync` frame with the session id, transcript revision, final sequence,
replay start, and `resetRequired`. Event cursors belong to one socket and must not be reused
on another socket. A transcript revision change is the only timeline reset. History reads are
stable transactions that commit the page over its baseline and then replay later events from
the same revision.

Each paired browser keeps the conversation list and up to 20 recent transcripts (at most
200 messages each, 15 MB in all) in IndexedDB, so a reload or a cold open draws them
before the connection is up. Those copies are for display only: the server's page always
replaces them, and nothing saved is used as a replay cursor. A turn still running is never
saved. Forgetting a server in the connection screen deletes its copies, and a
conversation's copy goes when the conversation is deleted.

## History and usage

History uses canonical source anchors and source-level compacted paging. Cross-session
search uses a rebuildable FTS5 index, and main and helper transcripts are virtualized.
Cold paging still builds an index and can cost more than a full read; warm pages parse
only selected payloads.

Provider requests are recorded once in durable `requests.jsonl`, with exclusive parent
and child usage and root aggregates. Costs are API-equivalent estimates, not subscription
bills; unknown cost remains unknown. Cache diagnostics separate observed changes from
inferred misses and show estimated context composition and rebuild cost.

## Packages

| Package | What it is |
|---|---|
| `packages/protocol` | The wire contract. Owned types plus zod schemas, validated on both ends. Keeps Pi's internal model from reaching clients. |
| `packages/server` | The API and WebSocket server, session supervisor, device authentication, and agent-host pool. It owns all server-side state and tools. |
| `packages/ui` | The React web app and `mica-ui` static-file command. |
| `packages/cli` | The `mica` combined launcher and `mica-server` API-only launcher. |
| `packages/agent-host` | Holds base Pi sessions for one project directory and serves them to the server over a unix socket. |
| `packages/desktop` | The Tauri window around the same UI, a client with no server inside it. Also `mica-runner` and the script for the Windows VM. |
