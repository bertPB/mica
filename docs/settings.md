# Settings

mica writes agent settings to Pi's `settings.json`. The first change leaves a one-time copy of an
existing file next to it, `settings.json.mica-backup`. Settings of the `array` and `record` kinds are
shown read-only.

- [Trusting a repository](#trusting-a-repository)
- [Skills](#skills)
- [Claude Code marketplaces](#claude-code-marketplaces)
- [MCP servers](#mcp-servers)
- [Command output](#command-output)
- [Request limits](#request-limits)
- [Helper models](#helper-models)
- [Code navigation](#code-navigation)

## Trusting a repository

A repository can bring its own extensions, packages, MCP servers, plugins, helpers, workflows,
skills, prompts and settings. An extension or an MCP server runs any code it likes on the server, so
none of these load before you trust the repository.

A conversation in a repository that has some shows a question with what would load. Until you
answer, and after **Don't trust**, the conversation works without them. After **Trust repository** they
load into the open conversations in it, or as soon as the running turn and helpers finish.
`AGENTS.md` and the like are instructions, not code, and always load.

- One answer covers the repository with its subfolders and worktrees. It is not about other
  repositories inside it.
- Type `/trust` in a conversation to answer again.
- Repositories that were in use before mica asked count as trusted.
- The answers are in `trust.json` in the Pi agent directory, which Pi's command line reads too.
- **Settings > Trusting a new project** (`defaultProjectTrust`) decides for repositories you have not
  answered about: ask, trust all, or trust none without asking.

## Skills

In **Settings > Extensions > Skills**, switch between Global and Repository to see the folder used for
new skills. Select a skill to see its source and host file path. **New skill** creates a
`<name>/SKILL.md` under the Pi agent directory's `skills/` folder or under
the repository's `.pi/skills/` folder. **Edit skill** opens local skill files in a Markdown
editor. Package skills, Claude Marketplace skills, and files outside the editable
folders are read-only in Settings.

Saving updates the file and refreshes the list. Use **Reload skills** to apply the
change to an open coding session, or start a new session.

## Claude Code marketplaces

mica bundles [`pi-claude-marketplace`](https://github.com/acolomba/pi-claude-marketplace),
so Claude Code marketplaces can provide Pi skills and MCP servers without a second agent
runtime. **Settings > Extensions > Marketplace** shows installed versions, the date each install record
last changed, and the skills, commands, agents, MCP servers, and hooks it contains. Global
and Repository installs are listed separately. A higher version in the local catalog is
shown after **Catalog:**, not as a verified update.

The host checks Global catalogs on startup and daily, and checks the current repository's
catalogs when you open Marketplace, if you [trust it](#trusting-a-repository).
It skips catalogs checked in the last 24 hours.
Automatic checks update installed plugins only for marketplaces with `autoupdate` enabled.
**Refresh catalog** refreshes just the catalog for that scope. Expand an installed plugin
and choose **Update plugin** to update it even if `autoupdate` is off. Open sessions are not
interrupted; use `/reload` in an open coding session to pick up updated plugins.

To opt a marketplace into plugin updates, run `/claude:plugin marketplace autoupdate <marketplace> --scope user`
in a coding session. Use `--scope project` for its Repository copy.

If a plugin is hosted in a separate private Git repository, update it from a coding
session with `/claude:plugin update <plugin>@<marketplace> --scope user` so it can
authenticate. Use `--scope project` for a Repository install.

To install plugins from a session opened in a marketplace repository:

```text
/claude:plugin marketplace add . --scope project
/claude:plugin install <plugin>@<marketplace> --scope project
/reload
```

The repository configuration is `.pi/claude-plugins.json`. Review third-party plugin code
before installing it: marketplace plugins can execute with the agent's full permissions.

## MCP servers

In **Settings > Extensions > MCP servers**, choose **Add server** to configure a remote HTTP(S) server with
a name, URL, and optional bearer token. This saves the configuration without testing
the connection. For servers that use OAuth, open the saved server and choose **Sign in**.

**Import servers** accepts an `mcpServers` JSON document by pasting, uploading,
or selecting discovered server-side configurations, including Claude's `~/.claude.json`
and its selected-project entries, and the repository's `.mcp.json`. Preview selected
entries, collisions, scope and destination before importing. No active conversation is
needed to add or import servers.

Discovered imports stay linked to their source and follow its changes. Paste and upload
retain snapshots, not links to browser-local files. mica writes links, snapshots
and repair overrides under `mica.mcp` in `<agentDir>/settings.json` (global) or
`<cwd>/.pi/settings.json` (project); it never edits Claude or adapter configuration files.
Project configuration outranks global configuration. Within each scope, managed links
and snapshots sit below native definitions, and managed overrides apply last.

**Edit configuration** replaces fields through mica-owned overrides. **Remove**
explicitly removes a field; **Inherit** drops that field's override so lower layers
apply again. **Reset override** removes the selected scope's repair, not its source.
Secrets are write-only and redacted in previews; blank secret inputs keep stored values.
Changing a URL or transport strips inherited credentials rather than forwarding them
to another endpoint.

**Check connection** and **Retry** run explicit, short-lived, cancellable directory
checks. They may start the configured server, but never call tools or replace a
conversation's connection. **Sign in** provides an authorization link and accepts the
full callback URL pasted back into Settings, including its `code` and `state` query
parameters, even if the localhost page cannot load. Incomplete URLs and callbacks from
older attempts can be corrected without cancelling the current sign-in. Rejected or
expired authorization codes require a new sign-in.

Sign-in flows belong to the initiating connection, directory, server and configuration
revision; they expire and are cancelled on disconnect or configuration changes.
Servers without dynamic OAuth client registration need a configured OAuth client ID
or a bearer token supplied through **Add server** or **Edit configuration**. A URL alone
does not establish authentication or enable its tools for Chat.

Saving does not interrupt a turn. Use **Reload conversation tools** on an idle
conversation to apply pending changes. This reloads that conversation's extensions,
skills, prompts and tools, not just its MCP connections. If its agent has been detached
while idle, it is reattached automatically before reloading.

### MCP servers in Chat

MCP configuration and Chat's enabled-tool selection are shared across all Chat conversations
on the connected server. **Settings > Extensions > MCP servers** works before opening a conversation; importing
or editing a server in Chat writes global configuration. A selected conversation supplies
only its live connection status.

MCP integrations are opt-in for Chat. Open a server in **Settings > Extensions > MCP servers** and select
**Enable for Chat**. This allows that server's tools across all Chat conversations, subject
to its existing tool restrictions. Use **Reload conversation tools** to apply the change
to an existing conversation when it is idle.

For a narrower tool selection, the agent directory's `settings.json` accepts
`mica.chatMcpTools`, mapping global MCP server names to the tools Chat may use:

```json
{
  "mica": {
    "chatMcpTools": {
      "my-documents": ["search", "get_document"]
    }
  }
}
```

Names and glob patterns use the MCP adapter's existing tool selectors. Chat does not
inherit project MCP servers, and this selection cannot widen a server's existing tool
restrictions. Without an explicit selection, no MCP server tools are exposed to Chat.
The selection applies to discovery, direct MCP calls, and `mcpScript`, not just the UI.

### Background MCP tasks

For a server that supports the
[MCP Tasks extension](https://modelcontextprotocol.io/extensions/tasks/overview),
enter `{"protocolVersion": "auto"}` under **Edit configuration > Advanced JSON patch**,
save, and reload the conversation tools. The server can return a task ID right away
instead of blocking the conversation. When it finishes, the result is delivered to
that conversation. Reopening a closed conversation resumes tracking while the server
still retains the task.

Use `/mcp-adapter tasks` to list running tasks and
`/mcp-adapter tasks stop <server>/<taskId>` to request cancellation. The server may still
finish the work. Servers that do not advertise Tasks keep returning ordinary tool results.

## Command output

`commandOutput: { "rtk": "auto" }` uses an already installed RTK 0.51.0 or newer.
Set `rtk` to `off` to disable it. mica never installs RTK into your environment, but the
[Docker image](docker.md#command-output-reduction) includes it.
Supported bash calls are normalized before approval, which shows the original and
effective command. Parent and trusted child calls retain raw output under the session's
`local/command-output` artifacts; the tool card links to the log. The model receives
bounded output, and is told where the raw log is only when RTK shortened what it saw.
Missing or incompatible RTK leaves commands unchanged and is reported in tool details.
Output byte reduction is not a claim about billed token savings.
Native filesystem filters and compound shell commands remain unchanged when their
complete output cannot be captured. Settings changes apply before the next bash call.
Help and version flags bypass RTK so diagnostic output describes the requested tool,
not its output-reduction wrapper.

## Request limits

The server coordinates admission across hosts per credential, defaulting to four
concurrent requests. `admission` accepts `maxConcurrentRequests` and optional
`rootTokenLimit` and `rootCostLimit`. Quota exhaustion pauses requests; cancellation
does not release held reservations before termination is confirmed.

Cleanup of a reattached host identifies processes by PID, not by process start identity, so PID
reuse can delay it.

## Helper models

Children inherit mandatory execution policy, including a read-only parent's restrictions.
`Agent` accepts a configured `role`; explicit model wins over role, then agent-type
model, then parent model. Explicit thinking wins over configured effort. Unconfigured
roles fail rather than silently falling back. `context: "brief"` with `brief` and
optional `references` sends a focused handoff instead of inherited conversation history;
it cannot be combined with `inherit_context`. Routing choices are recorded.

## Code navigation

The read-only `lsp` tool supports TypeScript/JavaScript through
`typescript-language-server` and Python through pyright. Both are package dependencies;
Node.js must be on the agent host's PATH. No global language-server install is needed.
A repository's own TypeScript version is used once you [trust it](#trusting-a-repository), and
mica's version until then.
For example: `{ "operation": "definition", "path": "src/app.ts", "line": 10,
"character": 4 }`. Positions are 1-based UTF-16. Other operations are `references`,
`document_symbols`, `workspace_symbols` (with `query`), and `diagnostics`.
Optional `content` and `version` describe an unsaved buffer without writing it.
Files must stay inside the workspace and under 1 MB. Results are bounded to 200 items
and about 32 KB, with a 15-second timeout. Unsupported files or missing runtimes fail
explicitly; this is navigation, not a code-editing tool.
