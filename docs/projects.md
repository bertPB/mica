# Projects

A project groups conversations that share instructions, files, memory and artifacts. There are two
kinds. In **Code**, a project hands work to parallel threads. In **Chat**, it is a shared space for
chats you start yourself.

## Projects in Code

A project is one long-running conversation that hands work to parallel threads. Create one
with **+** next to **Projects** in the sidebar: a name, instructions for every thread, one or
more folders, on the server or on a paired PC, and files the threads should be able to read.

- **The project conversation** takes your requests, starts a thread for each piece of work
  without asking first, passes follow-ups to the thread they belong to, and tells you the
  outcome. It does not edit files itself.
- **A thread** is an ordinary Code session with its own worktree and branch in one of the
  project's folders. Open it to read along, answer a question or write to it. When it
  comes to rest it reports to the project conversation, which starts a turn there. A thread
  with a pending GitHub or job watch reports after the watch.
- At most three threads work at once across all projects. The rest wait in a queue that
  survives a restart. A message you send in a thread yourself starts at once.
- **A session you already have** joins a project from its row menu or by dragging it, once it is
  at rest. It keeps its history, model and checkout, gets the project's instructions, files and
  memory from its next message on, and the artifacts it made move with it. The project
  conversation can read it and send it work, and hears back about that work only, not about what
  you do there yourself. It stays listed under the project until you archive it, and you can take
  it out again.
- **Artifacts** belong to the project. Every conversation in it can list, read and update them,
  whichever thread made them.
- **The Project pane** lists the threads by what they need from you, the project's files and
  results, its artifacts, its memory, and its settings, including a separate model for new
  threads.

`commit_memory` in a project saves to that project's memory, which every new thread starts
with. `search_memory` there also covers the global memory. Helpers of a thread see only the
global memory.

Archiving a thread takes it out of the project. Its artifacts stay, also when you delete its
conversation. Deleting a project deletes its files, artifacts and memory and leaves its
conversations behind as ordinary sessions. A session you added keeps the artifacts it made, and
the project cannot be deleted while it is working. Projects live in
`<server-state-dir>/mica/projects/<id>/`.

### Folders on a PC

A folder on a PC needs a Windows PC where the desktop app
[allows agents](desktop.md#let-agents-work-on-this-pc), or one with
[`mica-runner`](desktop.md#mica-runner-a-pc-without-the-app) alone. You approve access there once for
the whole project, and again after that PC or `mica-runner` was restarted, unless it was set to always
allow. The project's settings show the access and can revoke it.

The project conversation itself stays on the server and looks into those folders without changing
them. A thread works on the PC in its own worktree, which archiving removes when nothing in it would
be lost. A folder without git takes one thread at a time, in the folder itself. While the PC is
away, its threads wait.

### Threads that use several machines

A thread edits in one place. It can also run commands and jobs on every other PC the project has a
folder on, and copy files between the machines and the server. So it can build on one PC and test
the result on another. The approval of the project on that PC covers this. A thread on a PC runs no
commands on the server.

Each thread gets a work folder of its own on those PCs, in `.mica-threads` in or next to the
project's folder. It goes when the thread is archived. When the PC is away then, it goes once the
project uses that PC again. Deleting the project removes the work folders too, but leaves those on a
PC that is away.

Copying needs a [current desktop app or `mica-runner`](desktop.md#copying-files) on that PC. Commands
work with older ones.

## Projects in Chat

A project in Chat is a shared space for chats you start yourself. Create one with **+** next to
**Projects** in the sidebar: a name, instructions for every chat, and files the chats should be
able to read. Clicking the project opens its page, where a message starts a new chat in it.

- Every chat gets the project's instructions, files and memory, and can list, read and update
  the artifacts of the others. Chats do not write files into the project.
- New facts are saved to the project's memory. Your personal memory stays readable.
- An existing chat moves in or out from its row menu or by dragging it, once it is at rest. It
  follows its new place from its next message on, and the artifacts it made move with it. A chat
  is in one folder or one project, not both.

Deleting a project deletes its instructions, files and memory. Its chats stay as ordinary chats,
with the artifacts they made. A project cannot be deleted while one of its chats is working.
