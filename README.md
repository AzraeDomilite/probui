# probui — UI probe for editing a UI with Claude Code

*Portable kit. Three files, Node ≥ 18 and React 18+. A React+Vite project can integrate it in 10 minutes and let its team request UI tweaks from Claude by clicking on elements, then see live what Claude edits.*

## 1. What it is

A **floating button in the SPA** + a **loopback HTTP bridge** that turns a click on a UI element into a prompt sent to **Claude Code**. The popup then stays open and shows live the status Claude pushes back (`in_progress`, `editing`, `done`, `error`) via Server-Sent Events.

Full flow:

```
┌────────────────────┐   ① Alt+U or click the floating button
│  Browser (dev)     │   ② targeting mode: each hovered element is outlined
│  UiProbe.tsx       │   ③ click an element → popup
│                    │   ↕  ↑/↓: DOM nav parent / child
│                    │   ☑ opt-in: attach a JPEG screenshot (html2canvas)
│                    │   ④ text + Cmd+Enter → POST /ui-prompt
│                    │   ← 201 {eventId}; history follows /ui-prompts/events (SSE)
└────────┬───────────┘
         │  HTTP loopback, 127.0.0.1:8766
         ▼
┌────────────────────┐   ⑤ bridge validates, stores, emits [ui-prompt] {...} on stdout
│  ui-bridge.mjs     │   ⑥ serves the image (data URL) via /screenshot on demand
│  (Node, ES modules)│
└────────┬───────────┘
         │  stdout (each [ui-prompt] = one NDJSON line)
         ▼
┌────────────────────┐   ⑦ Monitor catches, Claude reads, edits the source file
│  Claude Code       │   ⑧ along the way Claude POSTs /ui-prompt/<id>/status
│  Monitor({…}) +    │       {status: "editing", filePath: "src/X.tsx"}
│  return curl       │   ⑨ bridge pushes that status to SSE subscribers → the
└────────────────────┘       history panel updates live.
```

A developer clicks on *any piece of the UI*, ticks *attach screenshot* if they want one attached, types "increase the spacing and italicize the title", presses Cmd+Enter. The history panel shows *"editing src/components/Title.tsx"* then *"✓ done, 3 lines changed"*.

## 2. Requirements

- **Front**: React 18+, Vite (uses `import.meta.env.DEV` and dynamic imports). Written in TypeScript; if your project is plain JS, strip the annotations and rename to `.jsx`.
- **Back**: Node 18+ (ES modules + `node:http` + `node:crypto`). No npm dependencies.
- **Claude Code** in a terminal next to it, with access to the `Monitor` tool and `Bash` (to push status back).
- **(Optional)** screenshots: the kit loads nothing from outside. Install `html2canvas` in your project (`npm install --save-exact html2canvas@1.4.1`) and pass `loadCapture` (§7). Without that prop there is no screenshot option.

## 3. Install in a target project

### 3.1 Copy the three files

```
<your_project>/
├── frontend/src/dev/UiProbe.tsx      # (from ./UiProbe.tsx)
├── frontend/src/dev/uiProbe.css      # (from ./uiProbe.css, next to UiProbe.tsx)
└── scripts/ui-bridge.mjs             # (from ./ui-bridge.mjs)
```

The paths above are an example convention — adapt to your project layout. If you change the path of `UiProbe.tsx`, update the dynamic import in step 3.2. `UiProbe.tsx` and `ui-bridge.mjs` are meant to stay byte-identical to the kit in every project: what differs per host goes in `uiProbe.css` (look), in props (§7) and in env vars (§7).

### 3.2 Add the snippet to the front entry point

In your `main.tsx` / `main.ts` / `index.tsx`, after the main `createRoot(…).render(<App/>)`, paste:

```tsx
import { createRoot } from 'react-dom/client';

/* UiProbe: dev-only tool to select an element on the page and send a prompt
 * to Claude Code via the `scripts/ui-bridge.mjs` bridge. Mounted in dev only —
 * `vite build` strips this import entirely unless VITE_UI_PROBE=1 is set. */
if (import.meta.env.DEV || import.meta.env.VITE_UI_PROBE === '1') {
  import('@/dev/UiProbe').then(({ UiProbe }) => {
    const anchor = document.createElement('div');
    anchor.setAttribute('data-ui-probe-anchor', '');
    document.body.appendChild(anchor);
    createRoot(anchor).render(<UiProbe />);
  });
}
```

Two guarantees here: `vite build` in production without the flag loads nothing, and the UiProbe React instance mounts in a *separate* `<div>` from `<App/>` — zero interference with your providers (Router, QueryClient, …) or StrictMode.

### 3.3 Enable in dev

Three ways, depending on context:

```bash
# a. Local dev (DEV flag already set by vite dev)
npm run dev
```

```bash
# b. Dev outside Vite (Storybook, SSR, build preview): set the flag
echo 'VITE_UI_PROBE=1' >> .env.local
npm run dev
```

```dockerfile
# c. Docker preview / staging image: inject as a build arg
ARG VITE_UI_PROBE=
ENV VITE_UI_PROBE=$VITE_UI_PROBE
# then in docker-compose:
# build:
#   args:
#     VITE_UI_PROBE: "1"
```

### 3.4 Start the HTTP bridge

In a separate terminal:

```bash
node scripts/ui-bridge.mjs
# [ui-bridge] listening on 127.0.0.1:8766 (no auth (loopback))
```

Override the port:

```bash
UI_BRIDGE_PORT=9000 node scripts/ui-bridge.mjs
# on the front side, set VITE_UI_BRIDGE_URL=http://127.0.0.1:9000 in .env.local
```

### 3.5 Start Claude Code and set up the Monitor

In Claude Code:

```
Monitor({
  command: "node scripts/ui-bridge.mjs",
  description: "UI probe — prompts from the SPA",
  timeout_ms: 1800000
})
```

Each `[ui-prompt] {…}` line from the script becomes a notification in the chat. Claude reads the payload, finds the source file for the received selector, edits it, and **pushes the status back** (see §4).

## 4. What the listening Claude Code session reads and sends

This section is the contract for the session that holds the bridge's stdout. Everything below goes through plain HTTP on the bridge (add `-H "Authorization: Bearer $UI_BRIDGE_TOKEN"` when the bridge has a token).

### 4.1 Lines on stdout

| Line | When | Payload |
|---|---|---|
| `[ui-prompt] {…}` | 4 s after a prompt was sent, unless it was canceled meanwhile | `eventId, t, author, prompt, selector, url, excerpt, viewport, hasScreenshot` and, when present, `context`, `source`, `items` |
| `[ui-prompt-cancel] {"eventId","t"}` | the author canceled a prompt that had already been dispatched | stop working on it if nothing was changed yet |
| `[ui-prompt-reply] {"eventId","t","author","reply"}` | the author answered a question you asked (§4.4) | resume the work on `eventId` with that answer |

Optional fields of `[ui-prompt]`:

- `context`: `{theme, lang, viewport: {w, h}, title, path}` — how the author sees the page: `theme` is `data-theme` of `<html>` if set, else the system preference (`dark` / `light`); `lang` is `<html lang>`; `path` is the pathname with the query string.
- `source`: `{component, file, line}` — only when the page runs under the Vite dev server: the React component that rendered the element and the file and line where the element's JSX is written (`file` relative to the project root). Start there instead of searching for the selector. Absent in a production build.
- `items`: a to-do list sent as one block (§4.3).

### 4.2 Status updates

POST JSON to `/ui-prompt/<eventId>/status`. Fields: `status` (free text, 32 chars), `message?` (1000 chars), `filePath?` (500 chars), `commit?`.

```bash
# On reception:
curl -s -X POST http://127.0.0.1:8766/ui-prompt/<eventId>/status \
  -H 'content-type: application/json' \
  -d '{"status":"in_progress","message":"analyzing the selector"}'

# During edit:
curl -s -X POST http://127.0.0.1:8766/ui-prompt/<eventId>/status \
  -H 'content-type: application/json' \
  -d '{"status":"editing","filePath":"src/components/Title.tsx","message":"3-line patch"}'

# On completion, with the commit that holds the change:
curl -s -X POST http://127.0.0.1:8766/ui-prompt/<eventId>/status \
  -H 'content-type: application/json' \
  -d '{"status":"done","filePath":"src/components/Title.tsx","commit":"a1b2c3d","message":"heading enlarged"}'

# On error:
curl -s -X POST http://127.0.0.1:8766/ui-prompt/<eventId>/status \
  -H 'content-type: application/json' \
  -d '{"status":"error","message":"selector not found in sources"}'
```

Status values the overlay knows:

| `status` | Shown as | Meaning |
|---|---|---|
| `pending` | waiting | set by the bridge: inside the 4 s cancel window, not on stdout yet |
| `dispatched` | running | set by the bridge when `[ui-prompt]` is emitted |
| `running` | running | set by the bridge when the author answers a question |
| `question` | question + answer box | you ask the author something (§4.4) |
| `done`, `ok` | done | finished; with a valid `commit` the overlay offers *revert* (§4.5) |
| `error` | error | failed, `message` says why |
| `canceled` | canceled | set by the bridge on cancel |
| anything else (`in_progress`, `editing`, …) | the text itself, as running | free-form progress |

### 4.3 A to-do list sent as one block: `items`

When the author sends a list as one block, the event has `items: [{note, selector, url, excerpt, source, hasScreenshot}]` (50 items at most, in the author's order). Work from `items`: one entry per change, each with the element it applies to. `prompt` still holds the same list as text (`To-do list (N items). …`), for the history and for listeners that only read `prompt`; it is capped at 4000 characters and may be cut, `items` is not.

The capture of item `i` (0-based), when `hasScreenshot` is true:

```bash
curl -s "http://127.0.0.1:8766/ui-prompt/<eventId>/screenshot?item=<i>"
```

### 4.4 Asking the author a question

```bash
curl -s -X POST http://127.0.0.1:8766/ui-prompt/<eventId>/status \
  -H 'content-type: application/json' \
  -d '{"status":"question","message":"Larger on phones too, or desktop only?"}'
```

The history panel shows the question with an answer box. When the author answers, the bridge prints

```
[ui-prompt-reply] {"eventId":"a7b3…","t":"2026-11-24T15:43:02.511Z","author":"alice","reply":"desktop only"}
```

and puts the event back to `running`. Ask one question at a time: a reply is accepted only while the status is `question` (409 otherwise). The exchange stays on the event (`replies: [{t, question, reply}]` in `GET /ui-prompt/<id>`). The tab that sent the prompt keeps watching it until it ends, history panel open or closed, and shows a badge on its history button while a question waits. A tab that was reloaded or closed since no longer watches, so do not block on an answer forever.

### 4.5 `commit`, and what a revert looks like

Send `commit` (the full or abbreviated hash, 7 to 40 lowercase hexadecimal characters) with the `done` status once the change is committed. Anything else in `commit` is dropped by the bridge. For a done event with a commit, the overlay shows a *revert* button; clicking it sends a **new** prompt through the normal route, with the selector and URL of the original event:

```
Revert commit <sha> (probe event <original eventId>): undo that change and nothing else.
```

Handle it like any prompt (`git revert <sha>`, then `done` with the new commit).

### 4.6 Screenshots

```bash
curl -s http://127.0.0.1:8766/ui-prompt/<eventId>/screenshot > /tmp/probui.b64
# response is a `data:image/jpeg;base64,...` data URL, decode it.
```

## 5. Developer usage

1. The floating button `◉ probe UI` appears at the bottom right.
2. Click the button **or** press **Alt + U** → targeting mode.
3. Each hovered element is outlined in blue. On a touch screen there is no hover: tap the element.
4. Click (or tap) an element → popup with the CSS selector, the component and source file under the dev server, and a textarea.
5. **(Opt-in, when the host passes `loadCapture`)** check *Attach a screenshot*: on the next send, a compressed JPEG of the element is captured (via html2canvas, loaded on first use) and attached. Checkbox state is persisted in localStorage.
6. **(Nav)** arrows ↑/↓ at the top of the popup to go to the parent or first child before sending — the outline follows.
7. **(History)** *Recent prompts* dropdown with the last 10 sent prompts (localStorage), replay any with one click.
8. Type the prompt, press **Cmd/Ctrl + Enter** to send.
9. The popup shows `sending…` then `sent — cancel to undo` for 4 s (the prompt has not reached Claude yet: *cancel* takes it back), then closes.
10. **≡ history** lists the prompts and updates live on every status Claude pushes: `in_progress` / `editing` + file / `done` / `error`. A **question** from Claude shows there with an answer box, and while the panel is closed the history button carries a badge with the number of questions waiting (clicking it opens the history on the first one); a `done` entry with a commit has a **revert** button, which sends Claude a new prompt asking to undo that commit.
11. **Esc** at any time to leave the popup, or click *close*.

### Two modes: code and todo

The `◇ code` / `☑ todo · N` button opens the mode panel (the popup also has the switch).

- **code** (default): each prompt goes to Claude as soon as it is sent, as described above.
- **todo**: *add to list* (or Cmd/Ctrl + Enter) stores the element and the note in a to-do list, and the probe stays on for the next element. The list survives a reload (localStorage). *send list* sends one prompt per item, in order. With **Send the whole list as one block** checked, the items go out as a single event carrying structured `items` (§4.3), 50 per block; the rest stays in the list for the next send. Items already sent leave the list, so a retry after an error never sends one twice.
- **Screenshots in todo mode** (hosts that pass `loadCapture`): with *Attach a screenshot* ticked, the capture is taken when the item is added (the element may be gone later) and shown as a thumbnail in the list. Captures live in memory only: after a page reload the list is still there, without them. One request carries about 2 MB of captures; in a block, the items over that budget go without theirs and the panel names them.
- **Cancel a list send**: for 4 s after *send list*, a *cancel all* button cancels every prompt of that send. Only the items the bridge confirms it had not dispatched yet go back to the list; the panel says how many had already reached Claude.

## 6. Bridge HTTP API

| Verb | Path | Role |
|---|---|---|
| `POST` | `/ui-prompt` | Create an event. Returns `201 {eventId}`. Payload: `prompt` (required), `author, selector, url, excerpt, viewport, screenshot, context, source, items` (optional). Emitted on stdout 4 s later. |
| `POST` | `/ui-prompt/<id>/status` | Push `{status, message?, filePath?, commit?}`. Fanned out to SSE subscribers. `204`. |
| `POST` | `/ui-prompt/<id>/reply` | The author answers a question: `{reply}` (4000 chars). `200 {eventId, replies}`; `409` when the status is not `question`; `400` when empty. Emits `[ui-prompt-reply]`. |
| `POST` | `/ui-prompt/<id>/cancel` | Cancel. `200 {eventId, canceled: true, inGrace}`: `inGrace` true means the prompt never reached stdout; false means `[ui-prompt-cancel]` was emitted. (Before v2: `204`, no body.) |
| `GET` | `/ui-prompts` | All events in memory, most recent first, as summaries (below). |
| `GET` | `/ui-prompts/events` | SSE: one `data:` message per change of any event (create, dispatch, status, reply, cancel), carrying the event summary. Starts with a `: connected` comment; a `: ping` comment every 15 s. |
| `GET` | `/ui-prompt/<id>/events` | SSE: status stream for this event. First message = current state. |
| `GET` | `/ui-prompt/<id>` | The event summary (simple polling). |
| `GET` | `/ui-prompt/<id>/screenshot` | The attached image as a data URL in `text/plain`; `?item=<i>` for the capture of item `i` of a block. 404 if none. |

Event summary (lists, streams, single event) — no excerpt, no image:

```
{eventId, t, author, prompt, selector, url, status, message, filePath, commit,
 hasScreenshot, emitted, context, source,
 items: [{note, selector, url, source, hasScreenshot}] | null,
 replies: [{t, question, reply}]}
```

Limits enforced by the bridge (longer values are cut, invalid ones dropped):

| Field | Limit |
|---|---|
| `prompt`, item `note`, `reply` | 4000 chars |
| `selector`, `url`, `filePath`, `context.path` | 500 chars |
| `excerpt` | 2000 chars |
| `context.title` | 200 chars |
| `source.file` / `source.component` | 300 / 100 chars |
| `commit` | must match `^[0-9a-f]{7,40}$`, dropped otherwise |
| `items` | 50 per event |
| screenshots of one event (its own + its items') | 3 MiB of data URL in total; one that does not fit is dropped, the item stays |
| HTTP body total | 4 MiB |
| replies kept per event | 20 |
| Events kept in memory | 100 (FIFO) |

Format emitted on stdout (never an image: `hasScreenshot` instead; `context`, `source` and `items` only when the client sent them):

```
[ui-prompt] {"eventId":"a7b3…","t":"2026-11-24T15:42:10.123Z","author":"alice","prompt":"increase the spacing","selector":"main > section.card > h2:nth-of-type(1)","url":"http://localhost:5173/day/3","excerpt":"<h2 class=\"text-xl\">Today's mission</h2>","viewport":{"w":1440,"h":900},"hasScreenshot":true,"context":{"theme":"dark","lang":"en","viewport":{"w":1440,"h":900},"title":"Day 3","path":"/day/3"},"source":{"component":"MissionCard","file":"src/components/MissionCard.tsx","line":42}}
[ui-prompt] {"eventId":"c1d2…","t":"…","author":"alice","prompt":"To-do list (2 items). Handle every item; …","selector":"to-do list (2 items)","url":"…","excerpt":"","viewport":{"w":1440,"h":900},"hasScreenshot":false,"context":{…},"items":[{"note":"larger","selector":"#title","url":"…","excerpt":"<h1 id=\"title\">…</h1>","source":{…},"hasScreenshot":true},{"note":"less padding","selector":"main > section.card","url":"…","excerpt":"…","source":null,"hasScreenshot":false}]}
[ui-prompt-reply] {"eventId":"a7b3…","t":"…","author":"alice","reply":"desktop only"}
[ui-prompt-cancel] {"eventId":"a7b3…","t":"…"}
```

## 7. Configuration and customization

### Bridge URL on the front

Set `VITE_UI_BRIDGE_URL` in a `.env.local` (or as a Docker build arg), or pass `endpointBase` in loopback mode. Default: `http://127.0.0.1:8766`. The path is appended automatically; the final URL will be `<base>/ui-prompt`.

### Bridge environment variables

| Variable | Default | Role |
|---|---|---|
| `UI_BRIDGE_PORT` | `8766` | Listening port. |
| `UI_BRIDGE_HOST` | `127.0.0.1` | Listening address. Anything other than `127.0.0.1`, `::1` or `localhost` **refuses to start without `UI_BRIDGE_TOKEN`** (exit code 2). |
| `UI_BRIDGE_TOKEN` | empty | When set, every request must carry `Authorization: Bearer <token>` (401 otherwise; compared in constant time). |
| `UI_BRIDGE_ORIGINS` | unset | Unset: the CORS allowlist is the built-in dev list — Vite (5173/5174/5175), Vite preview (4173), CRA / Next (3000), VS Code Live Server (5500), generic container (8080), each as `localhost` and `127.0.0.1`. Set: replaces that list (comma-separated). **Set to empty: CORS closed**, no browser can call the bridge, only a same-host relay (which sends no `Origin`). |
| `UI_BRIDGE_EXTRA_ORIGINS` | empty | Comma-separated origins added to the list above, whichever it is. |

A relay-only deployment on a shared machine: `UI_BRIDGE_PORT=8767 UI_BRIDGE_ORIGINS= UI_BRIDGE_TOKEN=… node ui-bridge.mjs`.

### Props of `<UiProbe>`

| Prop | Default | Role |
|---|---|---|
| `mode` | `'loopback'` | `'oauth'`: talk to a same-origin backend relay instead of the bridge (§8.2). |
| `endpointBase` | — | oauth: path of the relay. loopback: bridge URL used when the user set none in ⚙ bridge. |
| `authorOverride` | — | Replaces the editable author field. |
| `csrfToken` | reads the `csrftoken` cookie | oauth only: `() => string \| null`, the token sent as `X-CSRFToken` on POST. Pass your own reader when the cookie has another name. |
| `loadCapture` | none: no screenshots | `() => Promise<capture>` where `capture(el, opts)` resolves to a canvas (the html2canvas signature), called on first use. Screenshots (the checkbox, the code-mode capture, the per-item capture) exist **only** when this prop is passed: `loadCapture={() => import('html2canvas').then((m) => m.default)}`. |

### Styles / colors

`UiProbe.tsx` holds no colour and no font: it names `probui-*` classes, styled by `uiProbe.css`, which it imports (`import './uiProbe.css';`). Every colour and font of that stylesheet is a custom property declared once, on `:where(.probui)` (zero specificity, so any host rule overrides it):

| Token | Role |
|---|---|
| `--probui-accent` / `--probui-on-accent` | borders, primary buttons, selection outline / text on the accent |
| `--probui-panel` / `--probui-field` / `--probui-chip` | background of panels / of inputs and history entries / of the floating buttons |
| `--probui-ink` / `--probui-muted` / `--probui-line` | text / secondary text and mono labels / thin borders |
| `--probui-success` / `--probui-danger` / `--probui-warning` | `done` / `error` and cancel / `question` |
| `--probui-shadow` | drop shadows |
| `--probui-font-sans` / `--probui-font-mono` | text / labels, selectors, pills |

Two ways to re-theme:

1. Keep the kit's `uiProbe.css` and override tokens from your own stylesheet: `.probui { --probui-accent: rgb(var(--brand)); --probui-font-mono: var(--font-mono); }`.
2. Ship your own `uiProbe.css` next to `UiProbe.tsx` (same class names, your token values). The kit's tints are derived with `color-mix()` from the tokens, so replacing the token block is enough.

The default values are a dark blue look with the **Lato** and **Kode Mono** fonts; if you don't load them, `font-family` falls back to the system fonts.

### Built CSS selector

`buildSelector()` constructs a path "id if present, otherwise tag + nth-of-type + semantic class". The rule `/^[a-z-]+-/` skips utility classes (Tailwind, Bootstrap, …). The popup's ↑/↓ arrows let you correct if the first click landed too deep or too shallow.

### localStorage keys

- `probui.recent_prompts.v1`: list of the last 10 prompts.
- `probui.capture_enabled.v1`: state of the *Attach a screenshot* checkbox (used only with `loadCapture`).
- `probui.flow.v1`: current mode, `code` or `todo`.
- `probui.todos.v1`: the to-do list not sent yet (never its screenshots).
- `probui.todo_block.v1`: state of the *Send the whole list as one block* checkbox.

## 8. Security

- **Loopback by default**: the bridge listens on `127.0.0.1`. In loopback mode, no auth is enforced.
- **Bearer token when exposed**: once `UI_BRIDGE_TOKEN=<secret>` is set, every endpoint rejects requests without `Authorization: Bearer <secret>` (401, constant-time comparison). The bridge refuses to start on a non-loopback `UI_BRIDGE_HOST` without it.
- **Explicit flag in prod**: without `VITE_UI_PROBE=1`, the dynamic import is never loaded.
- **Strict CORS**: a closed allowlist; a request from another origin gets no CORS header. `UI_BRIDGE_ORIGINS` replaces or closes it, `UI_BRIDGE_EXTRA_ORIGINS` extends it (§7).
- **Size limits**: see §6.
- **No execution**: the bridge only writes to stdout and relays statuses. Actual execution comes from Claude Code, which asks the user for permission as for any file edit. The `commit` Claude reports is validated as a hexadecimal hash by the bridge and again by the overlay before it is put in a revert prompt.
- **Screenshots only on the host's decision**: the kit holds no capture library and no CDN address. The option exists only when the host passes `loadCapture`; it is then off by default and the user ticks it. A capture can carry whatever the page shows: a host whose pages show other people's data should not pass the prop.
- **Source file names**: `source` is read from React's development build only; a production build sends none.

**Do not ship `VITE_UI_PROBE=1` to real production** — it's a dev tool. The flag is fine on an internal staging.

## 8.1. Shared bridge for a team

The default loopback mode is for a single developer. When several teammates need to send prompts to one Claude Code session (typical case : one lead runs the bridge and the Monitor, the rest of the team uses the overlay from their own browser) :

**On the host that runs Claude Code and the bridge** :

```bash
# Generate a token once (keep it out of git)
export UI_BRIDGE_TOKEN="$(openssl rand -hex 24)"
# Start the bridge, bound on all interfaces
UI_BRIDGE_HOST=0.0.0.0 \
UI_BRIDGE_TOKEN="$UI_BRIDGE_TOKEN" \
UI_BRIDGE_EXTRA_ORIGINS="https://staging.example.com" \
  node ui-bridge.mjs
```

Put HTTPS in front of the bridge (Caddy, nginx, Traefik, cloudflared tunnel). The bridge itself only speaks plain HTTP — TLS is the reverse proxy's job.

**On each teammate's browser** :

Open the probui popup → **⚙ bridge** floating button → set :
- **bridge URL** : `https://bridge.example.com` (the public URL of your proxy)
- **token** : the secret the host generated

Both are persisted in `localStorage` (`probui.bridge_url.v1`, `probui.token.v1`), per browser. Leave the URL empty to fall back to the compile-time default (`VITE_UI_BRIDGE_URL`) — handy for solo dev on the same machine.

**On the host, Claude Code Monitor** : nothing changes. The bridge emits `[ui-prompt] {…}` on stdout the same way. The `author` field in the payload tells Claude who sent each prompt.

## 8.2. OAuth-backed deployment (recommended for a team site)

When the hosting site already authenticates its users (OAuth, SSO, Django session, …), there's a cleaner model than sharing a Bearer token in every browser : the backend proxies to the bridge, and the user's authenticated identity becomes `author` on the server side. No token in localStorage, no bridge URL to configure, no secret to rotate out-of-band — the user just logs into the site as usual.

**Shape of the deployment** :

```
browser ── POST /api/foo/ui-prompt  ──▶  backend (checks session + whitelist)
                                              │
                                              ▼
                                         http://127.0.0.1:8766/ui-prompt
                                         (bridge stays strictly loopback)
```

The bridge **never** leaves `127.0.0.1` in this mode : the only client it ever hears from is the backend relay on the same host. No `UI_BRIDGE_HOST=0.0.0.0`, no public DNS entry, no `UI_BRIDGE_TOKEN` needed.

**Mount the overlay with `mode='oauth'`** :

```tsx
import { UiProbe } from './dev/UiProbe';

// Tiny probe at startup : ask the backend whether this user is whitelisted.
fetch('/api/me/ui-probe', { credentials: 'same-origin' })
  .then((r) => r.ok ? r.json() : null)
  .then((data) => {
    if (!data?.allowed) return;
    createRoot(anchor).render(
      <UiProbe
        mode="oauth"
        endpointBase="/api/foo"
        authorOverride={data.login ?? ''}
      />,
    );
  });
```

Props (full list in §7) :
- **`mode="oauth"`** switches `fetch` to `credentials: 'same-origin'` and hides the `⚙ bridge` button and the bridge-URL / token inputs. Nothing is user-configurable.
- **`endpointBase`** is the relative path your backend exposes. probui will POST to `${endpointBase}/ui-prompt`, GET `${endpointBase}/ui-prompts` and `${endpointBase}/ui-prompts/events`, POST `${endpointBase}/ui-prompt/<id>/cancel` and `${endpointBase}/ui-prompt/<id>/reply`.
- **`authorOverride`** replaces the manually-editable author field (the backend is the actual source of truth ; this is just for the display in the history panel).

**Backend contract** — five endpoints forward to the loopback bridge after the session check :

| probui path | relay target | the relay must |
|---|---|---|
| `POST ${endpointBase}/ui-prompt` | `POST /ui-prompt` | overwrite `author` from the session; accept a body of about 2.5 MB (screenshots) |
| `GET  ${endpointBase}/ui-prompts` | `GET /ui-prompts` | keep only the events whose `author` is the requester |
| `GET  ${endpointBase}/ui-prompts/events` | `GET /ui-prompts/events` (SSE) | stream without buffering (`Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`), forwarding only the messages whose `author` is the requester, and the comments |
| `POST ${endpointBase}/ui-prompt/<id>/cancel` | `POST /ui-prompt/<id>/cancel` | first `GET /ui-prompt/<id>` and refuse (403) unless its `author` is the requester; pass the JSON answer through (`inGrace`) |
| `POST ${endpointBase}/ui-prompt/<id>/reply` | `POST /ui-prompt/<id>/reply` | same ownership check; CSRF enforced |

The stream route is optional: when it answers anything but a `text/event-stream` 200, the overlay polls `ui-prompts` every 2 s instead. The ownership checks are not: the bridge is shared by every allowed user, and without them one of them cancels, or answers in the name of, another's prompt.

Add a **whitelist check** before forwarding : OAuth auth proves who the user is, but it doesn't say they should see dev tools. Keep a small list of user identifiers in config (env var or secrets), reject outside of it with 403 (and have `/api/me/ui-probe` answer `{allowed: false}` rather than 403 so the overlay silently doesn't mount — no console noise for non-dev users).

**CSRF** : by default probui reads a `csrftoken` cookie and sends it as `X-CSRFToken` on POST requests. A backend whose cookie has another name passes its own reader: `<UiProbe csrfToken={() => readMyCsrfCookie()} … />`. Harmless if your backend doesn't check CSRF.

## 9. Known limitations

- **One bridge at a time** per port (8766 by default). Use `UI_BRIDGE_PORT` + `VITE_UI_BRIDGE_URL` to test two projects in parallel.
- **One Monitor listens at a time on stdout**: if two Claude Code sessions attach Monitors to the same bridge, the first receives `[ui-prompt]` events, the second nothing. Status POSTs are shared via SSE, though.
- **No auth in loopback**: fine on a personal dev machine. To share the bridge, set `UI_BRIDGE_TOKEN` (§8.1) or put it behind a backend relay (§8.2).
- **Volatile in-memory events**: a bridge restart wipes `EVENTS`. Max 100 kept, FIFO. No persistent replay.
- **html2canvas has blind spots**: `@font-face` without CORS, some cross-origin `background-image`, complex SVG filters, modern colour functions. The JPEG (quality 0.7, longest side 1600 px at most) is a useful "sketch", not a pixel-perfect capture.
- **Approximate selector**: `buildSelector` does its best with `nth-of-type` + a semantic class, 8 levels deep max. Shadow DOMs aren't traversed. The ↑/↓ arrows let you fix after the fact.
- **Live history falls back to polling**: if the event stream cannot be opened or breaks, the history panel polls every 2 s until it is reopened.
- **The question badge belongs to the tab that sent the prompt**: that tab watches its own prompts until they end (event stream, else a poll every 5 s). After a reload, a pending question shows in the history panel but no longer on the button.
- **`source` needs React 18 under a dev server**: it is read from the debug information React 18's development build keeps on its fibers; React 19 no longer records it, and a production build never does.

## 9.1. Upgrading from the first version

Restart the bridge on the new `ui-bridge.mjs` (and re-attach its Monitor) **before** the new overlay or relay goes live. Against an old bridge:

- a relay with the ownership checks refuses every cancel and reply (403): the old `GET /ui-prompt/<id>` does not name the author;
- *cancel all* cancels the prompts but puts nothing back in the list (the old cancel answers 204 without `inGrace`);
- `items`, `context`, `source` and `commit` are ignored, and a block longer than 4000 characters reaches Claude cut;
- the history polls (no `/ui-prompts/events`).

What changed for existing clients of the bridge: cancel answers `200 {eventId, canceled, inGrace}` instead of `204`; `GET /ui-prompt/<id>` returns the full event summary; a request from an origin outside the allowlist gets no CORS header at all (it used to get one naming `http://localhost:5173`); a `screenshot` must be a `data:image/…` URL; captures are JPEG.

## 10. Kit files

| File | Role |
|---|---|
| `UiProbe.tsx` | React component — overlay, targeting mode, popup, panels, capture, memory |
| `uiProbe.css` | Its look: `probui-*` classes over `--probui-*` tokens (§7) |
| `ui-bridge.mjs` | Loopback HTTP server — stdout NDJSON + status + reply + SSE + screenshot |
| `README.md` | This file |
| `LICENSE` | MIT license (see §11) |

No npm dependencies. Three copy-pastes + an env flag + a `Monitor({…})` + a return `curl` = kit up and running.

## 11. License

[MIT](./LICENSE). Free to use, modify, and redistribute, with or without attribution. Drop the code into your project, patch it, redistribute to your team or open source. No warranty, no liability on the authors.
