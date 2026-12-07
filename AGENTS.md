# AGENTS.md

Working notes for anyone (human or agent) changing bayang. The user-facing pitch is in
[README.md](README.md); this file holds how it is built, run and tested.

bayang is a fully static web app: unkernel (Linux in wasm) plus the kelir agent harness,
wrapped in a chat UI. There is no app server. `npm run build` writes `dist/`.

## Commands

```bash
npm install
npm run image        # bake the guest image → vendor/image.erofs (Docker, slow, rarely needed)
npm run build        # Vite → dist/ (sub-second)
npm run dev          # watch mode
npm run serve        # python http.server on 127.0.0.1:8791 over dist/
npm test             # vitest: the pure modules
npm run typecheck && npm run lint
npm run deploy       # rsync dist/ to the public host (run build first; --dry-run exists)
```

Details for each follow below. Add a test driver or change a setting, update the matching section here.

## Network modes (Settings → Network)

| Mode | What the guest can reach | How |
|---|---|---|
| **Direct (fetch)**, default | OpenRouter only | `src/net-fetch.mjs`: a custom unkernel `NetBackend`. The guest speaks plain HTTP to `openrouter.ai` (`KELIR_BASE_URL=http://openrouter.ai/api/v1`); the backend parses that request (POST bodies, chunked uploads), replays it with the page's `fetch()` and streams the response back (SSE works). No proxy, no third party. The kernel runs on the page's thread with an IndexedDB disk, because a worker can only build network *specs*, not objects. |
| **Custom Wisp URL** | the whole internet | any [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) server you run. |
| **On this machine** | the whole internet | the same Wisp, run by you: `npx -y @mercuryworkshop/wisp-js@0.5.4 -L NONE` listens on `127.0.0.1:5001`. Chrome/Chromium only (Firefox and Safari block a public page from reaching loopback). |

There is deliberately no preset for MercuryWorkshop's public demo Wisp server (it asks not to be used by public-facing sites). unkernel's own `wss://wisp.unkernel.dev:6680/` is origin-allowlisted (404 to anyone
else); to use it, ask its author to allowlist your origin.

## Free trial (Settings → Provider → Free trial)

Keyless: a visitor with no account picks "Try it now". The guest talks plain HTTP to the routed host `free.bayang`
(`FETCH_HOSTS` → `https://bayang.adhikasp.id/free`), which a server-side relay in front of OpenRouter answers; the page never
holds that key. The trial serves free models only and is shared and rate limited, so a busy trial is a normal answer, not a bug.
**The relay is not part of this repo and its implementation is not documented here.** What this repo may rely on is exactly what
`test/e2e-free.mjs` asserts: that is the public contract and it must keep passing against the live URL. To kelir it is the
`openrouter` provider (`kelirProvider()` in `src/app.mjs`), so chats move freely between the trial and a personal key.
Test: `APP_URL=http://127.0.0.1:8791/ node test/e2e-free.mjs`.

## Build

```bash
npm install
npm run image                                             # bake the guest image → vendor/image.erofs
KELIR_BIN=/path/to/static-aarch64-kelir npm run image      # with your own kelir binary
npm run build                                             # → dist/
```

Two steps, deliberately separate: the image is the slow, Docker-dependent one and
changes rarely; the app build is sub-second and runs on every edit and in watch mode.

`npm run image` (scripts/build-image.mjs) does:

1. fetches the stock `alpine.erofs` of the matching unkernel release into `vendor/`;
2. **bakes our own image** (`image/`): in Docker it unpacks the stock image, installs
   `bash git curl python3 py3-pip` (aarch64) with apk, drops `kelir` into `/usr/local/bin`, and repacks
   a zstd erofs labelled `kwroot` → `vendor/image.erofs` (~29 MB). Re-baked only when
   an input changes; `FORCE=1` redoes it, `IMAGE_PACKAGES="bash git curl python3 py3-pip jq"` adds packages.

`npm run build` (Vite, `vite.config.ts`) bundles `index.html` + `src/` into `dist/`, then
a post-build step (scripts/vendor.mjs) copies the runtime assets the bundler must not
touch — the unkernel SDK to `dist/vm/`, wllama to `dist/llm/`, the image to
`dist/assets/image.erofs` — and `public/` supplies the icons, manifest and service worker.

Needs Docker for the image bake (the toolbox compiles erofs-utils with zstd, which Alpine's build lacks).

### Getting a kelir binary

The guest is `aarch64-unknown-linux-musl`:

```bash
cargo +nightly zigbuild --release --target aarch64-unknown-linux-musl
KELIR_BIN=target/aarch64-unknown-linux-musl/release/kelir npm run image
```

## The on-device model (no key, no network)

The welcome dialog's third source, **On-device**, runs a 1.7B model inside the tab
instead of calling OpenRouter. Nothing leaves the browser after the one-time
download.

| | |
|---|---|
| Weights | [LFM3-1.7B](https://huggingface.co/LiquidAI), `Q2_K` GGUF (750 MB) from mradermacher's i1 set, pinned to one commit |
| Engine | [wllama](https://github.com/ngxson/wllama) 4 — llama.cpp compiled to wasm, with its WebGPU backend |
| Cache | the `ModelManager` keeps the file in the browser's Cache Storage; a reload re-reads it in ~3 s with zero network requests |
| Guest view | an OpenAI-compatible endpoint at `http://local.llm/v1`, answered by the page's `fetch()` hook (`src/local-llm.mjs`) |

The kernel's custom `NetBackend` is what makes this possible: the guest speaks
plain HTTP to a routed name, and the page decides to answer it locally rather
than replay it over the network. The same mechanism a Wisp or a proxy would use,
with the model at the far end.

What it costs and what it is like, measured on a laptop AMD iGPU with Chrome 158
(2026-12-05):

- **~1.45 GB** of RSS for the whole browser profile (weights + guest + page).
- **Prompt reading is the wait**: ~49 s for the agent's ~1.7k-token system prompt
  (≈35 tok/s prefill on the GPU). Cached prefixes make every later turn ~1 s.
- **A turn with one tool call is ~55 s**; the model answers correctly and stays
  on task, but it is a 1.7B 2-bit model — keep to one or two steps.
- WebGPU is used when the adapter has `shader-f16`, else the CPU path at a quarter
  of the speed. `n_gpu_layers`, `n_batch` and flash-attention were benched too:
  batch size and FA make no difference here, the bottleneck is shader throughput.

The guest's TCP stack resets a connection whose peer goes ~31 s without sending
(it retransmits and gives up), which is exactly what a prefill looks like. The
engine therefore writes an SSE comment (`: keepalive`) every 5 s; the client skips
it and the socket stays open.

LFM3 thinks before it answers by default. Through a template flag
(`chat_template_kwargs.enable_thinking = false`, set in `local-llm.mjs`) that is
turned off: with thinking on, the model spent the entire token budget in
`reasoning_content` and never called a tool.

`npm run test:local` serves `dist/` with the COOP/COEP headers the kernel needs (8792)
and drives the whole path — download, cache, boot, one turn, cached reload — with a
profile of its own. The first run downloads 750 MB; pass `PROFILE=…` to reuse one.

```bash
npm run test:local          # first run downloads the 750 MB model
PROFILE=/tmp/bayang-local npm run test:local
```

## Connecting OpenRouter

The settings dialog offers **Connect OpenRouter**: a PKCE OAuth flow with no client
secret (there is no server to keep one on) and no key to copy.

1. The page generates a `code_verifier`, keeps it in `sessionStorage`, and sends
   `base64url(SHA-256(verifier))` to `https://openrouter.ai/auth` along with a
   callback to this page. It also prefills `key_label=bayang`, `limit=0.01` and
   `expiration=7-days`, so the key the person gets is capped at one cent and dies
   after a week — free models need no credit, so the cap never gets in the way.
2. Back on `/?code=…`, the code is stripped from the URL, checked against the
   `state` sent out, and exchanged at `POST /api/v1/auth/keys`. The key lands in
   `bayang.settings` exactly where a pasted one does, and the dialog shows what it
   is (`$0.01 of $0.01 left · expires 2026-12-12 · N free requests left today`)
   from `GET /api/v1/key`.
3. **Headless fallback:** "On a browser where the redirect cannot come back?" omits
   `callback_url`, which makes OpenRouter show the code on screen; paste that. This
   covers a copy served from a host that mangles the query, and `state` is not
   returned in that mode.

`limit` is `0.01` and not `0` on purpose: OpenRouter documents it as "a positive
amount", and an invalid value silently falls back to the form's default — *no cap
at all*.

**What this does not fix:** the key is still in `localStorage`, which OpenRouter's
docs advise against. A static page has nowhere better to put it; the gains are a
single click, a labelled and capped key, and an expiry that a hand-pasted key
usually lacks. Anything on the origin can read it, so do not host this page beside
untrusted apps.

## Environment variables (Settings → Environment)

A machine can carry variables of its own for the agent's shell — an API token,
`GIT_AUTHOR_NAME`, a proxy URL. They are handed to the `kelir run` spawn inside
the guest, so the agent's own `bash` calls read them, and they apply from the
**next message** with no restart. Each machine has its own list
(`bayang.env.<machineId>`); a new machine starts empty and Export home does not
carry them.

Refused rather than silently ignored: a name that is not a POSIX identifier, the
variables the page sets itself (`HOME`, `PATH`, `PWD`, `SHELL`, `TERM`, `USER`,
`LOGNAME`, `OPENROUTER_API_KEY`), and kelir's own `KELIR_*` — those decide how
the guest talks to the provider, so a person's copy would be overwritten anyway.

They are a browser setting, not a sandbox: the value is in `localStorage` and the
agent can `echo` it, so give the agent a token scoped to what it should do.

## The guest prompt and its docs (`image/`)

The agent's base prompt is `~/.config/kelir/prompt.md` in the guest: kelir's own
`src/prompt.md` (copy it to `image/prompt.md` when kelir's changes) plus a short
"This machine" block written by `bake.sh` — only the critical facts and a table of
contents. Everything else lives in `image/docs/*.md`, baked to
`/usr/share/bayang/docs/` (read-only, always current with the image) for the agent to
read when a task needs it: machine, python, network, machines, storage, environment,
models, apps, source. Add a topic = add a file and a TOC line in `bake.sh`.

- The block carries a marker (`bayang-prompt N`). `setupGuest` replaces a disk's prompt
  that lacks the current N with the baked one (old file kept as `prompt.md.bak`); bump N
  in `bake.sh` and `setupGuest` together when the block changes for already-seeded disks.
- pip has no venv: `bake.sh` removes the PEP 668 marker and writes `/etc/pip.conf` with
  `user = true`, so `pip install x` lands in `~/.local` (on PATH, on the data disk;
  `/` is read-only and the agent is uid 1000).
- `node test/probe-guest.mjs '<sh snippet>'` boots the served build and runs a snippet in a
  fresh guest: the quick way to check what the image really contains.

## About (Settings → About)

A read-only tab that says what bayang is and where it came from, with links to
this repo ([`adhikasp/bayang`](https://github.com/adhikasp/bayang)), the agent
that runs in the guest ([`adhikasp/kelir`](https://github.com/adhikasp/kelir))
and the post that explains the idea ([*Bayang: a discardable agent runtime in
your browser*](https://adhikasp.id/posts/bayang-discardable-agent-runtime-in-your-browser/)).
Nothing there is saved, so the tab hides Save & restart.

## The empty state's starter prompts

The four chips over the composer (`#suggest` in `index.html`, one `<button data-prompt>`
per prompt) are the whole first impression: a first-time visitor on the free trial sees
exactly these, because the `.needs-net` pair (Fetch a web page, Clone a repo) is hidden
whenever the network mode is Direct (`body[data-net="fetch"]` — which the free trial,
the on-device model and an OpenRouter key all are). The order puts the two app-building
prompts first on purpose: "make me an app" is the thing bayang does that a chat window
does not, and a calculator and a notes app are small enough to arrive in one turn.

Write each one as an ordinary sentence a person would say, but keep the constraints that
the free tier needs, because these prompts are judged on the free models too (shared
relay, `max_tokens` 4096, a small model on a ~1.7k-token system prompt):

- **name the size**: "keep the page small, under ~80 lines, in one file" — a 10 KB page
  does not fit in one `edit` call and arrives truncated (`edit: missing path`);
- **name the destination** when it matters (`~/apps/notes/index.html`), so the file lands
  in the Apps list instead of beside it;
- **do not say "read apps.md first"**: that `cat`s a 9 KB doc into the context and costs
  the small model the turn. The prompt block already points at the file; the agent reads
  it when the task needs it;
- **say what proves it works**: "list the notes with their dates", "still there when I
  close the tab" — the agent then exercises that path itself.

`test/starter-prompts.mjs` is the acceptance test: it runs each chip on the deployed site
through the free trial, opens what the agent wrote from the Apps view and exercises it
(calculator: `7 × 8 = 56`; notes: a note lands as a file and is still listed after a page
reload). It is a real-turn test, so it needs the relay or a key.

## Conversation list: desktop sidebar, phone drawer

At ≥761px (the settings breakpoint) the conversation list is a 280px sidebar
in the `.shell` layout row under the header (`index.html`): open by default,
no scrim, and switching or starting a chat never closes it. ☰ collapses it
to 0px (`body.side-closed`, persisted in `localStorage["bayang.sidebar"]`,
applied by an inline script in `index.html` before first paint); while
collapsed, ☰ carries a badge counting running (non-active) and done-unread
chats. Below 761px it is the original slide-over drawer: scrim, swipe in/out,
closes on pick or Escape. `setDrawer` / `isDrawerOpen` in `app.mjs` speak both
forms (`desktopMq`); rows paint live from the `turns` map (pulsing dot +
"working") and `attnConvos` (a Map, convoId → turn failed: steady green/red
dot + bold "done"/"failed" until the chat is opened). Covered by
`test/e2e-sidebar.mjs`.

The sidebar stays visible in **every** view, Settings and Apps included: those
take the place of the transcript beside it, not of the sidebar. On a phone the
overlay drawer is the one that closes when a destination opens, so you land on
the view rather than on a drawer; ☰ stays reachable there (it is how you get
back to the list), and opening a drawer destination highlights it.

### Sidebar destinations: the registry (`NAV` in `src/app.mjs`)

The sidebar is the home of every feature entry point — New chat, then the
`NAV` registry, then the conversations, with the footer group under the list.
The buttons are **rendered from that array**, not written in `index.html`, so
to add a sidebar feature (or move one there) you add **one entry** and change
nothing else: no markup, no CSS, no header button.

```js
{ id: "apps-btn",          // DOM id *and* the destination key (tests use it)
  label: "Apps", icon: "apps",   // the sprite name, #i-apps (src/ui/icon.ts)
  title: "Apps: pages kelir wrote for this machine",
  controls: "apps",        // aria-controls; omit if the entry is not a view
  section: "footer",       // group: "main" (default, under New chat) or footer
  needsBoot: true,         // disabled until the guest is up (app.mjs paints it)
  isOpen: () => isAppsOpen(),     // what the drawer highlights
  open: () => openApps(),         // open it (the entry's own guard is its own)
  close: () => closeApps(),       // leave it; omit to make it non-closable
  closable: () => !required,      // optional: may others/escape close it now
}
```

`paintNav()` (called once at startup) renders both groups with `navMarkup`
from `src/ui/nav.ts` and installs one delegated click listener; `syncNav()`
re-paints `aria-current`/`aria-expanded`/`disabled` from the entries, and every
open/close path (`openSettings`, `closeSettings`, `openApps`, `closeApps`,
`switchConvo`, `newConvo`) calls it. The invariants the paint keeps: at most one
destination is open (opening one closes the others; Settings forced open by the
first run or the local-network grant is not closable and wins), the active one
is highlighted, `needsBoot` entries are disabled before boot, and picking a
chat or New chat leaves the destination view. `src/ui/nav.ts` is pure and
unit-tested (`src/ui/nav.test.ts`); `NAV` itself holds the handlers and is
checked by `test/e2e-sidebar.mjs` and `test/apps.mjs`.

Kelir spills any event Payload over 10 KB to `<session>/blobs/<seq>-<field>`
in the guest and puts a `{spilled, path, bytes, preview}` ref in the NDJSON
instead of the text. `resolveEventBlobs` in `app.mjs` reads those blobs back
(in event order, before `reduce()`) for assistant/user text, `final_text`,
call results and tool args/input; unresolved refs fall back to the preview
in `chat/events.ts`. Without this, long answers render as `[object Object]`.

## Apps (`~/apps`, the Apps button)

A kelir-written page becomes an app by being one directory, `~/apps/<slug>/`, with an
`index.html` (one file, everything inline) and an optional `manifest.json {name, description}`.
Apps live on the machine's data disk, so each machine has its own and Export home carries them.

The **Apps** entry in the sidebar (enabled once the guest is up) opens a full page in the
chat's place: a list scanned from the disk, and a viewer that transplants the app's HTML into
the bayang page itself — **no iframe and no server** (accepted risk: an app is trusted, like a
script in this repo). On open, `window.bayang` is installed before any app script runs:

| call | what it is |
|---|---|
| `bayang.run(cmd, opts?)` | one `sh -lc` in the guest → `{code, stdout, stderr}` |
| `bayang.exec(file, args, opts?)` | one program, no shell → same shape |
| `bayang.read/readBytes/write/list` | files, guarded to `/home/user` |
| `bayang.onCleanup(fn)` | runs, in reverse, when the app closes or reloads |

Every call is one `kernel.exec` (rides vsock, so it works in every network mode) with a deadline
(`AbortSignal.timeout`, 30 s default, 120 s max — `timeout` alone does not bound a process, see
#2), an output cap (2 MiB default, rejects with a readable message), and `env: {HOME}` only —
never `OPENROUTER_API_KEY` or a machine's Settings → Environment variables. Each call appends a
line to the viewer's log (`<what ran> · exit <n> · <ms>`), so bridge use is auditable outside the
chat transcript. A `write()` schedules the same coalesced `kernel.sync()` a turn end uses.

Conventions an app must follow (they are in the guest docs too, `image/docs/apps.md`): scope CSS
under `.app-<slug>`, prefix ids/classes, prefer `<script type="module">`, register every listener
and interval with `bayang.onCleanup`, and remember each call is a **fresh shell** — no `cd`, no
`export`, no background state; put multi-line work in a file next to `index.html` and run it.

Tests: `test/apps.mjs` (view, offline), `test/apps-bridge.mjs` (bridge + failure modes, offline),
`test/apps-embed.mjs` (embeds in a reply, offline), `test/apps-dogfood.mjs` (the three dogfood apps
in the real guest), `test/apps-prompt.mjs` (the prompt marker in a real guest, no turn),
`test/apps-author.mjs` (a real turn: kelir is asked for an app and what it wrote is opened and
checked) and `test/starter-prompts.mjs` (a real turn for each starter prompt on the empty state,
opened from the Apps view and exercised: the calculator must compute, a note must land as a file
and survive a reload). `test/apps-mock.mjs` is the guest stub, `test/apps-dogfood-apps.mjs` holds the three
apps' HTML so the offline and real-guest drivers seed byte-identical files, and
`test/apps-embed-shots.mjs` is the design review (two live embeds, desktop + phone, dark + light).

The agent learns the convention from the image, not from this file: `image/docs/apps.md` is the
how-to (baked to `/usr/share/bayang/docs/`) and the prompt block names it in its TOC. Change the
bridge API and that doc has to change with it — `test/apps-author.mjs` is what fails when the two
drift.

## An app embedded in a reply (live, in the chat)

A reply can run an app **inside its own message** — live and usable, not a card and not a link
to the Apps page. Three spellings, all ordinary markdown:

````markdown
![](app:system-info)          <!-- an app on the disk, image style -->
```app system-info             <!-- the same app, fence style -->
```

```html-app                    <!-- an app that is not saved yet: this fence IS its index.html -->
<!doctype html> …
```
````

`src/apps/embed.ts` is the DOM-free half: `parseAppHref`, `fenceKind`, `isClosedFence`,
`markerHtml`, and `planEmbeds` (which markers may mount, given a `limit` and an `inlineHtml`
lookup), plus `frameHtml` / `noticeHtml` / `failureHtml`, the three boxes a person sees. `EMBED_MAX`
is 4 live mounts per conversation view; a fifth becomes one line with **Open in Apps**.
`embedRoom(mounted, reserved)` is how a pass gets its `limit`, and it is the only subtle part: a
mount reads its app from the guest (an await), so a pass cannot just read the count and hand out
slots. It claims `plan.live.length` slots synchronously in `view.embedsReserved` before the first
await and returns each in a `finally`. Without that, two bodies mounting in one tick — two steps
of a turn, a replay racing a live bubble — each saw the full cap and started eight apps instead
of four (found by hand, now a check in `test/apps-embed.mjs`).

The path is split across three modules on purpose:

- **`src/chat/markdown.ts` stays pure and sanitised.** Its renderer emits an *inert* marker for
  the three spellings (a bare element with the slug), never the app's HTML; DOMPurify runs over
  it like anything else; a post-sanitise pass removes any marker that lacks this render's random
  nonce, so model HTML cannot mint one. The inline kind's body never enters the DOM at all — it
  is kept in a module `Map` keyed by nonce + id, and `embedInfo(el)` is how the mount pass gets
  it back (the bubble is written with `innerHTML`, so a `WeakMap` by element would be lost).
- **`src/app.mjs` mounts.** `upgradeEmbeds(root, view)` runs *after the bubble is in the
  document* (in `addMessage`, last) because a mount awaits a guest read; it claims each marker
  (`data-app-state`), reads `~/apps/<slug>/index.html` (+ manifest) or takes the fence body,
  builds a bridge, and calls the existing `mountApp` with `root` = the frame's body instead of
  `#app-root`. A failed read or a bad slug becomes a visible box in place, never blank.
- **`src/apps/loader.ts`** needed two options for this: `root` was already a parameter, and
  `mountId` + `binding` are new. See below.

### One bridge per mount, and which `bayang` a script sees

Several embeds and the Apps viewer must coexist, so `window.bayang` cannot be *the* bridge any
more. Each mount gets its own `createBridge(...)`; `app.mjs` installs `window.bayang` as an
**accessor** that answers with the viewer's bridge while the viewer has an app open, and with the
first live embed's otherwise (`currentBridge`/`syncBayangGlobal`). The app's *own* scripts get the
guaranteed binding from `loader.ts`:

- **module**: `const bayang = globalThis.__bayangMounts.get("<mountId>")` is injected in front
  of the module's statements (after its leading comments and `import` declarations, which hoist
  anyway). A bare `bayang-mount:` specifier would need an import map and the app is a blob URL,
  so a registry lookup it is. It is a real module-scope lexical binding and wins over
  `window.bayang` at the module's top level.
- **classic**: the body is wrapped in `(function (bayang) { … })(registry.get(id))`, so `bayang`
  at the top level is a parameter, not a global.

`mountRegistry()` is that map; `destroy()` removes the entry. **Limits**, documented in
`image/docs/apps.md`: something that never says `bayang` (a bare `run(…)` or an explicit
`window.bayang`) reads the global, which belongs to whichever app the accessor picked, and a
callback that runs *after* teardown (a `setTimeout` nobody registered) reads that same global,
by then another app's or nobody's. Not in this PR, worth following up: unified bridges, a
one-shot sandbox per embed, an embed-only bridge that exposes no `dir`.

### Lifecycle, streaming, and the cost of a replay

- **Mount on render, tear down on leave.** A view keeps its devices' refs in `view.embeds`
  (`Map<mountId, {bridge, mounted, el}>`). `clearEmbeds(view)` runs the app's cleanups in
  reverse, destroys the wrapper and its tagged `<style>` tags, drops the registry entry, and
  empties the frame's body (the frame stays, so the bubble does not reflow under the reader).
  Called by `resetView` (a replay), `dropView` (a finished view going away), `deleteConvo`, and
  **explicitly by `switchConvo`/`newConvo` for the view being left** — a running turn's view is
  kept while hidden, and its apps would otherwise keep running in a chat nobody is looking at.
  `showConvo`'s `else` branch calls `remountEmbeds(view)` for that kept case, so coming back
  mounts them again instead of showing empty boxes.
- **Streaming never mounts early.** A bubble's text is always a whole step's, and a fence that is
  still open — the shape a streamed reply has — is rendered as *code* by markdown.ts
  (`isClosedFence`), so it produces no marker at all. There is no "wait for turn end" flag.
- **A replay mounts again, and that is the point.** Re-opening a chat re-renders its markdown, so
  its embeds start again; the cap keeps a long transcript from starting forty processes. A
  person can share or import a home directory whose events carry an embed — that is the same
  accepted risk as the Apps viewer (an app is trusted code, no iframe, no sandbox), and it means
  *a prompt-injected transcript runs script when it is opened*. Docs say so. There is
  deliberately **no kill switch**: an app is a script in this repo, and the honest control is
  not opening a home you do not trust.

## Serve

```bash
python3 -m http.server 8791 --directory dist     # or: npm run serve
```

Any static server works, with two accommodations built into the page:

- **No `Range` support** (python's server): the page downloads the 29 MB image once and
  hands the kernel a `blob:` URL. nginx/Caddy serve it lazily with Range.
- **No COOP/COEP headers** (python, GitHub Pages): a service worker (`sw.js`) adds them and the
  page reloads once. This needs HTTPS or `localhost`; over plain `http://<lan-ip>` the kernel runs
  without cross-origin isolation (one CPU) and OPFS is unavailable, so use HTTPS.

The worker registers on every host, because it also carries the Android share target and the
notification click handler; where the server already sends the headers it simply passes responses
through and no reload happens.

## Tests

Four layers, cheapest first. None of the offline layers needs a key or the network.

```bash
npm test                                  # vitest: the pure modules (events, markdown, convos, machines)
npx tsc --noEmit && npm run lint          # types, then biome
npx playwright test                       # smoke: boots with no key, renders a transcript, isolates itself
APP_URL=http://127.0.0.1:8791/ node test/e2e.mjs   # boot + one real agent turn (needs OPENROUTER_API_KEY)
```

The `test/*.mjs` drivers (playwright-core, headless Chromium) cover the rest, and each
opens its own topic. They need `OPENROUTER_API_KEY` (env or `.env`; copy `.env.example`)
and spend a turn each — except the ones marked offline, which stub the guest.

```bash
APP_URL=… node test/e2e-extra.mjs      # key dialog, persistence across reload, main-thread stalls
APP_URL=… npm run test:mobile          # 320 / 390 / 412 px, keyboard shrink
APP_URL=… npm run test:ui              # transcript ordering, collapsed calls, markdown
APP_URL=… npm run test:pwa             # manifest/SW/share/export/import/drops, no model turn
APP_URL=… node test/xss.mjs            # model output cannot execute markup (fails on the old build)
APP_URL=… node test/pin-check.mjs      # offline: which session/provider/argv a turn asks for
APP_URL=… node test/pin-e2e.mjs        # offline: a chat pinned to another provider is not resumed
APP_URL=… node test/pin-two.mjs        # offline: the second turn resumes the same session in place
APP_URL=… node test/env-vars.mjs       # offline: Settings → Environment rows reach the spawn, per machine
APP_URL=… node test/live-shots.mjs     # mid-turn and end-of-turn screenshots from a real turn
APP_URL=… node test/shots.mjs <label>  # design review: boot, empty, chat, settings × desktop/mobile
APP_URL=… node test/nav-shots.mjs      # the sidebar in every view: chat, Apps list, an open app, Settings × 1280/412/390/320 (OUT=dir, default /tmp/nav-shots)
APP_URL=… node test/e2e-sidebar.mjs   # desktop persistent sidebar (collapse/persist, live running→done-unread rows) + phone drawer regression, stubbed spawns
APP_URL=… node test/apps.mjs          # offline: Apps view — list/open/teardown, a turn finishing while open, rescan, 320/390/412 px
APP_URL=… node test/apps-bridge.mjs   # offline: window.bayang round-trips, onCleanup, timeout/over-cap, path guard
APP_URL=… node test/apps-embed.mjs    # offline: an app embedded in a reply — per-mount bridge, teardown, cap, failure box, 320/390/412 px
APP_URL=… node test/apps-embed-shots.mjs  # design review: two live embeds × desktop/phone × dark/light (OUT=dir, default /tmp/embed-shots)
APP_URL=… node test/apps-dogfood.mjs  # real guest: system-info, file-browser, python-data apps end to end
APP_URL=… node test/apps-prompt.mjs   # real guest: the prompt marker upgrades an old disk, keeps a customised one
APP_URL=… node test/apps-author.mjs   # real turn: ask kelir for an app, then open what it wrote
APP_URL=… node test/starter-prompts.mjs  # real turn per starter prompt, then exercise the app (free relay: a first-time visitor)
```

`test/nav-helpers.mjs` holds the two things a driver needs now that destinations live in the
drawer: `openDrawer(page)` (phone overlay) and `clickDest(page, id)` (open the overlay if the
width has one, then click the entry — a no-op on desktop, where the sidebar is always there).

`test/mock-turn.mjs` is the shared stub those offline drivers use: it replaces
`kernel.spawn`, records the argv and env the page would hand the guest, and answers with
a scripted `kelir run --json` stream. That is what makes a turn assertable without a key.

`npm run test:local` is separate: it serves `dist/` with the COOP/COEP headers the kernel
needs (8792) and drives the on-device model path — download, cache, boot, one turn, cached
reload. The first run downloads 750 MB; pass `PROFILE=…` to reuse one.

## Layout

```
index.html             markup: header, shell (conversation sidebar/drawer + pane: hero, chat, composer, settings, apps), SVG sprite
src/app.mjs            the page: settings, kernel boot, wiring the modules below to the DOM
src/chat/events.ts     kelir's NDJSON → actions (the pure reducer; a replay and a live turn share it)
src/chat/markdown.ts   marked + DOMPurify + speed-highlight: model text → safe DOM
src/chat/convos.ts     the conversation list: ids, order, per-machine storage
src/machines/model.ts  machine records and the migration from the pre-machines layout
src/machines/env.ts    per-machine environment variables: names checked, list sanitized
src/kernel/vm.ts       loads the unkernel SDK from dist/vm at runtime
src/net-fetch.mjs      the fetch()-based NetBackend
src/local-llm.mjs      wllama in the tab, served to the guest at http://local.llm/v1
src/ui/icon.ts         the SVG sprite lookup
src/ui/nav.ts          a drawer destination as data → the nav's markup (pure, unit-tested)
src/style/style.css    the design system: tokens, dark/light, motion, components
public/sw.js           service worker: cross-origin isolation + the share target + notifications
public/manifest.json   installability, icons, the Android share target
public/icons/          app icons (192/512, maskable, apple-touch)
image/                 Dockerfile + bake.sh + prompt.md + docs/: the guest image, its prompt and reference docs
scripts/build-image.mjs  the image bake (slow, Docker) → vendor/image.erofs
scripts/vendor.mjs       copies the runtime assets into dist/ after a Vite build
scripts/deploy.mjs       rsync dist/ (+ .br/.gz sidecars) to gatotkaca
src/apps/model.ts        an app's scan/parse/validate: AppInfo, SCAN_CMD, parseScan, sanitizeManifest
src/apps/embed.ts        an app embedded in a reply: the marker, the mount plan, the frame/failure/notice boxes
src/apps/loader.ts       app HTML → DOM: planApp (what goes where), mountApp, tagged teardown, the per-mount bayang binding
src/apps/bridge.ts       window.bayang: run/exec/read/write/list over one kernel.exec each
tests/smoke.spec.ts      the Playwright suite CI can run: no key, no model turn
test/                    the by-hand drivers, and mock-turn.mjs (the offline turn stub)
test/oauth-mock.mjs      a stand-in openrouter.ai that serves dist/ and checks PKCE for real
```

Modules under `src/` are split by the decision they make, not by the DOM they touch:
the pure ones take plain data and return actions, so they are unit-testable in node, and
`app.mjs` only applies the actions. `docs/architecture-plan.md` records why.
