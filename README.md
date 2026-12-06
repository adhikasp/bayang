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
| *"Clone github.com/adhikasp/bayang and tell me how its tests are laid out."* | `git clone`, then reading the tree. The guest needs a [Wisp mode](AGENTS.md#network-modes-settings--network) to reach GitHub. |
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

The image bake needs a static aarch64 `kelir`; see [Getting a kelir binary](AGENTS.md#getting-a-kelir-binary).
After that the app rebuilds in under a second (`npm run dev` for watch mode).

Developing, testing, network modes, hosting and the repo layout are in [AGENTS.md](AGENTS.md).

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

## Notes and limits

- **Direct mode reaches OpenRouter only.** `git clone`, `curl https://…` and `apk add` fail with "could not resolve host". Use a Wisp mode for those, or add CORS-friendly hosts to `FETCH_HOSTS` in `src/app.mjs` (plain-HTTP requests to them get replayed over `fetch()`, GET and POST).
- **Free models are flaky**: `:free` models often answer 429; the picker lists them anyway and a failed turn says so.
- **Your key is in the page.** Anything running on the same origin (including the guest's code, which is yours) can read `localStorage`. Do not host this page next to untrusted apps.
- **One tab, one VM.** Another tab boots its own kernel; direct mode's IndexedDB disk is single-tab.
- **Mobile**: iOS Safari is untested through the boot path; Chrome on Android works.
- Licences: unkernel is MIT + GPL-2.0-only (its Alpine image), kelir MIT.
