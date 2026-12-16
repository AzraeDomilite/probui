# Configuration

## Turning the overlay on

Under `vite dev` the overlay is on already. Anywhere else, set `VITE_UI_PROBE=1`.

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

## Bridge URL

The overlay talks to `http://127.0.0.1:8766` unless you set `VITE_UI_BRIDGE_URL` in `.env.local` or as a Docker build arg. In loopback mode, the `endpointBase` prop does the same job. Give the base only: the overlay adds `/ui-prompt` and the other paths itself.

## Bridge environment variables

| Variable | Default | Role |
|---|---|---|
| `UI_BRIDGE_PORT` | `8766` | Port to listen on. |
| `UI_BRIDGE_HOST` | `127.0.0.1` | Address to listen on. With anything other than `127.0.0.1`, `::1` or `localhost`, the bridge refuses to start unless `UI_BRIDGE_TOKEN` is set (exit code 2). |
| `UI_BRIDGE_TOKEN` | empty | When set, every request needs `Authorization: Bearer <token>`, or gets a 401. The comparison runs in constant time. |
| `UI_BRIDGE_ORIGINS` | unset | Left unset, CORS allows the usual dev servers, each as `localhost` and `127.0.0.1`: Vite (5173, 5174, 5175), Vite preview (4173), CRA and Next (3000), VS Code Live Server (5500) and a generic container port (8080). A comma-separated value replaces that list. An empty value closes CORS completely: no browser can call the bridge, only a relay on the same host, which sends no `Origin`. A browser request from an origin outside the list gets a 403. |
| `UI_BRIDGE_EXTRA_ORIGINS` | empty | Comma-separated origins added to whichever list is in effect. |

For example, a bridge on a shared machine that only a backend relay may reach: `UI_BRIDGE_PORT=8767 UI_BRIDGE_ORIGINS= UI_BRIDGE_TOKEN=… node ui-bridge.mjs`.

## `<UiProbe>` props

| Prop | Default | Role |
|---|---|---|
| `mode` | `'loopback'` | Set it to `'oauth'` to talk to a backend relay on the same origin instead of the bridge (see [team.md](team.md#behind-your-backend-login)). |
| `endpointBase` | none | In oauth mode, the path of the relay. In loopback mode, the bridge URL to use when the user hasn't set one under ⚙ bridge. |
| `authorOverride` | none | Replaces the editable author field. |
| `csrfToken` | reads the `csrftoken` cookie | Oauth mode only. A `() => string \| null` that returns the token sent as `X-CSRFToken` on POST. Pass your own when your cookie has another name. |
| `loadCapture` | none, so no screenshots | A `() => Promise<capture>`, called the first time a capture is needed, where `capture(el, opts)` resolves to a canvas (html2canvas has that signature). Without it there are no screenshots anywhere: no checkbox, no capture in code mode, none per item. To enable them: `loadCapture={() => import('html2canvas').then((m) => m.default)}`. |

## Styles

`UiProbe.tsx` has no colors or fonts of its own. It only uses `probui-*` class names, styled by `uiProbe.css`, which it imports (`import './uiProbe.css';`). Every color and font in that stylesheet is a custom property, declared once on `:where(.probui)`. That selector has zero specificity, so any rule of yours wins.

| Token | Role |
|---|---|
| `--probui-accent` / `--probui-on-accent` | borders, primary buttons, selection outline / text on the accent |
| `--probui-panel` / `--probui-field` / `--probui-chip` | background of panels / of inputs and history entries / of the floating buttons |
| `--probui-ink` / `--probui-muted` / `--probui-line` | text / secondary text and mono labels / thin borders |
| `--probui-success` / `--probui-danger` / `--probui-warning` | `done` / `error` and cancel / `question` |
| `--probui-shadow` | drop shadows |
| `--probui-font-sans` / `--probui-font-mono` | text / labels, selectors, pills |

The simplest way to restyle it is to keep the kit's `uiProbe.css` and override a few tokens from your own stylesheet: `.probui { --probui-accent: rgb(var(--brand)); --probui-font-mono: var(--font-mono); }`.

You can also ship your own `uiProbe.css` next to `UiProbe.tsx`, with the same class names and your own token values. The lighter and darker shades are derived from the tokens with `color-mix()`, so replacing the token block is enough.

Out of the box it's neutral grey with a blue accent, in the system fonts, and it follows the page's theme: `data-theme="light"` or `"dark"` on an ancestor when there is one, the system's light or dark mode otherwise. Each default token is a `light-dark()` pair, which needs Chrome 123, Firefox 120 or Safari 17.5. A token you override with a single colour applies to both modes.

## How the selector is built

`buildSelector()` starts at the clicked element and walks up, at most 8 levels, stopping at `<body>` or at the first element with an id, which it writes as `#id`. Every other step is the tag name, plus `:nth-of-type(n)` when the parent has several children with that tag, plus the first class that is shorter than 32 characters and doesn't match `/^[a-z-]+-/`. That rule is there to skip utility classes from Tailwind, Bootstrap and the like, and it skips hyphenated names such as `card-title` too. If the first click lands too deep or too shallow, fix it with the ↑ and ↓ arrows in the popup.

## localStorage keys

| Key | Holds |
|---|---|
| `probui.recent_prompts.v1` | the last 10 prompts |
| `probui.author.v1` | the name typed in the author field |
| `probui.capture_enabled.v1` | the *Attach a screenshot* checkbox, only used with `loadCapture` |
| `probui.flow.v1` | the current mode, `code` or `todo` |
| `probui.todos.v1` | the to-do list not sent yet, without its screenshots |
| `probui.todo_block.v1` | the *Send the whole list as one block* checkbox |
| `probui.bridge_url.v1`, `probui.token.v1` | the bridge URL and token set under ⚙ bridge (see [team.md](team.md#sharing-one-bridge-with-a-token)) |
