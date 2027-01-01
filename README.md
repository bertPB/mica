<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/header-dark.svg">
    <img src="docs/images/header-light.svg" alt="mica" width="100%">
  </picture>
</p>

<p align="center">
  <b>A web UI and server for the <a href="https://github.com/earendil-works/pi">Pi coding agent</a>.</b><br>
  The agents run on your server. You work with them from a browser, a desktop app or your phone.
</p>

<p align="center">
  <a href="#what-it-does">What it does</a> ·
  <a href="#how-it-fits-together">How it fits together</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#documentation">Documentation</a>
</p>

<p align="center">
  Install the server:
  <a href="#ubuntu-and-debian">Ubuntu and Debian</a> ·
  <a href="#linux-in-docker">Linux, in Docker</a> ·
  <a href="#linux-from-source">Linux, from source</a> ·
  <a href="#the-windows-app">Windows</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/project-dark.png">
  <img src="docs/images/project-light.png" alt="A project in mica. The conversation in the middle has started three threads. The pane on the right lists them: one waits for an answer, one is working and one is done." width="100%">
</picture>

## What it does

### <picture><img src="docs/images/icons/projects.svg" alt="" width="24" height="24" align="absmiddle"></picture> Projects with parallel threads

You tell the project conversation what you want. It starts a thread for each piece of work,
passes on your follow-ups and reports the results. Every thread is a conversation you can open,
with its own git worktree and branch. Three work at the same time, and the rest wait their turn.

### <picture><img src="docs/images/icons/machines.svg" alt="" width="24" height="24" align="absmiddle"></picture> Work on your Windows PCs

Pair a PC, and a session or project can use its files and shell once you approve that. A thread
in a project can use several machines. In the picture it builds on one PC, copies the result to a
test machine and runs it there. You switch it on in the desktop app, and it goes on with the window
closed. `mica-runner`, the program that does the work, also runs on a PC without the app.
A script sets up a Windows virtual machine where agents can also
[see and operate the screen](docs/desktop.md#the-screen-of-a-vm), so they leave your own screen and
mouse alone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/machines-dark.png">
  <img src="docs/images/machines-light.png" alt="A thread that builds an app on the PC WORKBENCH, copies it to TEST-VM and runs a check there." width="100%">
</picture>

### <picture><img src="docs/images/icons/artifacts.svg" alt="" width="24" height="24" align="absmiddle"></picture> Artifacts

Ask for a mockup, diagram or document and it opens next to the conversation. An artifact can hold
several variations, and earlier versions stay available. Comment on one, tell the agent which
variation to use, or share a frozen copy through a public link.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/artifact-dark.png">
  <img src="docs/images/artifact-light.png" alt="A thread asks which of two mockups to build. The first one, a sowing calendar, is open in the pane next to it." width="100%">
</picture>

### <picture><img src="docs/images/icons/phone.svg" alt="" width="24" height="24" align="absmiddle"></picture> On your phone

The same UI has a phone layout and can be added to the home screen. Read along, answer a question
or start something new.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-project-dark.png">
    <img src="docs/images/phone-project-light.png" alt="The project conversation on a phone" width="31%">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-question-dark.png">
    <img src="docs/images/phone-question-light.png" alt="Answering an agent's question on a phone" width="31%">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-chat-dark.png">
    <img src="docs/images/phone-chat-light.png" alt="A conversation in Chat on a phone" width="31%">
  </picture>
</p>

### And also

<picture><img src="docs/images/icons/chat.svg" alt="" width="20" height="20" align="absmiddle"></picture> **Chat** is a separate space for questions that have nothing to do with a repository. It has its own conversations, projects and memory.

<picture><img src="docs/images/icons/plan.svg" alt="" width="20" height="20" align="absmiddle"></picture> **Plan mode** settles the approach first. The agent writes a plan you can discuss, edit and start.

<picture><img src="docs/images/icons/browser.svg" alt="" width="20" height="20" align="absmiddle"></picture> **A browser for the agent**, on the server. You can watch its pages, and click and type in them.

<picture><img src="docs/images/icons/changes.svg" alt="" width="20" height="20" align="absmiddle"></picture> **Changes, files and terminals** open next to the conversation. Review a diff, commit and push.

<picture><img src="docs/images/icons/github.svg" alt="" width="20" height="20" align="absmiddle"></picture> **GitHub:** the agent can wait for the checks of a pull request and carry on when they finish.

<picture><img src="docs/images/icons/helpers.svg" alt="" width="20" height="20" align="absmiddle"></picture> **Helpers:** see which agents your agent started, and read what each of them did.

<picture><img src="docs/images/icons/connections.svg" alt="" width="20" height="20" align="absmiddle"></picture> **Skills, MCP servers and plugins** from Claude Code marketplaces extend what the agent can do.

## How it fits together

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/parts-dark.svg">
    <img src="docs/images/parts-light.svg" alt="A browser, a phone and the desktop app connect to the mica server. The server runs the Pi agents and holds the repositories. A Windows PC with the desktop app and a Windows VM with mica-runner connect to the same server." width="640">
  </picture>
</p>

Pi has no server of its own. mica adds one, and the agents keep working when you close the
browser. PCs connect to the server too, and run only the commands and file operations of the
sessions and projects you allowed there. [More on the design](docs/architecture.md).

## Quick start

You work with mica in a browser, on any system, and on a phone or tablet too. The Windows app is an
extra.

The agents run on the server. Choose where to put it:

| The server runs on | How | You can reach it from |
| --- | --- | --- |
| Ubuntu 24.04 or 26.04, or Debian 13 (amd64) | [One file to install](#ubuntu-and-debian) | That machine, and other devices over HTTPS |
| Linux, also a home server or NAS (amd64 or arm64) | [In Docker](#linux-in-docker) | The same |
| Linux | [From source](#linux-from-source) | The same |
| A Windows 11 PC | [The Windows app](#the-windows-app) sets it up | That PC only |

**To use mica from your phone or another computer, the server needs an HTTPS address.** That takes a
[reverse proxy](docs/docker.md#reverse-proxy) in front of it. A server that the Windows app sets up
can only be reached from that PC.

The server is developed and used on Linux. macOS is untested. You also need an account or API key for
a model provider. You pay the provider for what the agents use.

### Ubuntu and Debian

[Download mica for Ubuntu and Debian](https://github.com/bertPB/mica/releases/latest/download/mica-amd64.deb)
(159 MB, amd64), and install it in the folder where it is:

```bash
sudo apt install ./mica-amd64.deb
```

Then click mica in the menu. It starts, and your browser opens it. On a server without a screen, run
`mica` instead: it keeps running after you sign out, and prints a pairing code and how to open it from
another computer.

In **Settings > Models & providers**, add a provider and sign in. Then choose a folder and a model, and
describe the work.

The agents work as your account, with all its files, its git and its SSH keys. Use
[Docker](#linux-in-docker) if you want them apart from your files.
[More about the package](docs/linux-package.md): the commands, updates, and how to remove it.

### Linux, in Docker

You need git, and Docker with the Compose plugin. If `id -u` shows another number than 1000, put your
account's ids as `PUID=` and `PGID=` in a file called `.env` in the `mica` folder, before the first
`docker compose`.

```bash
git clone https://github.com/bertPB/mica.git
cd mica
mkdir -p workspace
docker compose up -d --build --wait
docker compose exec mica /usr/local/bin/docker-entrypoint.sh pair
```

The first build takes several minutes and about 12 GB of disk space. The last command prints a
pairing code that works once, for five minutes. Open `http://127.0.0.1:30141` on that machine and
enter it. If the machine has no screen, run
`ssh -L 30141:127.0.0.1:30141 you@your-server` on another computer and open the same address there.

In **Settings > Models & providers**, add a provider and sign in. Then choose a model and describe
the work. mica starts in `/workspace`, which is the `workspace` folder you just made. Work in other
folders of the container is lost when you update. [Docker](docs/docker.md) explains how to use a
folder you already have, and covers HTTPS, GitHub, backups and updates.

### Linux, from source

You need git and [Bun](https://bun.sh) 1.3.14 or newer. Pi itself is installed along with the other
dependencies.

```bash
git clone https://github.com/bertPB/mica.git
cd mica
bun install
bun run build
bun run start --open
```

This opens mica at `http://127.0.0.1:30141` and pairs your browser with it. In
**Settings > Models & providers**, add a provider and sign in. Then choose a folder and a model, and
describe the work. [Running mica](docs/running.md) covers the commands and pairing another device.

### The Windows app

**[Download mica-setup.exe](https://github.com/bertPB/mica/releases/latest/download/mica-setup.exe)**
for Windows 11 on an Intel or AMD processor.

1. Open the file. Windows [warns about it](#the-warning-from-windows): click **More info**, then
   **Run anyway**, and go through the installer.
2. mica asks where your agents should run:
   - **Set up a server on this PC.** The agents work here while this PC is on. mica downloads the server
     (240 MB) and sets it up in the Windows Subsystem for Linux (WSL). If this PC has no WSL yet, that is
     another 370 MB, Windows asks for permission once, and the PC usually has to restart.
   - **Connect to a server you already have**, for example one in Docker. Enter its address and
     a [pairing code](docs/docker.md#pair-a-browser), which you make on that server.
3. In **Settings > Models & providers**, add a provider and sign in. Then choose a folder and a model, and
   describe the work.

mica looks for a new version when it starts and once a day, downloads it and offers it at the top of the
window. One click then updates the app and the server on this PC. A server elsewhere is
[updated there](docs/docker.md#updating).

#### The warning from Windows

Windows says "Windows protected your PC" and names an unknown publisher. It does that because mica is
not signed with a certificate, which costs money every year, and because few people have downloaded it
so far. It does not mean that something was found. Your browser can ask about the download as well, and
then you have to choose to keep it.

**With Smart App Control turned on, Windows blocks mica**, and there is no exception for a single app.
It is on mostly on newer installations of Windows 11. You find it in Windows Security, under **App &
browser control > Smart App Control settings**. Turning it off ends that protection for every app, so
read
[what Microsoft says about it](https://support.microsoft.com/en-us/windows/security/threat-malware-protection/smart-app-control-frequently-asked-questions)
first. The alternative is a server on another machine, with mica in your browser.

### Next

Signing in with a Claude account uses Pi's own login, and what you use through it is charged as extra
usage, not to your Claude plan. What Anthropic
[supports in other applications](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)
is an API key: set `ANTHROPIC_API_KEY` when you start the server from source,
[in a `.env` file](docs/docker.md#credentials-and-state) for Docker, or in `~/.config/mica/service.env` for the
package for Ubuntu and Debian.

From here you can:

- [put mica on your phone's home screen](docs/docker.md#on-a-phone);
- [build the desktop app](docs/desktop.md) for macOS, Linux or Windows;
- [install `mica-runner`](docs/desktop.md#mica-runner-a-pc-without-the-app) on a Windows PC without
  the app;
- [set up a Windows VM](packages/desktop/vm/README.md) for agents.

> [!IMPORTANT]
> A paired device has full access: it can run commands on the server and read the credentials
> there. Agents do not ask before they act unless you turn approvals on. Read
> [Before you expose this](docs/docker.md#before-you-expose-this) before you make the server
> reachable from outside.

mica is early, but usable. It is made for one person's daily work, and has no user accounts or
roles.

## Documentation

- [Using mica](docs/using-mica.md): sessions, worktrees, plan mode, artifacts, memory and the panes
- [Projects](docs/projects.md): threads, PCs and project files, in Code and in Chat
- [Settings](docs/settings.md): skills, marketplaces, MCP servers and request limits
- [Running mica](docs/running.md): commands, pairing, and a separate server and UI
- [Ubuntu and Debian](docs/linux-package.md): the package, its commands, updates and removing it
- [Docker](docs/docker.md): installing, reverse proxy, credentials, backups and troubleshooting
- [Desktop app and mica-runner](docs/desktop.md): building, pairing and working on a PC
- [The server on a Windows PC](docs/local-server.md): what the app sets up, where it is and what agents can reach
- [Architecture](docs/architecture.md): processes, authentication, storage and packages
- [Development](docs/development.md): development servers and tests
- [Security](SECURITY.md): how to report a problem

## License and credits

[MIT](LICENSE). Portions of `packages/ui` derive from
[OpenChamber](https://github.com/openchamber/openchamber), and the session-title worker is adapted
from [oh-my-pi](https://github.com/can1357/oh-my-pi). Both are MIT licensed; see [NOTICE](NOTICE),
[LICENSE-OpenChamber](LICENSE-OpenChamber) and [LICENSE-OhMyPi-Tiny](LICENSE-OhMyPi-Tiny). mica is
a separate project, not affiliated with or endorsed by either.

The icons are from [Phosphor](https://phosphoricons.com) (MIT), and the typeface is
[Geologica](https://github.com/googlefonts/geologica) (SIL Open Font License).
