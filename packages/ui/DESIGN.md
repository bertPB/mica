---
name: mica UI
description: A calm, roomy UI for driving Pi coding-agent sessions from a browser, built as pale cream sheets raised off a slightly darker cream ground.
colors:
  ground: "#efe7db"
  ground-2: "#f6efe6"
  ground-3: "#dfd4c5"
  panel: "#f8f3eb"
  surface-low: "#fbf7f1"
  surface: "#fffdfa"
  raised: "#fffefc"
  raised-hover: "#f6f0e7"
  surface-2: "#ede4d8"
  well: "#fffefb"
  well-card: "#f6f0e8"
  rule-region: "#e1d6c7"
  rule-subtle: "#eee6db"
  rule-input: "#cbbeac"
  ink: "#2a2421"
  text-secondary: "#4b423c"
  text-muted: "#5d5147"
  text-quiet: "#665a50"
  non-text: "#94877a"
  text-ghost: "#b3a696"
  live: "#8c4e27"
  live-ink: "#fffefb"
  accent-lilac: "#664d9e"
  accent-green: "#4c6036"
  accent-silver: "#38332f"
  facet-straw: "#ecdba6"
  facet-copper: "#d99a63"
  facet-rose: "#c65f78"
  facet-indigo: "#6b6fc6"
  facet-teal: "#4ea79d"
  rust: "#a3740f"
  rust-readable: "#745309"
  straw: "#e8cb7d"
  straw-ink: "#2a2210"
  success: "#5d8230"
  success-readable: "#456420"
  failure: "#c0472f"
  failure-readable: "#a5341f"
  github-open: "#1a6a35"
  github-done: "#6f3dbb"
  github-closed: "#b0272c"
  github-draft: "#545c65"
typography:
  mark:
    fontFamily: "Geologica Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 500
  machine:
    fontFamily: "JetBrains Mono, SF Mono, ui-monospace, Menlo, monospace"
    fontSize: "11.5px"
    fontWeight: 400
  meta:
    fontFamily: "Geologica Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 400
  code:
    fontFamily: "JetBrains Mono, SF Mono, ui-monospace, Menlo, monospace"
    fontSize: "12.5px"
    fontWeight: 400
  small:
    fontFamily: "Geologica Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
  body:
    fontFamily: "Geologica Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "13.5px"
    fontWeight: 400
  reading:
    fontFamily: "Geologica Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "14.5px"
    fontWeight: 400
  title:
    fontFamily: "Geologica Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 600
  head:
    fontFamily: "Geologica Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 600
  section:
    fontFamily: "Geologica Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "17px"
    fontWeight: 600
  page:
    fontFamily: "Geologica Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "20px"
    fontWeight: 600
rounded:
  mark: "3px"
  xs: "5px"
  sm: "7px"
  default: "10px"
  float: "14px"
  card: "16px"
  panel: "18px"
  sheet: "24px"
  capsule: "999px"
  round: "50%"
spacing:
  ground-gap: "8px"
  reading-gutter: "24px"
  reading-width: "clamp(800px, 46vw, 880px)"
  pane-width: "700px"
components:
  button-commit:
    backgroundColor: "{colors.live}"
    textColor: "{colors.live-ink}"
    typography: "{typography.small}"
    rounded: "{rounded.default}"
    padding: "0 12px"
    height: "32px"
  button-outline:
    backgroundColor: "#5a432e14"
    textColor: "{colors.ink}"
    typography: "{typography.small}"
    rounded: "{rounded.default}"
    padding: "0 12px"
    height: "32px"
  button-dismiss:
    textColor: "{colors.text-secondary}"
    typography: "{typography.small}"
    rounded: "{rounded.default}"
    padding: "0 12px"
    height: "32px"
  button-destroy:
    textColor: "{colors.failure-readable}"
    typography: "{typography.small}"
    rounded: "{rounded.default}"
    padding: "0 12px"
    height: "32px"
  field:
    backgroundColor: "{colors.well}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.default}"
    padding: "0 12px"
    height: "36px"
  selected-chip:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.default}"
    height: "34px"
  pane-row:
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.default}"
    padding: "0 12px"
    height: "34px"
---

# Design system: mica UI

This records the design language as it ships. Where this file and the code disagree, the
code is the truth and this file is the bug.

## Overview

**Creative North Star: "Sheets of Mica"**

A calm, roomy UI built as two layers. A light cream ground holds the sidebar; the chat
and the side pane are paler sheets raised off it, close to white but still warm. Dark mode is the same stack in
warm near-black. Colour is warm neutral almost everywhere, with one accent, functional
status, and the mineral facets on work that is running.

The interface speaks in sentence case, says as little as it can, and lets a glyph carry
an action when the glyph alone is unambiguous. A control should look like a control.
Refinement comes from spacing and hierarchy, not a decorative face or effects.

**Key Characteristics:**
- Two layers: the ground and the sheets raised off it.
- One accent, for the one commit in a view and the tint of the user's own messages. Status
  colours mean only their status.
- Facets, five hues with hard edges, mean something is running.
- One bundled sans for language, one mono for machine text.
- A light shadow for an edge, not a line. Space separates before a border does.
- What moves is one spring that never overshoots, and nothing waits for it.

## Colors

The palette is hex in [`src/styles/tokens.css`](src/styles/tokens.css), and a tint is a
`color-mix` of tokens. Never write a colour in a component. There is one theme, in light
and dark. The front matter above holds the light values.

### Primary

- **The accent** (`--live`, `--live-hover` under a pointer) is copper by default; Settings
  can swap in lilac, green or silver. It carries the one primary action per view, send, the
  focus ring, text selection, and a switch or checkbox that is on. Text on it is
  `--live-ink`, which is dark in dark mode, where the accents are bright. `--live-readable`
  is the accent as type: a search match, a link, a control that is on.
- **The slip** (`--slip`, 17% of the accent in the panel colour) is what the user's own
  messages are written on, with plain ink on it.

A selected row, tab or nav item is not accent; it is the selected chip (see Controls).
The brand mark is not accent either: it keeps its own colours
([`public/favicon.svg`](public/favicon.svg)).

### Facets

Five mineral hues (`--facet-straw`, `-copper`, `-rose`, `-indigo`, `-teal`). Together, in
`--facet`, they meet at hard edges and mark work that is running: a session, a tool call, a
helper, a job, a service, a watch. One at a time they are the first chart series
([`src/lib/chart-colours.ts`](src/lib/chart-colours.ts)) and the place marks. A chart with
more series than that continues with flux, green and secondary ink, the only place those
carry no status.

### Status

- **Flux** (`--rust`, straw) marks anything waiting on a person (a gate countdown, a
  blocked or asking agent, a lost connection, a warning) and a dirty worktree. As type it
  is always `--rust-readable`. As a fill it is `--straw` with `--straw-ink` on it: the tag of a
  session that asks, a rail count that waits. Flux is never the accent.
- **Green** (`--success`) marks a settled result. **Red** (`--failure`) marks a failure
  and a removed diff line.

`--success-readable` and `--failure-readable` are the diff colours.

GitHub's state colours (`--github-open`, `--github-done`, `--github-closed`,
`--github-draft`) appear on GitHub chips, rows and badges only. A pending CI watch shows
the running chip; a pending check in the checks bar is flux.

### Neutral

| Token | Role |
|---|---|
| `--ground` | the layer the sidebar sits on |
| `--ground-2` | a hovered row on the ground, a step towards the sheet |
| `--ground-3` | the track of a segmented control on the ground, a rail count |
| `--panel` | a sheet: the chat, the side pane |
| `--surface-low` | between a sheet and a card: a folded turn, the tray, the Active work strip |
| `--surface` | a card on a sheet, and the selected chip |
| `--raised` | what the user writes in and whatever leaves the flow: a menu, a dialog, a toast (`--raised-hover` under a pointer) |
| `--surface-2` | recessed: a segmented track, a thumbnail |
| `--select-ground` | a tint of ink over whatever is under it: a hovered or selected row, an outline button |
| `--layer` | the same tint, a step stronger: a pressed row, a hover on something already tinted |
| `--well` | what code, output, diffs, fields and the terminal lie in |

Both modes stack upward: the ground is the darkest level, then the sheet, then the card,
then what is raised. A well is cut into what it lies on. It is paler than a sheet and deeper
than a card, so a card, a dialog and a popover set `--well: var(--well-card)` and everything
inside them follows.

Text steps from `--ink` through `--text-secondary`, `--text-muted`, `--text-quiet`,
`--non-text` (glyphs and marks only) and `--text-ghost`. Nothing is pure black, dark mode
included. Hairlines are rare: `--rule-region` around a region, `--rule-subtle` between rows
of a settings card or above a pane's toolbar, `--rule-input` for the grip of a split.

**The One Accent Rule.** There is no second accent. Something that must stand out is the
accent or a status. Two accent fills in one view mean the hierarchy is wrong.

**The Status Means Rule.** Straw, green and red mean waiting, settled and failed, and
facets mean running, never decoration. Diff counts (`+N`, `−N`) are status.

## Typography

**Sans:** Geologica Variable (with Segoe UI, system-ui). **Mono:** JetBrains Mono (with SF
Mono, ui-monospace).

Geologica ships with the app (imported in `src/index.css`), because the system stack drew a
different UI on every OS. `--font-display`, `--font-chrome` and `--font-prose` resolve to
it. `--font-machine` is JetBrains Mono, the one external webfont, at 400, 500 and 600
([`index.html`](index.html)).

### Hierarchy

| Token | Size | Role |
|---|---:|---|
| `--type-mark` | 11px | a count on a glyph, a git status letter, a chart's axis |
| `--type-machine` | 11.5px mono | a path, a branch or an id beside a meta line |
| `--type-meta` | 12px | ages, counts, captions, group heads, a row's second line; diffs and output in mono |
| `--type-code` | 12.5px mono | a code block, the file viewer, a tool's name |
| `--type-small` | 13px | help, secondary lines, button labels, the sidebar's group names |
| `--type-body` | 13.5px | rows, fields, controls |
| `--type-reading` | 14.5px | prose in the transcript, what the user writes |
| `--type-title` | 15px 600 | the chat's title, a popover's title, a phone's rows |
| `--type-head` | 16px 600 | a pane's or a dialog's title; every text field on a phone |
| `--type-section` | 17px 600 | a settings section, a sheet's title, the new session box |
| `--type-page` | 20px 600 | a plan's title, the brand on its own |

There are two weights besides 400. 500 is for a selected row, a button, a label that heads
a value and the title of a two-line row. 600 is for the titles above, for a name that leads
its line or card (a tool, a verb, an option of a question), for bold in markdown, and for
what asks to be noticed (a straw tag, a usage figure past its limit).

A size outside this list needs a reason. Two have one, at 26px: a first-level heading in
markdown, and the pairing code that is read off one screen and typed into another. A number
that changes or lines up sets tabular figures.

**The Machine Text Rule.** Mono is for machine text only: a path, a branch, an id, a PR
number, a model id, a command, a key, a port, a log or output line. Timestamps, ages,
durations, counts and versions are sans with tabular figures. A label is never mono. The
terminal sets 13px through xterm.

**The Sentence Case Rule.** No forced uppercase or caps tracking; capitals stay only where
they are content (a status letter, a key, an acronym, a pairing code). A line of work in
the transcript names the tool it ran, so a tool with no words of its own keeps its own name
(`get_subagent_result`).

## Layout

The layering is the signature of the design.

- The **ground** is under everything. The sidebar sits on it with no fill, border or shadow.
- A **sheet** is raised off it: 18px corners, `--shadow-panel` for an edge and no border, an
  8px gap of ground outside. The chat is one sheet, the side pane another. Neither draws a
  rule under its head.
- The **rail** stands on the ground right of the last sheet, with no sheet of its own.
- The **desktop app** adds a 40px title strip on the ground above the sheets with the
  brand, the connection and PC work, because the window's own controls need the room. It may
  also hold an offered update. With no saved connection it shows none, not a broken one.
- A **card** sits inside a sheet on `--surface`.

The reading column is `--reading-width` with a 24px gutter; the transcript, composer,
Active work and helper record line up on it, and nothing widens it. The side pane opens at
`--pane-width` and keeps the width it is dragged to. Settings keeps the two layers.

### Touch

- **Hover needs a pointer that hovers.** `vite.config.ts` wraps every `:hover` in
  `(hover: hover)` and repeats it as `:active` under `(hover: none)`, so nothing stays
  tinted after a tap. Focus tints only for keyboard focus (`:has(:focus-visible)`).
- **Targets are 40px.** Under `(pointer: coarse)` one zero-specificity rule in
  `controls.css` gives every button, tab, option, menu item, summary and select a 40px
  minimum. The sidebar's rows, New session, search and Display are 44px. A glyph button in
  a dense row opts out and gets a 40px `::after` hit area instead.
- **Nothing waits on hover.** What hover reveals is shown on touch or opened by a tap, and
  a tap never opens a tooltip.
- **Back closes the newest layer**, through `useBackClose`
  ([`src/lib/back-close.ts`](src/lib/back-close.ts)).
- **Swipe.** On a phone the drawer and panes follow a horizontal swipe and settle from
  distance (40%) or speed ([`src/lib/swipe.ts`](src/lib/swipe.ts)).
- **A long press selects only text.** Under `(hover: none)`, chrome is not selectable;
  messages, code, files, memories and fields are.

### Phone

At 760px and below there is one surface at a time: the sheet drops its gutters, radius
and shadow, and the sidebar becomes a drawer over a scrim. Styles switch in
`@media (max-width: 760px)` and components ask `usePhone()`
([`src/lib/phone.ts`](src/lib/phone.ts)). Nothing here may change a desktop pixel.

- **Touch tokens.** `--field` is a filled well on a sheet, `--pressed` a pressed tile,
  `--sheet` and `--sheet-raised` a sheet and its selected segment.
- **Text fields are 16px**, because iOS zooms the page into a smaller one and the viewport
  sets no maximum scale. One unlayered rule in `controls.css` covers every input, textarea
  and select, so a surface sets no phone size of its own. Only the composer does, because it
  is 17px on the new session page.
- **The app bar.** Drawer, the place mark and title over the location, a GitHub button when
  an item is linked (state colour, a red dot when CI fails), a Project button in a project's
  conversations and on a Chat project's page (a flux dot when a thread waits), Tools and
  `⋮`, each a 44px target with 14px corners. In a thread, or a chat in a project, the drawer
  button is a back arrow to the project. The title and `⋮` open the session sheet.
- **Sheets.** Every menu, picker and popover is a bottom sheet
  ([`src/components/ui/Sheet.tsx`](src/components/ui/Sheet.tsx)): 24px top corners, a grab
  handle, 52px rows with a 22px glyph. It closes on the scrim, back, Escape or a drag
  down; a close must start on the scrim, so the long press that opened it does not close
  it on lift.
- **Tools.** The rail becomes a sheet of tiles ordered for the thumb, each saying what the
  pane holds now ("3 files", "1 shell"), with Memory as a row. A pane fills the window
  and leads with a back arrow.
- **The composer** docks to the bottom as one line: plus, the field and a 44px send, with
  24px corners that nest into the screen corner. The plus opens a sheet with Attach files,
  Plan mode, Checkout and Model. While a turn runs the send is Stop (see
  [Composer](#composer)), and typed text puts Queue and Interject over the box as worded
  buttons.
- **Messages.** A tap selects a message and labelled pills (Copy, Branch, Revert) open
  under it.
- **The drawer** is `--ground` at 88vw. The brand, the connection, search and Settings
  share its first row. Needs you and Working are raised cards; under them, after the
  projects, one flat list named Earlier runs across every repository and stops at 15. A row
  is two lines, the title over its repository or project. New session is an accent button over
  the bottom right corner. A long press opens the row's actions in a sheet. Light or dark is
  in Settings.
- **Settings** is a pane that fills the window: search, a chip per group that scrolls
  sideways, the Global/Repository switch, then the cards.

## Elevation & Depth

Depth is tonal: cream levels, each with its shadow for an edge. Shadows are small and
light, and each is a token cut from one warm brown on light and black on dark. On light the
levels lie close together, so `--shadow-panel` starts with `--shadow-edge`, a faint edge all
round. The frame of the folded turns draws the same edge around the card that goes on under
it.

- **Chip** (`--shadow-chip`): a selected chip, a switch knob, a thumbnail.
- **Panel** (`--shadow-panel`): a sheet off the ground, a card, the composer, a banner.
- **Card** (`--shadow-card`): the browser frame, the phone's New session button.
- **Float** (`--shadow-float`): a menu, a popover, a modal, a toast, the search bar, Jump to
  live, the mobile drawer.
- **Sheet** (`--shadow-sheet`): a phone's bottom sheet, cast upward.

The modal scrim is `--scrim`, a warm brown on light and a warm near-black on dark.

**The Flat Passive Rule.** A passive surface gets no soft gradient, glass, glow or broad shadow
field. A shadow means the surface stands off what is under it.

## Shapes

Nothing is square by default, and a corner is chosen by the size of the thing.

| Token | Corner | On |
|---|---:|---|
| `--radius-mark` | 3px | the running chip, a chart's swatch |
| `--radius-xs` | 5px | a tag or a box inside a line, a count, a checkbox |
| `--radius-sm` | 7px | a control inside a row or a track |
| `--radius` | 10px | a row, a button, a field, a well, a rail cell |
| `--radius-float` | 14px | a menu, a toast, a banner; a phone's 44px target |
| `--radius-card` | 16px | a card, the composer, a Tools tile |
| `--radius-panel` | 18px | a sheet, a modal |
| `--radius-sheet` | 24px | a phone's bottom sheet, drawer and composer |

A capsule is `999px`, a dot `50%`.

## Components

### Motion

Whatever moves or changes size is a spring that settles without going past its end. It has
one curve, `--ease-spring`, and its role says how far it goes and so how long it takes:

| Token | Time | What moves |
|---|---:|---|
| `--motion-pop` | 280ms | a mark, a caret, a switch, a menu, a chip |
| `--motion-slide` | 360ms | the plate under a choice, a dialog, a banner, a toast |
| `--motion-move` | 460ms | a row to another place, a fold, a session that starts, a phone's sheet and drawer |
| `--motion-pane` | 550ms | a side pane, Settings, the turns making room |
| `--motion-leave` | 120ms | the fade of what goes away |

A colour or an opacity that answers the pointer takes `--motion-fast` (120ms), and a press is
80ms because it answers a finger. `tokens.css` holds the times, and
[`src/lib/motion.ts`](src/lib/motion.ts) reads them for Motion for React and the Web
Animations API.

- **Nothing waits.** A change is made at once and the movement only shows where it came
  from. A click in the middle of one works, and a movement that is turned round goes back
  from where it is, so use a transition with `@starting-style` and not keyframes for
  anything a reader can call back.
- **What goes away leaves a copy.** A dialog, a sheet or a menu is gone the moment its owner
  drops it. [`src/lib/parting.ts`](src/lib/parting.ts) leaves a dead copy that plays the way
  out, drawn by the stylesheet under `data-ghost`.
- **A choice slides.** Where one out of several lies on a plate (a segmented control, the
  rail, the open session, the Settings nav, an effort stop) that plate slides to the next
  one. [`src/lib/plate.ts`](src/lib/plate.ts) and `plate.css` own it.
- **A row travels.** A list in
  [`src/components/ui/Reflow.tsx`](src/components/ui/Reflow.tsx) takes its rows to their new
  place: the ones that only make room slide, the one that changes place passes over them on
  a sheet of its own, and rows that come or go are uncovered by their neighbours.
- **What is dragged stays under the pointer.** [`src/lib/carry.ts`](src/lib/carry.ts) lifts a
  copy of the row that follows the pointer exactly while the list opens a gap where it would
  land. Let go, it flies into the gap; Escape sends it back. A finger holds a row to lift it.
  A phone's drawer, panes and sheets follow the finger in the same way.

The ambient motion is the running chip's drifting facets, the loading mark's breathing, and a
git verb's spinning glyph. The crystals of the new session page turn to other shades while
the first message is typed, each over `--motion-move`. Add no others.

**In the transcript** the group glides up as the content grows
([`src/lib/transcript-glide.ts`](src/lib/transcript-glide.ts)). A turn goes into the stack of
folded ones, and comes out of it, on `--motion-move`, while the page itself scrolls as fast as
it is told to. Another session's words fade in where they stand.

**Starting a session** ([`src/lib/start-handover.ts`](src/lib/start-handover.ts)) is one
travel. The new session screen is the empty conversation: on submit the prompt leaves the
composer and becomes the first message, the composer docks at the bottom, and the crystals,
the tray and the usage strip fade. A failed start runs it backwards and hands the text back.
The conversation that replaces it draws the same message, activity line and composer in the
same places, so nothing moves again.

### Controls

- **Buttons** are 32px (28px `sm`, 24px `xs`, 32px square `icon`), 10px corners, a
  `--type-small` 500 label, variant in `data-variant`. `commit` is the one primary action,
  `--live` with `--live-ink`. `outline` is the secondary one, filled with `--select-ground`
  and no line. `dismiss` (and no variant) is a word in `--text-secondary` that tints on
  hover. `destroy` is a `--failure-readable` word that tints red on hover, never a red fill.
  A press moves down a pixel. Disabled is `--text-quiet`, on `--select-ground` where the
  button had a fill.
- **Glyph buttons** carry a secondary action a glyph names unambiguously: a 30px square, no
  edge until hover; 22px in a row. A toggle that is on takes `--live-readable` or the
  selected chip. A decision keeps its word: Allow, Deny, Cancel, Delete, the primary action,
  a tab, Retry.
- **Tooltips** ([`src/components/ui/Tooltip.tsx`](src/components/ui/Tooltip.tsx)) name glyph
  buttons, in ink with the sheet's colour as type. Every glyph button a pointer can reach
  has one, with two exceptions: an × that removes the thing it sits on, and a caret that
  folds what it stands on. A tip says what a click does, never repeats a word that is on
  screen, closes when the control opens its menu, and never opens on touch. The native
  `title` is left for the full text of something cut short.
- **Word buttons** (`.text-btn`: Clear, Show all) are `--text-muted`, tinting on hover.
- **Fields** are 36px in the `--well` of what they lie on, with no line until focus, which
  draws a `--text-muted` edge and a 3px accent ring at 14%. On the ground, search is a row
  like the ones around it, and takes `--ground-2` while it is in use. A palette's filter has
  no well.
- **Switches** ([`src/components/ui/Switch.tsx`](src/components/ui/Switch.tsx)) are for on
  and off: a 38 by 22px capsule filling with `--live`.
- **Segmented controls** choose between named options: a `--surface-2` track (`--ground-3`
  on the ground), 28px cells as wide as their word, the selected one a `--surface` chip with
  `--shadow-chip` and 500.
- **The selected chip.** On the ground a row hovers to `--ground-2`; the selected one is a
  `--surface` chip with `--shadow-chip`, 10px corners and ink at 500: the selected session,
  the open pane on the rail, the open Settings group, the chosen accent. On a sheet both are
  `--select-ground`.
- **The place mark** ([`src/components/PlaceMark.tsx`](src/components/PlaceMark.tsx)) is a
  filled 16px glyph, 18px on a phone, that names what a session belongs to wherever sessions
  are listed, in the chat header and in the pickers. Its shape says the kind: a stack is a
  project, a folder a repository, a monitor one of the user's PCs. Its colour says which
  one: a facet hue, from the order the places were first used
  ([`src/lib/places.ts`](src/lib/places.ts)). A folder of sessions the user made is not a
  place, so it has bookmarks in outline and no colour.
- **Menus** are `Popover` ([`src/components/ui/Popover.tsx`](src/components/ui/Popover.tsx)),
  every one: `--raised` with `--shadow-float`, 14px corners around 34px items in sentence
  case, a 16px glyph in front of each or of none, `--raised-hover` under a pointer, and the
  reason in `--text-muted` at the end of an item that is disabled. What destroys comes last,
  under a divider. A menu shows no shortcuts.
- **One layer answers Escape**: the newest open modal, sheet or popover, found by
  [`src/lib/top-layer.ts`](src/lib/top-layer.ts). A pane, the drawer or Active work closes
  only when none is open.
- **The status dot** is a 6px diamond in its status colour. Two states are a 10px square
  chip with 3px corners instead: running, whose facets drift, and waiting on a person, which
  is a still straw chip.
- **Waiting for content** is the loading mark, the running chip at 26px and breathing, in
  the middle of what is loading ([`src/components/ui/LoadingLine.tsx`](src/components/ui/LoadingLine.tsx)).
  A button that is working says so in its own label.
- **Say it once.** A row does not repeat its group head or glyph. A head, a nav item or a
  page carries no count unless it changes what the person does next.

### Dialogs

A modal is `--raised` with 18px corners over the scrim, laid out by the `dialog__*` parts in
`modal.css`: a head with the title at 16px and an optional mono context line, a body, rows
that scroll, and a foot with the actions at the end, the commit last. A dialog with a Cancel
has no ×.

- **Asking first** is `ConfirmDialog`
  ([`src/components/ui/ConfirmDialog.tsx`](src/components/ui/ConfirmDialog.tsx)): the question
  as its title, a body only for what is lost or what stays, and the verb on the button. It
  gives focus back to what opened it. It is for work that cannot be got back: a session, a
  worktree, unsaved edits, a revert.
- **Delete worktree** names the branch and path, puts what would be lost in wells (changes
  on `--rust-ground`), and makes each loss a checkbox. A command git ran is output in a well.
- **Worktrees** is a table with a filter row, one selection and one Delete.

### Side panes and the rail

Every pane (Project, Plan, Files, Changes, GitHub, Terminal, Services, Browser, Artifacts,
Memory) opens under the same header; Chat offers only Project, Browser, Artifacts and
Memory. Shared parts live in `src/components/ui/` and `pane.css`.

- **`PaneHeader`.** A 54px strip, padded 0 12px 0 20px, with no rule under it: the title at
  16px 600, at most one context line in `--type-small` `--text-muted` (branch, repo, cwd, the
  plan's state, the artifact's type), glyph actions on the right plus at most one stateful
  control. No close on desktop: the lit rail cell closes the pane. Full-window panes lead
  with a 44px back arrow. No count.
- **`PaneToolbar`.** The one filter row: a field with a search glyph and one action.
- **`PaneEmpty`.** One line in the middle, with a second only when it says something to act
  on, and an optional action. No glyph.
- **Pane rows** (`.pane-row`) are 34px, or 52px with a second line, inset 8px with 10px
  corners. Hover and selection are both `--select-ground`. A two-line row is its title at 500
  over a `--type-meta` `--text-muted` line. No list rules its rows.
- **Group heads** (`.pane-group`) are `--type-meta` 500 in `--text-muted`, with no count.
  Changes is the exception, because how many files are staged is what a commit will hold.
- **Wells** (`.pane-well`) hold what a machine wrote (a diff, a file, a terminal, a log),
  inset 8px with 10px corners. **The split** between a list and the well under it has no line;
  a grip shows under a pointer, and always on touch.
- **Changes.** A row is the file's name in ink, its folder muted after it, a status letter
  only when it is not a plain edit, and `+N −N` in two mono columns. Its actions show on
  hover, and always on touch.
- **Memory** browses and searches; it never writes. A row opens to its whole text and its
  id, and the text can be selected.
- **Project** exists only in a project's conversations and on a Chat project's page, where it
  leads the rail, takes over Memory's cell and opens by itself until it is closed. It keeps
  its own width, 460px at first. A segmented control picks Threads (Chats in Chat), Files,
  Artifacts, Memory or Settings. A file opens in place of the Files list, with a back arrow
  beside its name; on a phone the pane's own back arrow returns to the list.
  A thread row is 52px: a mark, the title over one line, then one slot that swaps the age for
  the row's action on hover. The line is the open question in `--rust-readable`, or "Waiting
  for …" while a job or watch keeps it quiet, or why it is still queued ("studio-pc is not
  connected"), or its worktree in mono, led by a monitor when that is on a PC. Groups run Waiting on
  you, Ready for review, Working, Queued, Done; empty ones are left out. A chat's row is only
  the title and the age, in one list without groups. Settings save on blur.
  Folders are a list of rows with a folder or, on a PC, a monitor and the PC's name. Add folder
  opens a menu with a path field over a section for the server and each PC, where a typed path
  leads the list. PC access has a row per PC: its state with a dot, and Allow, Cancel or Revoke.
- **Services** lists the project's services and jobs, from every session, in Services,
  Jobs and Saved groups: live first, then the most recently finished. A row is the name over
  its mono ports, the owning session as a link when it is another one, and how long ago it
  ended; the trailing word is the state (`Ready`, `Running`, `Exit 1`, `Interrupted`,
  `Stopped`), `--failure-readable` for a failure. The mark is the running chip, green for a
  clean exit, red for a failure, `--non-text` for a stop. The selected row opens its log under
  the list: name and mono command, Open (desktop only), Restart (services), Stop (live), one
  search, then the log in a well with hits on `--hit-ground`. In a conversation on a PC the
  pane holds that conversation's own jobs, has the PC's name for its context line, and saves
  no commands, because those run on the server. A job on another machine than the conversation
  works on has a monitor and that machine's name in the line under its own.

**The rail** is an 80px column of cells, each an 18px glyph over its name, present whether a
pane is open or not. Hover is `--ground-2`; the lit cell is the selected chip. Code always
shows Project (in a project), Changes, Files and Terminal; Chat shows Artifacts and Memory.
The other panes join once they hold something, or while they are open. Until then they wait
under More, which also says why a pane cannot open ("Needs a session", "On studio-pc"). Chat
has no More. A count sits on the glyph: changed files, failing checks on `--failure`, waiting
threads on `--straw` while the pane is closed, all hidden at zero. The rail folds away while
Settings is open.

### Sidebar

On the ground with no fill, 280px wide until its edge is dragged.

- **Top.** The brand and the connection, whose name opens Switch connection and Devices, the
  Chat/Code control, New session (the selected chip while its page is open) with New project
  beside it, then search with Display beside it.
- **Every session is listed once**, in the first group that claims it: Needs you, Working,
  Pinned, your folders, projects, repositories. Needs you and Working take only sessions that
  belong to no project. Chat ends in Recent instead of repositories. A group with nothing in
  it is left out.
- **Working** in the sidebar means that a turn runs, or that a job or watch will start one
  with its result. Such a session keeps its running chip and its place until that is done. A
  service that only runs does not count, and a question still comes first.
- **Group heads** are 30px: a place mark, or the bookmarks of your folder, and the name at
  `--type-small` 500 in `--text-muted`. A pointer over one shows its menu and caret; the session count shows
  only while the group is folded, with one mark beside it for what is hidden: the question
  tag, else the running chip, else the worst unseen result. An open head sticks while its
  sessions scroll. A list stops at seven and ends in "N more".
- **Projects** are rows, not heads: 34px, the name at `--type-body` in `--text-secondary`,
  one right under the other, with the titles of their threads in line with the name. 22px
  separate the last one from the first repository. The name opens the coordinator's
  conversation or, in Chat, the project's page, which is the start page under its name.
  Its row shows the state of the coordinator, and while folded that of its threads too.
  Threads sit under it, the newest first, until they are done, and a session the user added
  until it is archived. One that works or asks stays there, also past "N more", unless pinned.
  Chat and Code each list their own. A chat or session moves between projects, folders and
  Recent or its repository by dragging or from its row menu, except the threads a project
  started. On a phone those are listed only while they work or ask, and otherwise left to the
  pane.
- **Dragging.** A dragged session stands in the group under the pointer before it is let go.
  A group with no place for it, because it is folded or lists the session further up, is
  outlined instead, and groups that do not take it are dimmed. Repositories change places by their
  heads when their order is Manual; every group folds to its head meanwhile.
- **Session rows** are 34px: the title in `--type-body` `--text-secondary` and one thing at
  the end: "1 question" on `--straw` while the agent asks, the running chip, a GitHub ref in
  GitHub's colour, or the age in `--type-meta`. A result nobody has seen adds a dot. A row in
  a group that mixes places leads with its place mark.
- **The row menu** takes its width from the title when the pointer arrives, so the readout
  never moves. P or U, R, A and D answer while it is open.
- **Footer.** Light or Dark, and Settings.

### Chat header

54px, with no rule under it: the place mark, the title at `--type-title` 600 and its location
in mono. A thread, or a chat in a project, leads its title with the project's name, which
opens the project's conversation or, in Chat, its page. The stats button adds a context
warning past 80% full, the one usage figure outside Session stats and Usage. The port mark
lists the project's live ports in mono and a crashed service by name in `--failure-readable`;
it opens the Services pane.

A condition that holds (retry, compacting, desync, missing reply, history error) is a banner
floating over the top of the reading area, so it never moves the transcript. The transcript's
search bar floats in the same place.

### Settings

A page inside the frame, not a modal, when the window is wider than 760px as it opens.

- **The nav** takes the sidebar's place in the sidebar's rows: Back, search, then the groups.
  The open group is the selected chip and lists its sections; the one in view is in ink at
  500.
- **The page** sits under `PaneHeader`, which holds the Global/Repository switch (only where
  the group shown can be set for either, and never in Chat) and the close.
- **One card per section**: `--surface`, 16px corners, `--shadow-panel`. Its head is the title
  at `--type-section` 600, a description only when it adds something, and at most one action.
  Rows are 52px with the label and its help left and the control right, and a `--rule-subtle`
  hairline between them. A number shows its unit beside the value.
- **An editor or an open row's details** is a well in the card, not a card of its own.
- **Providers.** Signed-in providers first; the rest behind Add provider.
- **Leaving asks first** (Back, close, Escape, another group or scope, a search) before an
  unsaved MCP or skill edit is lost.
- **The app behind is inert** but mounted, so the open pane returns as it was.

**Opening it** is one movement on `--motion-pane`. The sidebar slides 40px left as the nav
slides in 56px; the transcript drifts 20px as the page slides in 28px; the pane and the rail
go off the right edge so the card widens. What leaves fades on `--motion-leave`, so it is
gone before what comes stands there. Closing runs backwards; a quick reopen turns round
mid-flight.

### Composer

The highest sheet in the chat: `--raised`, 16px corners, `--shadow-panel`, no line. The
conversation goes on behind its corners, so under one it adds `--shadow-chip` for an edge, as
a question in its place does. It says nothing about a running turn, because the agent's card
does.

- **The foot** has two or three quiet glyphs (attach, plan, checkout), the model and its
  effort in words, and the 36px send. While a turn runs the send is Stop; typed text adds
  Queue and Interject after it, and Interject takes the accent. A long model name gives way
  before anything beside it.
- **Stop** ends what the agent is doing now, and it goes on with the queued messages. A second
  Stop ends everything, unless something was sent or queued in between: what still waits stays
  on screen as `Queued` and goes along with the next message sent.
- **Plan mode** tints the box with 7% of the accent. Files being dragged over it draw a 2px
  accent ring.
- **What goes along** (files, a skill) is a row of 32px chips above the text.
- **What it opens** ([`src/components/session-composer/Pickers.tsx`](src/components/session-composer/Pickers.tsx)):
  folders, checkouts and models are a menu on the control that opened them, or a phone's
  sheet. Each is a field over 34px rows on `--raised`, and the row Enter takes is
  `--raised-hover`. Names are sans, paths and branches mono. The model menu ends in the
  effort stops of the model in use. The files an `@` finds stand on the box, because the
  caret stays in the text.

### New session page

The box stands in the middle of the sheet at a larger size (17px text). The tray, and in
Code the usage strip, are sheets tucked under it, each a little narrower and darker than the
one above.

- **The tray** says where the session runs, as chips: run on, folder, checkout. In Chat it
  offers No project and the four projects used last (two on a phone), with the rest under
  More, and is left out when there are none.
- **The usage strip** shows each provider's fullest limit. From 80% its bar takes the accent
  and it says when it resets. It is optional (Appearance) and arrives after the page, so on
  a desktop it never moves the box.
- **The crystals** ([`src/components/CrystalField.tsx`](src/components/CrystalField.tsx))
  grow behind the box: strongest beside it, gone well before the edge of the sheet. They
  are the one decoration in the app. The chosen project's colour joins copper in them. Each
  page draws its own. They never grow anywhere else.

### Transcript

A conversation is a stack of turns. A turn is what the user asked and everything that came
of it, up to their next message; a message that steers the running turn stays inside it.
The transcript is virtualized, with disclosure and scroll state held outside the rows. In
Chat the agent's text lies on the sheet itself, and runs, reasoning, Active work and the
plan pane are not drawn.

**Where the turns stand**
([`src/lib/turn-layout.ts`](src/lib/turn-layout.ts),
[`src/lib/turn-stack.ts`](src/lib/turn-stack.ts)). A new conversation stands in the middle of
the sheet and grows from there. Once it fills the height, the oldest turns fold into a stack
at the top. As many turns stay open as fit.

- **A folded turn** is one strip: what was asked at 500, the first line of the answer, and
  how long the turn took. Strips lie 34px apart (42px on a phone), each set in a little
  further than the one below it. Four show, two on a phone, also over an answer longer than
  the page; with more, the top one says `N earlier turns` and opens the list of them.
- **Scrolling folds and opens.** The last bit of a turn that scrolls up to the stack becomes a
  strip of it, and scrolling back lets it out again. The scroll position alone says how many
  turns are in the stack, and it is drawn over turns that keep their height, so folding never
  moves the page. Older turns load as the reader comes near them.
- **Nothing is cut off.** The card that goes on under the stack is seen through a frame with a
  card's corners, and its text dissolves over the first 38px. In Chat the text dissolves over
  10px of the sheet. A strip has no shadow while it lies on the card it is made of.
- A strip goes to its turn. A caret beside a message folds that turn where it stands, and it
  stays a strip until it is opened. A search hit opens the turn it is in.

**The user's message** is a slip on the right, as wide as its text and at most three
quarters of the column (84% on a phone), with ink on `--slip` and no edge. It is the same in
Chat and Code and lies outside the agent's card. Its actions wait beside it for a pointer.
A skill in it is one line that opens.

**A queued message** is a paler slip marked `Queued`, below the running turn, in the order
the agent takes them and the same on every device. An interjected one is this slip too, until
the agent takes it. Beside the mark a cross (26px, 44px on a phone) takes the message back,
and puts it in the reply box when that is empty. One the agent has just taken shows up as
sent, without a word.

**The agent's card** holds everything between two of the user's messages: `--surface`,
16px corners, `--shadow-panel`. Prose sets `--type-reading` on a 1.65 line (`--type-title` on
a phone) and at most 70 characters; code, tables and diffs use the whole card. Code and diffs
lie in a well with no line around them.

**A line of work** ([`src/components/WorkRow.tsx`](src/components/WorkRow.tsx)) is the one
form for all machinery in the card: a glyph, what happened at 500, detail in
`--text-muted`, the time at the trailing edge. A run of tool calls, a helper that finished,
a check on a helper, a thread, a job and a restart are all this line, and one that leads
somewhere is a button as a whole.

**The turn fold.** A run of tool calls is one line of work
([`src/components/TurnFold.tsx`](src/components/TurnFold.tsx)), joining the calls under
the sentence that explains them. A message (sentence, reasoning, provider error) or a
change of model ends a run.

- **Working:** the line is raised off the card with the drifting facets in front, a present
  tense verb (`Reading`, `Running`, `Editing`, `Asking`, else the tool's name), the target
  and the clock. The same raised line says `Thinking` while no call runs.
- **Output while working:** a command that has run for 3 seconds shows the newest three lines it
  printed under the line, muted mono in a fixed height, each cut at the edge. They belong to the
  command the line names and fold away when it ends. Nothing is drawn before it prints, and an
  opened step shows them itself.
- **Settled:** a check and what the run did (`Edited 3 files +42 −7`, `Read 2 files`,
  `Asked you …`). A question or an edit names the run, else the most frequent kind. A run
  that ended on a failure has a red cross and names the step that failed.
- **Open:** the newest six calls, older ones behind one `N more`. A line shows the target,
  its intent only when there is no target. Nothing scrolls inside.
- **A command is named by what it is for,** in the agent's words and the chrome font:
  `Running  Waiting for the CI checks of #12`, and once settled those words alone. The code is
  in the opened step. Without such words the lines show the command: `Ran bun test`.

No progress bar in any state of a run: how many calls remain is unknowable. A path step names the
file, its mono diff count and its folder in `--text-ghost`. A failed step adds `failed`; an
unsettled or edit step opens by default. Output shows eight lines with `Show all N lines` (a
running command its newest eight). A `start_service` or `start_job` step that returned its
process never unfolds; clicking it opens the Services pane on it. A job on a PC has the
monitor and the PC's name after its own, here and in Active work.

**Another machine.** A project's thread can run a command on another machine than its home.
The line of such a call has the monitor and the machine's name before the time
([`src/components/MachinePlace.tsx`](src/components/MachinePlace.tsx)), folded, working and
opened, in at most half its width. A copy says `to BUILD-VM`, `from BUILD-VM`, or both ends when
neither is home, and shows how far it is where a command shows its output. A folded line that
runs at home has nothing extra.

**Reasoning** is a closed line that opens. A provider error is `--failure-readable` type on
a red tint. An interrupted answer says `Interrupted`.

**Threads.** A call that started or messaged a thread is drawn as that thread, not as a call:
the threads started in one run are live thread rows in a well, and a message, a report or a
start whose thread is archived is a line of work that opens the thread.

**Rules.** What applies to everything below it is centred type in a hairline across the
column, outside the card: `Older messages compacted`, `Switched to GPT 5.6`, `Effort set to
high`. A compaction with a summary opens on it. The scrollback above stays.

While a compaction runs, a banner with the running chip says why:

| Reason | Line |
|---|---|
| asked for | Compacting the conversation |
| context nearly full | The context is nearly full, so the older messages are being compacted |
| overflow | The context overflowed; compacting before trying that turn again |
| idle | Compacting the conversation while the session is idle |

A failure raises one error toast prefixed `Compaction failed:`; nothing to compact raises
one info toast; a cancellation says nothing. Compact now and Compact with instructions… are
disabled while a turn or compaction runs; the second opens a dialog with one textarea, which
closes on send.

**Jump to live** is a `--raised` pill with `--shadow-float` over the end of the reading
column, in the transcript and in the helper record. It is not the accent, because it
navigates.

### Approval card

A `--raised` card in the column, drawn last because the agent is blocked there, and the only
place Allow and Deny appear. Its head names the tool in mono and counts down (`Denies in
12s`), in `--failure-readable` for the last three seconds. What will run lies in a well. Allow
is the accent, `Allow, stop asking for this` outline, Deny in `--failure-readable` at the far
end. A submitted card dims.

### Trust card

The same card as an approval, above any, asking `Trust this repository?` once per repository. The
agent does not wait for it, so it has no countdown. It names the repository's path in mono, then
what would load as labelled values in a well that scrolls past 260px, with the command or address
of an MCP server in `--text-muted` behind its name. Trust repository is the accent, Don’t trust
outline.

### Ask card

The question the agent waits on takes the composer's place: the same sheet, with a straw
mark, the question at 16px 600, its options and a line to answer in your own words. It is
what the next message answers, so it cannot be dismissed.

- **Its head folds it** to a strip tucked behind the top of the composer, and it arrives
  folded while a message is being written. On a phone it is a sheet that pulls down. It
  also folds when another pane writes in the composer or sends the reader there.
- **A long question** scrolls under its own handle and foot, so the answer stays in reach.
- **Escape and Stop** end the turn as they do in the composer, and the agent goes on with what
  is queued.
- **An option** is a row with a radio or a checkbox; the chosen one is `--select-ground`. A
  preview shows under it only once it is chosen.
- **Several questions** come one at a time, counted `1 of 2`. An answered one becomes a row
  with its value, which opens it again. The accent button says Next, then Answer.

### Active work

What the session has running outside the turn: helpers, workflows, watches and whatever holds
a helper back ([`src/components/ActiveWork.tsx`](src/components/ActiveWork.tsx)).

- **The strip** is tucked behind the top of the composer like the tray under it: the running
  chip and what is running, by name when it is one thing and by count when it is several, with
  failures after it in `--failure-readable`. It is there only while something runs, and goes a
  moment after the last piece ends.
- **It opens upward** into a panel of the same width and colour, or a sheet on a phone. It
  never opens itself. A click outside or Escape closes it.
- **A row** is a line of work with one control at its end: stop while it runs, an × once it is
  over. A helper opens its record, a watched job its log.
- **What is running or failed** stands on top. What finished sits under Done, with Clear.
- **Workflows** list their workers under them. Stop asks first and names its scope; stopping a
  worker affects only that worker, and neither stops the conversation. After a host restart a
  workflow reads `Interrupted`, and nothing reruns until Continue or Discard is chosen.

### Helper record

One helper's run as a modal, built from the reading column's parts; on a phone it fills the
window. The head pairs the title with one state (`Completed in 42s`, `Failed after 3m`), with
the running chip while it runs. Under it the facts (Agent, Model, Effort, Tools) as labelled
values, then the brief as a slip on `--surface-low` that shows six lines and Show all, with
Show in chat to the call that started it. The run is drawn with the same rows and preferences
as the transcript, never folded by turn. A nested helper's record stacks on top.

### Plan pane

A draft beside ordinary chat, not a blocking approval
([`src/components/PlanView.tsx`](src/components/PlanView.tsx)). The context line is the
draft's state; an edit glyph swaps in the markdown. The title is `--type-page` with a
Phases/Steps control beside it, and sections are rows that open. Start implementation is a
split button using the current conversation and model; its caret opens Carry and Run with (the
model or a role), and the line under it says what is chosen. A disabled Start says why.
Discuss focuses the composer. Discard draft asks once, inline, and stops nothing else. The
first draft opens the pane once; later updates never reopen it or take focus. A dirty edit
survives a new revision and needs Reload draft. With no draft the pane says `No plan yet`.

### Artifacts

The header holds the title over the type, a 28px version select and the all-artifacts glyph.
Several variations get a segmented control and an outline Use this variation. The sandboxed
document fills the rest in its own visual language. Under it, one toolbar: Comment and Share
as words, each opening one drawer above it, then open in browser, copy, download and delete
glyphs. Copy and download turn into a check for two seconds. A notice that does not fit beside
the buttons takes a line above them. Comment and Use this variation add a reference to the
draft message; nothing is sent.

All artifacts is a grid of 16:10 thumbnails on `--surface-2`, newest first,
`minmax(190px, 1fr)` columns, 10px corners and `--shadow-chip`. A tag names the type when it
is not HTML. Under the thumbnail the title at 500 (the button), then the session and the age.
Hover tints the thumbnail; no lift. A delete glyph shows at the end of the title on hover, and
always on touch. Delete asks first and names public links only when there are any. A settled
reply ends with one thumbnail card per artifact it made, at 16rem. A card whose artifact is
gone keeps its title and reads `No longer available` in place of the thumbnail.

### Session stats and Usage

The only two places for tokens, cost and limits. Session stats is a 340px popover on its
header button: the context bar cut by what fills it, then labelled values. Usage is a modal
with Now, Trend and Spend. A figure from 80% takes `--live-readable`. A partial cost says
`At least $4.20`; an unknown one is left out.

### Connections and devices

- **The connection screen** is one 440px column in the middle of the ground: the brand, then a
  card with the saved connections as 52px rows, or the form to add one. A stopped server on
  this PC says `Stopped` in place of its address, and its button is Start.
- **The first start on Windows** is the same card with two choices as filled rows: a server on
  this PC, or one that exists. The setup stays in that card: the question with the option rows
  of the ask card, then the steps, each with a check, the running chip or a quiet dot, and a
  straw chip where it waits for the person. One action takes the accent, and the way back is a
  quiet word at the left. A problem is the same card: what is wrong, then what helps.
- **A meter filled with the facets** shows a download there, at 6px. Only where the total is
  known, and nowhere else.
- **An update** is offered in the title strip and in Settings > This app, in words and with one
  outline button, once it is downloaded. While it runs the whole window is the card with the
  steps, and a failure is that card with what helps.
- **A newer version for a server from the Linux package** is offered above the foot of the
  sidebar, because a browser has no title strip, and in Settings > This server with the command
  that installs it.
- **Devices** is a modal: the pairing code in mono in a well with the time it has left, then
  the paired devices as rows. Revoking another device does not ask; revoking this one does.
  A device that can only offer its machine to agents says "Own machine only" next to its name.

### Toasts

Extension notices, compaction outcomes and the session error are toasts
([`src/components/Toasts.tsx`](src/components/Toasts.tsx)); a state still true is a banner.

- **Place.** Over the foot of the sidebar, 340px at most, 8px apart, under modals; on a phone
  under the app bar. Four show; `N more` opens the rest.
- **Anatomy.** `--raised`, 14px corners, `--shadow-float`: a mark for its level (a quiet dot,
  a straw chip, a red cross), the message, `×N` for a repeat, a close. More lines wait behind
  `N more` in a well. No level word and no badge.
- **Lifetime.** Info 4s, warning 8s; hover pauses it. Errors and grouped lines stay. Lines
  within 250ms group into one toast. A toast for a session off screen waits, clock stopped. No
  history.
- **Motion.** It rises 8px on `--motion-slide` and falls 6px on `--motion-leave`.

## Do's and Don'ts

### Do:
- **Do** take every colour, shadow, corner and type size from a token; a tint is a `color-mix` of tokens.
- **Do** keep one accent fill per view, for the one commit.
- **Do** extend the shared parts: one pane header, one toolbar, one empty state, one menu, one confirm, one line of work, one selected chip.
- **Do** keep usage in Session stats and Usage: tokens, cost, context and handoff size stay out of rows, headers and records. The one exception is context past 80% in the app bar.
- **Do** treat open and closed defaults as design: reasoning closed, a settled failure folded, receipts folded, long file lists collapsed, a brief at six lines.
- **Do** put something behind every fold control, or say in quiet text that there is nothing.
- **Do** let a wide table, diff, command or path scroll in its own box.

### Don't:
- **Don't** turn this into a generic glossy AI chat UI.
- **Don't** add soft gradients, glass, glow or a broad shadow field to a passive surface.
- **Don't** nest a card inside a card inside a card.
- **Don't** use straw, green, red or facets as decoration.
- **Don't** force uppercase or caps tracking.
- **Don't** stitch data into a sentence or print unknown, zero or default values.
- **Don't** explain a control, narrate a state or show a shortcut beside an action.
- **Don't** add staged delays, staggers, bounce, shimmer, typewriter effects, hover lifts, new ambient motion, or reduced-motion branches, and don't make a click wait for a movement.
- **Don't** write a duration or a curve in a stylesheet or a component. Pick a role (see Motion).
- **Don't** bring back a utility framework.
- **Don't** change a product interaction while making a visual refinement.

## Where the CSS lives

There is no CSS framework. [`src/index.css`](src/index.css) declares the layer order,
imports every surface, and defines the shared primitives: the status dot, the loading mark
and `.mono`. Rules go in `@layer components`, named `block__element--modifier`. No
`!important`. Every file below is in `src/styles/`.

| File | Surface |
|---|---|
| `tokens.css` | palette, derived tokens, type, shape, motion, depth |
| `controls.css` | buttons, glyph and word buttons, field, meter, switch, touch targets |
| `segmented-control.css`, `checkbox.css`, `tooltip.css`, `popover.css` | the primitives they name |
| `plate.css` | the plate under one choice out of several |
| `modal.css` | the scrim, the modal frame and the parts of a dialog |
| `sheet.css`, `model-sheet.css` | the phone's bottom sheet and model sheet |
| `desktop-controls.css` | the desktop window's own buttons, unlayered because the plugin's are |
| `shell.css` | ground, title strip, sheets, chat header, PC chip and popover, stats button, pane geometry and header |
| `pane.css` | the parts of a side pane: toolbar, group head, row, well, split, empty state |
| `panel-rail.css` | the rail and the phone's Tools sheet |
| `sidebar.css` | the sidebar, Display popover, transcript search hits |
| `files.css`, `git.css`, `github.css`, `terminal.css`, `browser.css`, `memory.css`, `plan.css` | those panes; `github.css` also GitHub refs, the peek and the header trigger |
| `artifacts.css` | the Artifacts pane, catalog and transcript cards |
| `services.css` | the port mark, the Services pane's log and form, the transcript service row |
| `projects.css` | thread rows, the Project pane, the new-project page |
| `settings-page.css`, `settings.css` | the page, nav and phone pane of Settings; the cards, rows and editors in it |
| `connections.css` | the connection screen and Devices |
| `local-setup.css` | the first start and the setup of a server on this PC |
| `usage.css` | Session stats, Usage and its charts |
| `worktrees.css` | Delete worktree and Worktrees |
| `prose.css` | markdown, code, tables, diffs |
| `turns.css` | the stack of folded turns, slips, the agent's card, lines of work, run folds, rules |
| `transcript.css`, `tool-results.css` | the reading column and the output of a step |
| `notices.css` | banners, the search bar, Jump to live, toasts |
| `active-work.css` | the strip, its panel and its rows |
| `delegation.css` | the helper record, helper results in the transcript, the approval card |
| `ask.css` | the ask card |
| `composer.css`, `pickers.css`, `run-line.css` | the composer and its tray, what it opens, the effort confirmation |
| `start.css`, `crystals.css` | the new session page |
