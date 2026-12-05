# bayang

A full AI agent running entirely in your browser: the [kelir](https://github.com/adhikasp/kelir)
agent harness, with its own sandboxed Linux machine inside the tab. You type into a chat; the agent answers, runs
bash, edits files — all inside a wasm Linux VM on your own machine. The disk
persists in the browser, so it survives reloads.

**There is no server.** `npm run build` produces `dist/`, a folder of static
files: serve it with nginx, Caddy, `python3 -m http.server`, GitHub Pages, anything.
Your OpenRouter key is typed into the page and kept in your browser's
`localStorage`; it is only ever sent to OpenRouter.

```
browser tab
├─ unkernel (wasm) ── Alpine (our baked image: bash git curl kelir) ── tools
│                                   └── OpenRouter, via one of:
│                                        · direct   the page's own fetch()      (default)
│                                        · Wisp     a WebSocket TCP proxy URL
│                                        · local    Wisp on 127.0.0.1:5001, one command
└─ browser disk ────── /home/user survives reloads
```

## Network modes (Settings → Guest network)

| Mode | What the guest can reach | How |
|---|---|---|
| **Direct (fetch)**, default | OpenRouter only | `public/net-fetch.mjs`: a custom unkernel `NetBackend`. The guest speaks plain HTTP to `openrouter.ai` (`KELIR_BASE_URL=http://openrouter.ai/api/v1`); the backend parses that request (POST bodies, chunked uploads), replays it with the page's `fetch()` and streams the response back (SSE works). No proxy, no third party. The kernel runs on the page's thread with an IndexedDB disk, because a worker can only build network *specs*, not objects. |
| **Custom Wisp URL** | the whole internet | any [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) server you run. |
| **On this machine** (Chrome/Chromium) | the whole internet, over your own connection | the same Wisp server, run on the computer holding the browser: `npx -y @mercuryworkshop/wisp-js@0.5.4 -L NONE`, then the page uses `ws://127.0.0.1:5001`. Nothing to host, no third party. The page may only reach loopback after the browser's Local Network Access permission: Chrome asks once ("access other apps and services on this device") and the request waits until you allow it, so allow it when the banner under the header asks; Firefox and Safari block it outright. Pages served from localhost, the LAN or the tailnet are already trusted and get no prompt. |

There is deliberately no preset for MercuryWorkshop's public demo Wisp server (it asks not to be used by public-facing sites). unkernel's own `wss://wisp.unkernel.dev:6680/` is origin-allowlisted (404 to anyone
else); to use it, ask its author to allowlist your origin.

## Build

```bash
npm install
KELIR_BIN=/path/to/static-aarch64-kelir npm run build     # kelir binary is cached in vendor/ after the first time
```

`npm run build` (scripts/build.mjs) does:

1. fetches the stock `alpine.erofs` of the matching unkernel release into `vendor/`;
2. **bakes our own image** (`image/`): in Docker it unpacks the stock image, installs
   `bash git curl` (aarch64) with apk, drops `kelir` into `/usr/local/bin`, and repacks
   a zstd erofs labelled `kwroot` → `dist/assets/image.erofs` (~14 MB). Re-baked only when
   an input changes; `FORCE=1` redoes it, `IMAGE_PACKAGES="bash git curl jq"` adds packages;
3. copies the page (`public/`) and the unkernel SDK (`node_modules/unkernel/dist` → `dist/vm/`).

Needs Docker for the image bake (the toolbox compiles erofs-utils with zstd, which Alpine's build lacks).

### Getting a kelir binary

The guest is `aarch64-unknown-linux-musl`:

```bash
cargo +nightly zigbuild --release --target aarch64-unknown-linux-musl
KELIR_BIN=target/aarch64-unknown-linux-musl/release/kelir npm run build
```

## Serve

```bash
python3 -m http.server 8791 --directory dist     # or: npm run serve
```

Any static server works, with two accommodations built into the page:

- **No `Range` support** (python's server): the page downloads the 14 MB image once and
  hands the kernel a `blob:` URL. nginx/Caddy serve it lazily with Range.
- **No COOP/COEP headers** (python, GitHub Pages): a service worker (`coi-sw.js`) adds them and the
  page reloads once. This needs HTTPS or `localhost`; over plain `http://<lan-ip>` the kernel runs
  without cross-origin isolation (one CPU) and OPFS is unavailable, so use HTTPS.

Hosts that already send `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`
skip the service worker.

## Tests

Headless Chromium (playwright-core) drives the built site. They need a working
`OPENROUTER_API_KEY` (env or `.env`; copy `.env.example`) and spend a turn each.

```bash
node test/net-fetch.test.mjs                         # unit: the fetch backend, no network
APP_URL=http://127.0.0.1:8791/ node test/e2e.mjs     # boot + one agent turn (NET=fetch|custom)
APP_URL=… node test/e2e-extra.mjs                    # key dialog, persistence across reload, main-thread stalls
APP_URL=… npm run test:mobile                        # 320 / 390 / 412 px, keyboard shrink
APP_URL=… npm run test:ui                            # transcript ordering, collapsed calls, markdown
APP_URL=… node test/live-shots.mjs                  # mid-turn and end-of-turn screenshots from a real turn
APP_URL=… node test/shots.mjs <label>                # design review: boot, empty, chat, settings × desktop/mobile (SCHEME=light too)
```

## Notes and limits

- **Direct mode reaches OpenRouter only.** `git clone`, `curl https://…` and `apk add` fail with "could not resolve host". Use a Wisp mode for those, or add CORS-friendly hosts to `FETCH_HOSTS` in `app.mjs` (plain-HTTP requests to them get replayed over `fetch()`, GET and POST).
- **Free models are flaky**: `:free` models often answer 429; the picker lists them anyway and a failed turn says so.
- **Your key is in the page.** Anything running on the same origin (including the guest's code, which is yours) can read `localStorage`. Do not host this page next to untrusted apps.
- **One tab, one VM.** Another tab boots its own kernel; direct mode's IndexedDB disk is single-tab.
- **Mobile**: iOS Safari is untested through the boot path; Chrome on Android works.
- Licences: unkernel is MIT + GPL-2.0-only (its Alpine image), kelir MIT.

## Layout

```
public/index.html       markup: header, hero + suggestions, composer, settings dialog, SVG sprite
public/style.css        the design system: tokens, dark/light, motion, components
public/app.mjs          settings, kernel boot, kelir NDJSON → transcript, syntax highlighting
public/net-fetch.mjs    the fetch()-based NetBackend
public/coi-sw.js        service worker that adds cross-origin isolation on dumb hosts
image/                  Dockerfile + bake.sh: the guest image
scripts/build.mjs       build → dist/
test/                   unit test + playwright drivers
```
