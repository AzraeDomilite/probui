# probui

Point at something in your React app, say what you want changed, and the Claude Code session in your terminal makes the edit. You follow along in the page: the file it's working on, then the commit once it's done.

![The probui popup open on a card title, showing the selector, the component and source line, and a note ready to send](docs/screenshots/popup.png)

It's three files you copy into your project: a React overlay (`UiProbe.tsx`), its stylesheet, and `ui-bridge.mjs`, a small Node server with no dependencies. MIT licensed.

## How it works

You click an element and write a note. The overlay sends it to the bridge on `127.0.0.1:8766` with the element's CSS selector, a bit of its HTML and, under the Vite dev server, the component and the `file:line` that rendered it. The bridge waits 4 seconds in case you cancel, then prints the request on stdout as one JSON line:

```
[ui-prompt] {"eventId":"a7b3…","author":"alice","prompt":"Bigger title, and a bit less space under it","selector":"#root > div.page > main > …","source":{"component":"ReleaseCard","file":"src/App.tsx","line":33},…}
```

Claude Code runs the bridge under its `Monitor` tool, so each line shows up in the session as a notification. Claude edits the code and reports back to the bridge with `curl`, and the overlay receives those updates over Server-Sent Events.

## Requirements

- React 18 or later, built with Vite. The overlay is TypeScript; in a JavaScript project, strip the types and rename it to `.jsx`.
- Node 18 or later
- Claude Code, with the `Monitor` and `Bash` tools

## Setup

Copy the kit into your project. Any paths will do as long as the stylesheet sits next to the component. Leave `UiProbe.tsx` and `ui-bridge.mjs` unchanged so an update is a plain copy: what differs from one project to the next goes in the stylesheet, the props and the environment variables.

```
src/dev/UiProbe.tsx
src/dev/uiProbe.css
scripts/ui-bridge.mjs
```

In `main.tsx`, below the line that renders your app, mount the overlay. It gets its own React root, so your providers never see it, and `vite build` leaves it out unless `VITE_UI_PROBE=1` is set.

```tsx
if (import.meta.env.DEV || import.meta.env.VITE_UI_PROBE === '1') {
  import('./dev/UiProbe').then(({ UiProbe }) => {
    const anchor = document.createElement('div');
    anchor.setAttribute('data-ui-probe-anchor', '');
    document.body.appendChild(anchor);
    createRoot(anchor).render(<UiProbe />);
  });
}
```

In Claude Code, start the bridge as a monitor:

```
Monitor({
  command: "node scripts/ui-bridge.mjs",
  description: "UI probe",
  timeout_ms: 1800000
})
```

Claude also needs to know how to answer. Give the session [docs/reference.md](docs/reference.md), by copying it into your project or pasting it in the chat. It tells Claude what to send back and how to ask you a question.

Then run `npm run dev`, press <kbd>Alt</kbd>+<kbd>U</kbd> or click `◉ probe UI` in the bottom right corner, and pick something.

## Using it

Hovering outlines what you're about to pick, and a click opens the popup. If the click landed too deep or too shallow, the ↑ and ↓ buttons move the selection to the parent or the first child. Send your note with <kbd>Cmd</kbd>/<kbd>Ctrl</kbd>+<kbd>Enter</kbd>. For the next 4 seconds you can still take it back.

The history panel lists what you've sent and updates while Claude works. When Claude needs a decision, the question appears there with a reply box. A finished change that came with a commit gets a revert button, which sends Claude a new request to undo that commit.

![The history panel with one request being edited, one question waiting for an answer, and one done with its commit and a revert button](docs/screenshots/history.png)

In the default code mode, each note goes out as soon as you send it. Switch to todo mode to collect notes on several elements first, then send the list one note at a time or as a single block. The list survives a reload. [docs/usage.md](docs/usage.md) goes through every button and shortcut.

Screenshots are off unless you turn them on. Install `html2canvas` and pass a loader, and the popup gets an *Attach a screenshot* checkbox:

```bash
npm install --save-exact html2canvas@1.4.1
```

```tsx
<UiProbe loadCapture={() => import('html2canvas').then((m) => m.default)} />
```

## Configuration

The bridge listens on port 8766. Change it with `UI_BRIDGE_PORT` and tell the overlay with `VITE_UI_BRIDGE_URL`. CORS lets in the usual dev servers (Vite on 5173 to 5175 and 4173, plus 3000, 5500 and 8080). If yours runs elsewhere, add it with `UI_BRIDGE_EXTRA_ORIGINS=http://localhost:5199`.

Colors and fonts are `--probui-*` custom properties, so you can restyle the overlay from your own CSS:

```css
.probui { --probui-accent: #b5541b; --probui-font-mono: var(--font-mono); }
```

[docs/configuration.md](docs/configuration.md) lists every variable, prop, token and localStorage key.

## Security

By default the bridge only listens on loopback, with no auth. It won't start on any other address unless `UI_BRIDGE_TOKEN` is set. It doesn't run anything itself: it prints to stdout and passes statuses along. Edits go through Claude Code, under whatever permissions you've given it.

Keep `VITE_UI_PROBE=1` out of production builds. A screenshot holds whatever is on the screen, so don't pass `loadCapture` on pages that show other people's data.

For a team sending requests to one session, you can share a token or put the bridge behind your backend's login. [docs/team.md](docs/team.md) covers both.

## Limits

- The bridge keeps the last 100 requests in memory and forgets them when it restarts.
- One bridge per port. Run a second project on another port.
- Selectors are best effort: 8 levels at most, and they don't enter shadow DOM. Fix them with ↑ and ↓.
- The component and source line come from React 18's dev build. React 19 and production builds don't record them.
- html2canvas makes a rough JPEG. It misses fonts served without CORS, some cross-origin images and SVG filters.

The full list, and notes for upgrading from v1, are in [docs/reference.md](docs/reference.md).

## License

[MIT](LICENSE)
