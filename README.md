# unkernel-kelir

A real Linux box, in a browser tab, running the [kelir](https://github.com/adhikasp/kelir)
agent harness **inside the guest**. You type into a chat; the agent answers, runs
bash, edits files, installs packages — all inside a wasm Linux VM on your own
machine. The disk lives in OPFS, so it survives reloads.

Nothing of the agent runs on the server. The Node process only serves files,
hands the page its config, and proxies the guest's TCP.

```
browser tab
├─ unkernel (wasm) ── Alpine Linux ── kelir ── tools ── bash, git, curl, apk
│                                   └── OpenRouter (LLM calls)
├─ OPFS disk ──────── /home/user survives reloads
└─ Wisp WebSocket ─── guest TCP ──► server ──► internet
```

## How it works

| Piece | What it does |
|---|---|
| `server.mjs` | Static files (`/`, `/sdk/` unkernel dist, `/assets/` the guest binaries) with COOP/COEP/CORP for cross-origin isolation; `GET /api/config` returns the OpenRouter key, a default model and the list of free tool-capable models; `GET /api/health`; `/wisp/` is the WebSocket the guest's TCP rides on, restricted to same-origin. |
| `public/index.html` | Chat UI (header, model picker, transcript, composer). Mobile-first: the composer is pinned to `visualViewport` so the on-screen keyboard can't push it off. |
| `public/app.mjs` | Boots the kernel (`createKernel({ worker: true, distro, memoryMiB: 2048, disks: [opfs], net: wisp })`), provisions the guest once (`apk add bash git curl`, install kelir into `~/.local/bin`), then for each message runs `kelir run --json …` inside the VM and renders its NDJSON event log: agent text, then each tool call as a collapsed one-line row, in the order they happened. |
| `public/assets/alpine.erofs` | Alpine image from the unkernel release. |
| `public/assets/kelir` | Static **aarch64** kelir binary (the wasm guest is ARM64). |

The agent's state is real state: files it writes persist in the OPFS disk, so a
follow-up message can `cat` what the previous one wrote. "reset disk" wipes it.

## Requirements

- Node ≥ 20 (tested on 26).
- A browser with `SharedArrayBuffer` (Chrome/Edge/Firefox with cross-origin
  isolation — the server sets the headers). Safari is untested.
- An OpenRouter API key. Free models are the default target; `stealth/tinsel-alpha`
  is a free, tool-capable model that works when the `:free` pool is rate-limited.

## Run it

```bash
npm install
cp .env.example .env        # add OPENROUTER_API_KEY
npm run assets              # fetches alpine.erofs; KELIR_BIN=… installs a kelir build
npm start                   # http://127.0.0.1:8791
```

First boot takes a few seconds (kernel + `apk add`); after that the guest disk is
reused and boot is ~0.5 s. Ask it `uname -a`, `df -h`, or to write and run a script.

### Getting a kelir binary

The guest is `aarch64-unknown-linux-musl`. Build one from the kelir source:

```bash
cargo +nightly zigbuild --release --target aarch64-unknown-linux-musl
cp target/aarch64-unknown-linux-musl/release/kelir public/assets/kelir
```

Then `POST`/reload — the guest copies the binary into `~/.local/bin` on first boot.

### Exposing it

Keep it on loopback (`HOST=127.0.0.1`) and publish it over a private network:

```bash
tailscale serve --bg --https=8446 http://127.0.0.1:8791
```

**This serves a page that holds your API key and a TCP proxy** (`/wisp/`). Never
put it on the public internet, and restrict it to devices you trust.

## Tests

Headless Chromium (playwright-core) drives the real page:

```bash
npx playwright-core install chromium     # once
APP_URL=http://127.0.0.1:8791/ npm run test:ui        # ordering, collapsed calls, markdown
APP_URL=… npm run test:mobile                          # 320 / 390 / 412 px, keyboard shrink, boot card
APP_URL=… npm run test:run                             # a bash turn on two phone widths
```

They need a working `OPENROUTER_API_KEY`; each boots the VM and spends a turn.

## Notes and limits

- **Free models are flaky.** `:free` models are frequently 429 (`free-models-per-day`); the picker lists them anyway, and a turn that fails says so in the transcript. Pick a working model or wait.
- **`/api/config` hands out the key.** That is the point (the guest needs it) and the reason this stays private. If you want it public later, swap that endpoint for a server-side proxy that streams OpenRouter responses and never exposes the key — the app expects `cfg.key`, so that is the one place to change.
- **One tab, one VM.** A second tab boots its own kernel and its own OPFS disk generation; they do not share state.
- **Mobile**: iOS Safari is not tested through the boot path (wasm + OPFS + cross-origin isolation); Chrome on Android works.
- Licences of the bundled pieces: unkernel is MIT + GPL-2.0-only (its Alpine image), wisp-js LGPL-3.0-or-later, kelir MIT. Rebuild `public/assets` yourself if you redistribute.

## Layout

```
server.mjs              static + /api/config + /wisp
public/index.html       chat UI
public/app.mjs          kernel boot, guest provisioning, kelir NDJSON → transcript
public/assets/          alpine.erofs, kelir
scripts/fetch-assets.mjs
test/                   playwright drivers
```
