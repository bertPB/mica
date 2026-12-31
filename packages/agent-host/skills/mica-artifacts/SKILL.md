---
name: mica-artifacts
description: Use the artifact tool for mockups, prototypes, UI variations, diagrams, visual explanations, and standalone reviewable documents.
---

# Artifacts

Deliver mockups, prototypes, UI variations, diagrams, visual explanations, and standalone reviewable documents with `artifact`. Do not write loose HTML handoffs, start dev servers to show mockups, or ask the user to open a file. The existing impeccable skill still governs actual mockup design; follow it before designing.

Put alternative designs in named variations of one artifact, not separate artifacts. Each variation is a single self-contained document. At most 8 variations are allowed, each up to 1 MiB. Names must be unique and 1 to 40 characters long.

## Exact API

- `create`: `{action:"create", title, type, variations:[{name,content}]}`.
- `update`: `{action:"update", id, edits:[{variation?,old,new}]}`. Use for small find/replace changes. Each `old` must match exactly once. Omit `variation` only when there is one variation.
- `rewrite`: `{action:"rewrite", id, variations:[{name,content}]}`. Use for large changes; replaces the complete variation set.
- `read`: `{action:"read", id, version?}`. Omit `version` for the latest source.
- `list`: `{action:"list"}`. The ID, title, type and latest version of each artifact in this conversation. In a project, the conversations share their artifacts, so this lists all of the project's.

Types are `html`, `react`, `markdown`, `svg`, and `mermaid`. Successful results carry details `{artifactId,title,type,version,variations,created}`. Keep the returned ID and version, never invent them. Writes create versions; errors save no version. Read returns variation sources for recovery and editing.

Prefer `react` for interactive UI, exporting a default React component. Imports use the pinned CDN runtime, never local imports or multi-file projects. Prefer `html` for static pages, `mermaid` for diagrams, `svg` for graphics, and `markdown` for reviewable documents.

The sandbox permits only these CDN hosts: esm.sh, cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com, cdn.tailwindcss.com, fonts.googleapis.com, fonts.gstatic.com. Do not fetch application origins or other hosts, rely on persistent storage, or submit forms.

For local images, including ones the user attached, write `file:///absolute/path.png` wherever the image URL goes (an `img` `src`, a markdown image, a string in React). Never base64-encode images yourself. The server embeds each referenced file when it builds the version, so the source stays small and shared links keep the pictures. Supported: png, jpg, jpeg, gif, webp, avif, svg; at most 24 MiB of images per version. A missing file fails the write and saves no version.

To check what you made, open it. Every artifact result ends with each variation's rendered page as a `file://` URL; pass it to `page.goto` in `browser_run` and use `look` or `browser_screenshot` with `show: true`. That is the same document the user sees, built from the same CDN runtime. Do not reason about whether a variation renders when you can look.

## Examples

Create an interactive variation:

```json
{"action":"create","title":"Counter","type":"react","variations":[{"name":"Simple","content":"import { useState } from 'react'; export default function Counter() { const [count, setCount] = useState(0); return <button onClick={() => setCount(count + 1)}>Count: {count}</button>; }"}]}
```

Given returned ID `counter-a1b2`, make a small edit:

```json
{"action":"update","id":"counter-a1b2","edits":[{"variation":"Simple","old":"Count:","new":"Clicks:"}]}
```

Replace all variations:

```json
{"action":"rewrite","id":"counter-a1b2","variations":[{"name":"Simple","content":"export default function Counter() { return <h1>Ready</h1>; }"}]}
```

## References and recovery

A user reference such as `artifact:counter-a1b2@v2#Simple` identifies an artifact, version, and named variation. Call `read` first:

```json
{"action":"read","id":"counter-a1b2","version":2}
```

Inspect the referenced source before responding or editing. After compaction, recover with `read` rather than guessing prior content. Hosted helpers use the same tool and store artifacts in the root session, including during planning. This permission covers bounded artifact state only, not repository writes.
