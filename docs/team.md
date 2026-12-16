# Security and team setups

## Security

By default the bridge listens on `127.0.0.1` and asks for no auth.

Once `UI_BRIDGE_TOKEN=<secret>` is set, every endpoint answers 401 to a request without `Authorization: Bearer <secret>`, and the comparison runs in constant time. The bridge won't start on a non-loopback `UI_BRIDGE_HOST` without a token.

CORS works from a closed allowlist, and a request from any other origin gets a 403 without being processed, so a page you happen to visit can't send Claude a request. `UI_BRIDGE_ORIGINS` replaces or closes that list, and `UI_BRIDGE_EXTRA_ORIGINS` adds to it (see [configuration.md](configuration.md#bridge-environment-variables)). The size limits are in [reference.md](reference.md#http-api).

The bridge doesn't execute anything. It writes to stdout and relays statuses, and the edits are made by Claude Code under the session's permission mode. A session that serves requests usually accepts edits without asking, so the allowlist and the token are what decide who can send it work. The bridge checks that the `commit` Claude reports is a hex hash, and the overlay checks it again before putting it in a revert prompt.

The kit contains no capture library and no CDN address. Screenshots only exist when the host passes `loadCapture`, and even then they stay off until the user ticks the box. A capture holds whatever the page shows, so a host whose pages show other people's data shouldn't pass the prop.

`source` is only read from React's development build, so a production build never sends file names.

Without `VITE_UI_PROBE=1`, the overlay's dynamic import never loads. Don't set that flag in a real production build, since probui is a dev tool. An internal staging is fine.

## Sharing one bridge with a token

Loopback mode is for one developer. A team can send prompts to a single Claude Code session too: typically one person runs the bridge and the Monitor, and the others use the overlay from their own browsers.

On the machine that runs Claude Code and the bridge:

```bash
# Generate a token once (keep it out of git)
export UI_BRIDGE_TOKEN="$(openssl rand -hex 24)"
# Start the bridge, bound on all interfaces
UI_BRIDGE_HOST=0.0.0.0 \
UI_BRIDGE_TOKEN="$UI_BRIDGE_TOKEN" \
UI_BRIDGE_EXTRA_ORIGINS="https://staging.example.com" \
  node ui-bridge.mjs
```

Put HTTPS in front of it with Caddy, nginx, Traefik or a cloudflared tunnel. The bridge only speaks plain HTTP and leaves TLS to the proxy.

In each teammate's browser, click the ⚙ bridge button and fill in:

- bridge URL: `https://bridge.example.com`, the public URL of your proxy
- token: the secret generated on the host

Both are saved per browser in `localStorage` (`probui.bridge_url.v1`, `probui.token.v1`). With the URL left empty, the overlay uses the build-time default from `VITE_UI_BRIDGE_URL`, which is what you want when you work alone on the same machine.

Nothing changes for the Claude Code session. The bridge prints `[ui-prompt] {…}` lines as before, and their `author` field says who sent each prompt.

## Behind your backend login

If your site already signs its users in (OAuth, SSO, a Django session…), a backend relay is simpler than handing a token to every browser. The backend forwards requests to the bridge and sets `author` from the logged-in user. Nobody keeps a token in localStorage, there's no bridge URL to configure and no secret to rotate by hand: people log into the site as usual.

```
browser ── POST /api/foo/ui-prompt  ──▶  backend (checks session + whitelist)
                                              │
                                              ▼
                                         http://127.0.0.1:8766/ui-prompt
                                         (bridge stays strictly loopback)
```

In this setup the bridge stays on `127.0.0.1`, and the only client it ever hears from is the relay on the same machine. You don't need `UI_BRIDGE_HOST=0.0.0.0`, a public DNS name or `UI_BRIDGE_TOKEN`.

Mount the overlay with `mode="oauth"`:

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

Here is what each prop does in this mode. [configuration.md](configuration.md#uiprobe-props) lists them all.

- `mode="oauth"` makes `fetch` send `credentials: 'same-origin'` and hides the ⚙ bridge button and the bridge URL and token fields, so users have nothing to configure.
- `endpointBase` is the relative path your backend exposes. probui POSTs to `${endpointBase}/ui-prompt`, GETs `${endpointBase}/ui-prompts` and `${endpointBase}/ui-prompts/events`, and POSTs to `${endpointBase}/ui-prompt/<id>/cancel` and `${endpointBase}/ui-prompt/<id>/reply`.
- `authorOverride` replaces the editable author field. It's only shown in the history panel; the backend decides who the author really is.

The backend needs five routes. Each checks the session, then forwards to the loopback bridge:

| probui path | relay target | the relay must |
|---|---|---|
| `POST ${endpointBase}/ui-prompt` | `POST /ui-prompt` | overwrite `author` from the session; accept a body of about 2.5 MB (screenshots) |
| `GET  ${endpointBase}/ui-prompts` | `GET /ui-prompts` | keep only the events whose `author` is the requester |
| `GET  ${endpointBase}/ui-prompts/events` | `GET /ui-prompts/events` (SSE) | stream without buffering (`Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`), forwarding the comments and only the messages whose `author` is the requester |
| `POST ${endpointBase}/ui-prompt/<id>/cancel` | `POST /ui-prompt/<id>/cancel` | first `GET /ui-prompt/<id>` and refuse (403) unless its `author` is the requester; pass the JSON answer through |
| `POST ${endpointBase}/ui-prompt/<id>/reply` | `POST /ui-prompt/<id>/reply` | same ownership check; enforce CSRF |

The stream route is optional. When it answers anything other than a 200 `text/event-stream`, the overlay polls `ui-prompts` every 2 s instead. The ownership checks are required: every allowed user shares the same bridge, and without them one user could cancel someone else's prompt or answer in their name.

Being logged in proves who someone is, not that they should see dev tools, so check an allowlist before forwarding. Keep a short list of user identifiers in config, in an environment variable or a secret, and answer 403 to everyone else. Have `/api/me/ui-probe` answer `{allowed: false}` rather than 403: the overlay then simply doesn't mount, and other users see nothing in their console.

For CSRF, probui reads a `csrftoken` cookie by default and sends it as `X-CSRFToken` on POST. If your cookie has another name, pass your own reader: `<UiProbe csrfToken={() => readMyCsrfCookie()} … />`. If your backend doesn't check CSRF, it does no harm.
