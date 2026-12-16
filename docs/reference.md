# Reference

This page is written for the Claude Code session that runs the bridge, so you can hand it over as is. It also covers the HTTP API, the limits, and what changed since v1.

## What the session receives

The bridge prints one line per event on stdout. Every call back to it is plain HTTP. If the bridge has a token, add `-H "Authorization: Bearer $UI_BRIDGE_TOKEN"`.

| Line | When | Payload |
|---|---|---|
| `[ui-prompt] {…}` | as soon as a prompt is sent | `eventId, t, author, prompt, selector, url, excerpt, viewport, hasScreenshot` and, when present, `context`, `source`, `items` |
| `[ui-prompt-cancel] {"eventId","t"}` | the author canceled a prompt from the history panel | stop working on it if nothing has changed yet |
| `[ui-prompt-reply] {"eventId","t","author","reply"}` | the author answered one of your questions ([see below](#asking-the-author-a-question)) | pick the work on `eventId` back up with that answer |

A `[ui-prompt]` line can carry three more fields.

`context` is `{theme, lang, viewport: {w, h}, title, path}`, the page as the author sees it. `theme` is the `data-theme` attribute of `<html>` when there is one, otherwise the system preference (`dark` or `light`). `lang` comes from `<html lang>`, and `path` is the pathname with the query string.

`source` is `{component, file, line}`: the React component that rendered the element, and the file and line where its JSX is written, with `file` relative to the project root. Start there rather than searching the code for the selector. It's only sent when the page runs under the Vite dev server, never from a production build.

`items` holds a to-do list sent as one block ([see below](#to-do-lists-sent-as-one-block)).

## Sending status updates

POST JSON to `/ui-prompt/<eventId>/status` with `status` (free text, up to 32 characters) and, if you want, `message` (up to 1000), `filePath` (up to 500) and `commit`.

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

These are the values the overlay knows about. Anything else is shown as is.

| `status` | Shown as | Meaning |
|---|---|---|
| `pending` | waiting | only from bridges older than 2.1, during the 4 s they held a prompt back |
| `dispatched` | running | set by the bridge when it prints `[ui-prompt]` |
| `running` | running | set by the bridge when the author answers a question |
| `question` | the question, with a reply box | you're asking the author something ([see below](#asking-the-author-a-question)) |
| `done`, `ok` | done | finished; with a valid `commit` the overlay offers a revert ([see below](#commits-and-reverts)) |
| `error` | error | failed, and `message` says why |
| `canceled` | canceled | set by the bridge on cancel |
| anything else (`in_progress`, `editing`, …) | the text itself, as running | progress in your own words |

## To-do lists sent as one block

When the author sends a list as one block, the event carries `items: [{note, selector, url, excerpt, source, hasScreenshot}]`, at most 50, in the author's order. Work from `items`: each entry is one change, with the element it applies to. `prompt` repeats the list as text (`To-do list (N items). …`) for the history and for listeners that only read `prompt`. It's capped at 4000 characters and can be cut off, which never happens to `items`.

When an item has `hasScreenshot`, fetch its capture by index, counting from 0:

```bash
curl -s "http://127.0.0.1:8766/ui-prompt/<eventId>/screenshot?item=<i>"
```

## Asking the author a question

```bash
curl -s -X POST http://127.0.0.1:8766/ui-prompt/<eventId>/status \
  -H 'content-type: application/json' \
  -d '{"status":"question","message":"Larger on phones too, or desktop only?"}'
```

The question appears in the history panel with a reply box. When the author answers, the bridge prints

```
[ui-prompt-reply] {"eventId":"a7b3…","t":"2026-11-24T15:43:02.511Z","author":"alice","reply":"desktop only"}
```

and sets the event back to `running`.

Ask one question at a time. The bridge only takes a reply while the status is `question` and answers 409 otherwise. The exchange is kept on the event, as `replies: [{t, question, reply}]` in `GET /ui-prompt/<id>`.

The tab that sent the prompt keeps watching it until it ends, whether the history panel is open or not, and puts a badge on its history button while a question is waiting. Once that tab is reloaded or closed, nobody is watching, so don't wait on an answer forever.

## Commits and reverts

Once the change is committed, send its hash as `commit` along with the `done` status: full or short, 7 to 40 lowercase hex characters. The bridge drops anything else. A done event with a commit gets a revert button in the overlay. Clicking it sends a new prompt through the usual route, with the selector and URL of the original event:

```
Revert commit <sha> (probe event <original eventId>): undo that change and nothing else.
```

Treat it like any other prompt: `git revert <sha>`, then `done` with the new commit.

## Screenshots

```bash
curl -s http://127.0.0.1:8766/ui-prompt/<eventId>/screenshot > /tmp/probui.b64
# response is a `data:image/jpeg;base64,...` data URL, decode it.
```

## HTTP API

Every endpoint answers 403 to a browser whose `Origin` is outside the allowlist, before reading the request: CORS alone would only hide the answer from such a page, not stop its POST. Without a token, a `Host` header other than `localhost`, `127.0.0.1` or `[::1]` also gets a 403, which stops DNS rebinding. Clients that send no `Origin`, such as a relay or the helper, are not affected.

| Verb | Path | Role |
|---|---|---|
| `POST` | `/ui-prompt` | Create an event. Returns `201 {eventId}`. Payload: `prompt` (required), `author, selector, url, excerpt, viewport, screenshot, context, source, items` (optional). Printed on stdout at once. |
| `POST` | `/ui-prompt/<id>/status` | Push `{status, message?, filePath?, commit?}`, which goes out to SSE subscribers. `204`. |
| `POST` | `/ui-prompt/<id>/reply` | The author answers a question: `{reply}` (4000 chars). `200 {eventId, replies}`; `409` when the status is not `question`; `400` when empty. Prints `[ui-prompt-reply]`. |
| `POST` | `/ui-prompt/<id>/cancel` | Cancel. `200 {eventId, canceled: true, inGrace}`. `[ui-prompt-cancel]` is printed every time. `inGrace` is always false since 2.1 and stays for older clients. (Before v2: `204`, no body.) |
| `GET` | `/ui-prompts` | Every event in memory, newest first, as summaries (format below). |
| `GET` | `/ui-prompts/events` | SSE: one `data:` message each time any event changes (create, dispatch, status, reply, cancel), carrying its summary. Opens with a `: connected` comment, then sends a `: ping` comment every 15 s. |
| `GET` | `/ui-prompt/<id>/events` | SSE: the status stream of one event. The first message is its current state. |
| `GET` | `/ui-prompt/<id>` | The event summary, for simple polling. |
| `GET` | `/ui-prompt/<id>/screenshot` | The attached image as a data URL in `text/plain`; `?item=<i>` for the capture of item `i` in a block. 404 if there is none. |

Lists, streams and single events all use this summary, which leaves out the excerpt and the image:

```
{eventId, t, author, prompt, selector, url, status, message, filePath, commit,
 hasScreenshot, emitted, context, source,
 items: [{note, selector, url, source, hasScreenshot}] | null,
 replies: [{t, question, reply}]}
```

The bridge cuts values that are too long and drops invalid ones:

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
| events kept in memory | 100 (FIFO) |

The lines on stdout never contain an image, only `hasScreenshot`. `context`, `source` and `items` appear only when the client sent them:

```
[ui-prompt] {"eventId":"a7b3…","t":"2026-11-24T15:42:10.123Z","author":"alice","prompt":"increase the spacing","selector":"main > section.card > h2:nth-of-type(1)","url":"http://localhost:5173/day/3","excerpt":"<h2 class=\"text-xl\">Today's mission</h2>","viewport":{"w":1440,"h":900},"hasScreenshot":true,"context":{"theme":"dark","lang":"en","viewport":{"w":1440,"h":900},"title":"Day 3","path":"/day/3"},"source":{"component":"MissionCard","file":"src/components/MissionCard.tsx","line":42}}
[ui-prompt] {"eventId":"c1d2…","t":"…","author":"alice","prompt":"To-do list (2 items). Handle every item; …","selector":"to-do list (2 items)","url":"…","excerpt":"","viewport":{"w":1440,"h":900},"hasScreenshot":false,"context":{…},"items":[{"note":"larger","selector":"#title","url":"…","excerpt":"<h1 id=\"title\">…</h1>","source":{…},"hasScreenshot":true},{"note":"less padding","selector":"main > section.card","url":"…","excerpt":"…","source":null,"hasScreenshot":false}]}
[ui-prompt-reply] {"eventId":"a7b3…","t":"…","author":"alice","reply":"desktop only"}
[ui-prompt-cancel] {"eventId":"a7b3…","t":"…"}
```

## Known limitations

- Only one bridge can run on a port (8766 by default). To work on two projects at once, give the second its own `UI_BRIDGE_PORT` and `VITE_UI_BRIDGE_URL`.
- Only one Monitor gets the stdout. If two Claude Code sessions attach to the same bridge, the first receives the `[ui-prompt]` lines and the second gets nothing, although both see status updates over SSE.
- Loopback mode has no auth, which is fine on your own machine. To share the bridge, set `UI_BRIDGE_TOKEN` or put it behind a backend relay, as described in [team.md](team.md).
- Events only live in memory, 100 at most, oldest out first. Restarting the bridge wipes them and nothing is replayed.
- html2canvas can't render `@font-face` fonts served without CORS, some cross-origin `background-image`s, complex SVG filters or modern color functions. Its JPEG (quality 0.7, at most 1600 px on the longest side) is a sketch of the element, not a faithful copy.
- `buildSelector` builds the selector from `nth-of-type` and one meaningful class name, 8 levels deep at most, and doesn't enter shadow DOM. The ↑ and ↓ arrows let you fix it after the fact.
- If the event stream can't open or drops, the history panel polls every 2 s until it gets the stream back.
- The question badge belongs to the tab that sent the prompt. That tab follows its own prompts until they end, over the event stream or with a poll every 5 s. After a reload, a waiting question still shows in the history panel, but the button no longer has a badge.
- `source` needs React 18 under a dev server. It comes from the debug information that React 18's development build keeps on its fibers. React 19 no longer records it, and production builds never did.

## Upgrading from 2.0

Since 2.1 the bridge prints a prompt as soon as it arrives, and the overlay offers cancel in the history panel instead of a 4 s window after the send. Old and new overlay and bridge work together in either combination. The 2.1 bridge also refuses requests from origins outside the allowlist with a 403, where 2.0 processed them and only withheld the CORS headers.

## Upgrading from v1

Restart the bridge on the new `ui-bridge.mjs` and re-attach its Monitor before the new overlay or relay goes live. Against an old bridge:

- a relay that checks ownership refuses every cancel and reply with a 403, because the old `GET /ui-prompt/<id>` doesn't name the author;
- `items`, `context`, `source` and `commit` are ignored, and a block longer than 4000 characters reaches Claude cut off;
- the history polls, because there is no `/ui-prompts/events`.

Existing clients of the bridge will notice these changes. Cancel answers `200 {eventId, canceled, inGrace}` instead of `204`. `GET /ui-prompt/<id>` returns the full event summary. A request from an origin outside the allowlist gets no CORS header at all, where it used to get one naming `http://localhost:5173`. A `screenshot` must be a `data:image/…` URL, and captures are JPEG.
