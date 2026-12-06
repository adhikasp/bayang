<div align="center">

# bayang

**A full AI agent that lives in a browser tab.**<br>
Its own Linux machine, its own disk, a shell it can actually use. Nothing to install and no server behind it.

[**Try it → bayang.adhikasp.id**](https://bayang.adhikasp.id) · [How it works](#how-it-works) · [Run it yourself](#run-it-yourself)

<img src="docs/img/hero.png" alt="bayang's start screen: a Linux 7.3 aarch64 machine with 2 GB RAM, ready for a prompt" width="860">

</div>

Ask for something and the agent plans it, runs bash, reads and writes files, and fixes its own
mistakes. It does all of that on a real Linux kernel compiled to WebAssembly, running inside your
tab. Close the tab and the machine sleeps. Come back tomorrow and `/home/user` is still there.

bayang is the [kelir](https://github.com/adhikasp/kelir) agent harness on top of
[unkernel](https://unkernel.dev) (Linux in wasm), wrapped in a chat UI. The whole thing is a folder of
static files.

## Why you might want it

- **A sandbox you can hand to an agent.** It can `rm -rf /` and the worst case is a reset button in Settings.
  The guest sees your tab and nothing else. By default it can reach OpenRouter and no other host.
- **Zero setup.** Open the link, press *Connect OpenRouter* and you are talking to an agent on a free
  model. The key it mints is capped at one cent and expires in a week.
- **Keyless and offline.** Pick *On-device* and a 1.7B model downloads once (750 MB), then runs in the
  tab on WebGPU. No account, no network, no one else's server.
- **Your phone is a first-class client.** Install it as a PWA, share a web page or a file from Android
  straight into a chat, and the screen stays awake while the agent works.
- **Many machines.** Keep a scratch box, a project box and a throwaway one, each with its own disk,
  RAM, CPUs, model and chat history.
- **Easy to host or fork.** `npm run build` writes `dist/`. Put it on nginx, Caddy, GitHub Pages or
  `python3 -m http.server`.

## Things to ask it

| Prompt | What happens |
|---|---|
| *"What machine am I running on? Show me the kernel, CPU and memory."* | `uname`, `free`, `/proc/cpuinfo`: a Linux 7.3 aarch64 guest with 2 GB of RAM. |
| *"Write a Python script that prints the first 100 primes, run it, then time it."* | CPython 3.14 is in the image, so it writes the file, runs it and reports. |
| *"Clone github.com/adhikasp/bayang and tell me how its tests are laid out."* | `git clone`, then reading the tree. The guest needs a [Wisp mode](#network-modes-settings--network) to reach GitHub. |
| *"Benchmark this machine."* | See how fast Linux in wasm really is. |
| *"Tour the filesystem and tell me what is installed."* | Mounts, disk usage and the baked-in toolbox: bash, git, curl, python. |

<p align="center">
  <img src="docs/img/mobile-chat.png" alt="bayang on a phone: the agent runs uname, free and cpuinfo and shows the output in an expandable tool call" width="300">
</p>

## How it works

```mermaid
flowchart LR
  you([You]) -->|message| ui[Chat UI<br/>app.mjs]
  subgraph tab [Your browser tab]
    ui -->|"kelir run --json"| vm
    subgraph vm [unkernel · Linux 7.3 in wasm]
      kelir[kelir agent] --> tools[bash · git · curl · python]
      tools --> disk[("/home/user")]
    end
    vm -->|"HTTP to openrouter.ai"| net[Net backend<br/>net-fetch.mjs]
    vm -->|"HTTP to local.llm"| llm[wllama + WebGPU<br/>on-device model]
    disk -.->|sync| store[("IndexedDB / OPFS")]
  end
  net -->|"fetch()"| or[OpenRouter]
  ui -.->|renders events| you
```

One turn, step by step:

1. You send a message. The page spawns `kelir run --json` **inside the guest**.
2. kelir calls a model over plain HTTP. The guest's network is a JavaScript object, so the page
   catches the request and either replays it with `fetch()` to OpenRouter or hands it to the
   on-device model. A [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) proxy
   gives the guest the whole internet.
3. The model asks for a tool. kelir runs it in the guest: a shell command, a file edit, a `git clone`.
4. kelir writes every step as an NDJSON event. The page renders that stream as the chat, and the same
   renderer replays it when you reload.
5. The guest disk is written back to IndexedDB (or OPFS), so the next visit picks up where this one stopped.

The guest runs a stock Alpine userland, with a baked image that adds `bash git curl python3` and the `kelir` binary.
Your key lives in `localStorage` and goes to OpenRouter and nowhere else.

## Run it yourself

```bash
git clone https://github.com/adhikasp/bayang && cd bayang
npm install
npm run image      # bake the guest image (needs Docker, run once)
npm run build      # → dist/
npm run serve      # http://127.0.0.1:8791
```

The image bake needs a static aarch64 `kelir`; see [Getting a kelir binary](#getting-a-kelir-binary).
After that the app rebuilds in under a second (`npm run dev` for watch mode).

---

The rest of this file is reference: network modes, the on-device model, OAuth, hosting, tests and layout.

## Network modes (Settings → Network)

| Mode | What the guest can reach | How |
|---|---|---|
| **Direct (fetch)**, default | OpenRouter only | `src/net-fetch.mjs`: a custom unkernel `NetBackend`. The guest speaks plain HTTP to `openrouter.ai` (`KELIR_BASE_URL=http://openrouter.ai/api/v1`); the backend parses that request (POST bodies, chunked uploads), replays it with the page's `fetch()` and streams the response back (SSE works). No proxy, no third party. The kernel runs on the page's thread with an IndexedDB disk, because a worker can only build network *specs*, not objects. |
| **Custom Wisp URL** | the whole internet | any [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) server you run. |
| **On this machine** | the whole internet | the same Wisp, run by you: `npx -y @mercuryworkshop/wisp-js@0.5.4 -L NONE` listens on `127.0.0.1:5001`. Chrome/Chromium only (Firefox and Safari block a public page from reaching loopback). |

There is deliberately no preset for MercuryWorkshop's public demo Wisp server (it asks not to be used by public-facing sites). unkernel's own `wss://wisp.unkernel.dev:6680/` is origin-allowlisted (404 to anyone
else); to use it, ask its author to allowlist your origin.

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
   `bash git curl python3` (aarch64) with apk, drops `kelir` into `/usr/local/bin`, and repacks
   a zstd erofs labelled `kwroot` → `vendor/image.erofs` (~29 MB). Re-baked only when
   an input changes; `FORCE=1` redoes it, `IMAGE_PACKAGES="bash git curl python3 jq"` adds packages.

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

## About (Settings → About)

A read-only tab that says what bayang is and where it came from, with links to
this repo ([`adhikasp/bayang`](https://github.com/adhikasp/bayang)), the agent
that runs in the guest ([`adhikasp/kelir`](https://github.com/adhikasp/kelir))
and the post that explains the idea ([*Bayang: a discardable agent runtime in
your browser*](https://adhikasp.id/posts/bayang-discardable-agent-runtime-in-your-browser/)).
Nothing there is saved, so the tab hides Save & restart.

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

## Install, share, and the phone

The page is a PWA: `manifest.json` + `sw.js` make it installable and give
Chrome on Android a share target. Installed or not, it also gets:

- **Share into a chat.** Sharing a page or a file from Android lands in a draft:
  `sw.js` stores the multipart POST at `/share` in IndexedDB and redirects to
  `/?share=<id>`; after boot the page turns it into a message, saves any files to
  `~/uploads/` and leaves their paths in the text.
- **The screen stays awake during a turn** (Screen Wake Lock), released at the end
  and re-taken when the tab comes back. A 55 s on-device turn outlives a phone's
  screen timeout otherwise.
- **A notification and a badge when a turn ends in a background tab.** Permission
  is asked once, from the first send. Android only shows it for the installed app.
- **Paste, drop or dictate.** Pasting an image (or dropping any file) on the
  composer writes it into the guest and appends `[attached: /home/user/uploads/…]`
  to the message. The mic button appends Web Speech dictation where the browser
  has it (Chrome).
- **Storage that survives pressure.** Settings → Machine shows usage from
  `navigator.storage.estimate()` and a *Keep my disks* button (`persist()`, also
  requested quietly on the first send). **Export home** downloads `/home/user` as
  a `.tar.gz`; **Import home** extracts one back into the active machine.

Conversation switches and New chat cross-fade through the View Transitions API,
and fall back to an instant swap under `prefers-reduced-motion`.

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
```

`test/mock-turn.mjs` is the shared stub those offline drivers use: it replaces
`kernel.spawn`, records the argv and env the page would hand the guest, and answers with
a scripted `kelir run --json` stream. That is what makes a turn assertable without a key.

`npm run test:local` is separate: it serves `dist/` with the COOP/COEP headers the kernel
needs (8792) and drives the on-device model path — download, cache, boot, one turn, cached
reload. The first run downloads 750 MB; pass `PROFILE=…` to reuse one.

## Layout

```
index.html             markup: header, hero + suggestions, composer, settings dialog, SVG sprite
src/app.mjs            the page: settings, kernel boot, wiring the modules below to the DOM
src/chat/events.ts     kelir's NDJSON → actions (the pure reducer; a replay and a live turn share it)
src/chat/markdown.ts   marked + DOMPurify + speed-highlight: model text → safe DOM
src/chat/convos.ts     the chat drawer: ids, order, per-machine storage
src/machines/model.ts  machine records and the migration from the pre-machines layout
src/machines/env.ts    per-machine environment variables: names checked, list sanitized
src/kernel/vm.ts       loads the unkernel SDK from dist/vm at runtime
src/net-fetch.mjs      the fetch()-based NetBackend
src/local-llm.mjs      wllama in the tab, served to the guest at http://local.llm/v1
src/ui/icon.ts         the SVG sprite lookup
src/style/style.css    the design system: tokens, dark/light, motion, components
public/sw.js           service worker: cross-origin isolation + the share target + notifications
public/manifest.json   installability, icons, the Android share target
public/icons/          app icons (192/512, maskable, apple-touch)
image/                 Dockerfile + bake.sh: the guest image
scripts/build-image.mjs  the image bake (slow, Docker) → vendor/image.erofs
scripts/vendor.mjs       copies the runtime assets into dist/ after a Vite build
scripts/deploy.mjs       rsync dist/ (+ .br/.gz sidecars) to gatotkaca
tests/smoke.spec.ts      the Playwright suite CI can run: no key, no model turn
test/                    the by-hand drivers, and mock-turn.mjs (the offline turn stub)
test/oauth-mock.mjs      a stand-in openrouter.ai that serves dist/ and checks PKCE for real
```

Modules under `src/` are split by the decision they make, not by the DOM they touch:
the pure ones take plain data and return actions, so they are unit-testable in node, and
`app.mjs` only applies the actions. `docs/architecture-plan.md` records why.

## Notes and limits

- **Direct mode reaches OpenRouter only.** `git clone`, `curl https://…` and `apk add` fail with "could not resolve host". Use a Wisp mode for those, or add CORS-friendly hosts to `FETCH_HOSTS` in `src/app.mjs` (plain-HTTP requests to them get replayed over `fetch()`, GET and POST).
- **Free models are flaky**: `:free` models often answer 429; the picker lists them anyway and a failed turn says so.
- **Your key is in the page.** Anything running on the same origin (including the guest's code, which is yours) can read `localStorage`. Do not host this page next to untrusted apps.
- **One tab, one VM.** Another tab boots its own kernel; direct mode's IndexedDB disk is single-tab.
- **Mobile**: iOS Safari is untested through the boot path; Chrome on Android works.
- Licences: unkernel is MIT + GPL-2.0-only (its Alpine image), kelir MIT.
