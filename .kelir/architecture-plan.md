# Rearchitecture plan (draft, 2026-12-06)

Status: proposal, nothing implemented. Written after reading the tree at
`4ac75f4`.

## Where it hurts today

Measured, not guessed:

| | now |
|---|---|
| `public/app.mjs` | 2,693 lines, 113 KB, **138 functions in one flat scope**, 43 top-level mutable bindings, every DOM node reachable by a global `$("#id")` |
| `public/style.css` | 751 lines / 47 KB, no cascade layers, media queries scattered across 30 blocks |
| `public/index.html` | 311 lines: page + a 24-symbol SVG sprite + an inline service-worker bootstrap `script` |
| build | `scripts/build.mjs`, a hand-rolled copier (`copyDir public → dist`, unkernel → `vm/`, wllama → `llm/`, Docker bake for `assets/image.erofs`) |
| tooling | no bundler, no TS, no linter, no formatter, no CI, no test runner |
| tests | 32 standalone `node test/*.mjs` scripts, each re-implementing chromium launch; assertions reach into `window.__kelirUi`, `window.__kelir`, `window.__kelirPwa` — **test-only globals shipped to production** |
| deploy | unhashed filenames → Caddy sends `Cache-Control: no-cache`, so every visit revalidates `index.html`, `app.mjs` (112 KB), `style.css`, the 28.8 MB image |

The symptom that matters: **any change crosses the whole file.** Machines,
settings, two OAuth flows, the markdown renderer, the turn lifecycle, PWA and
storage all share one scope, so nothing can be read, tested or reused in
isolation, and a rename in the composer can break the machine picker.

The three things the design gets *right* and the rearchitecture must keep:
the page is fully static (no server, no secrets), the guest runs one kernel
per tab with a cross-origin-isolated context (COOP/COEP, self-healed by the
service worker on dumb hosts), and live turns and replayed session logs go
through **one** renderer.

## Target stack

Recommended (opinionated):

- **Vite 8** — dev server + `vite build`. Kills `build.mjs`, gives HMR (today
  editing a CSS line requires a full rebuild, and a rebuild can trigger a
  Docker image bake), and hashes output filenames.
- **TypeScript**, `strict` for new code, `checkJs`+`allowJs` for whatever is
  migrated later. Real win: `unkernel` ships `.d.mts` types (`web.d.mts`),
  so `kernel.spawn`/`exec`/`sync` become checked instead of guessed.
- **Preact + `@preact/signals-core`** for the UI. 11 `paint*()` functions do
  manual `createElement`/`replaceChildren` DOM surgery today; components plus
  signals delete most of it. ~5 KB gz total. **The transcript stays
  imperative** (streaming NDJSON into per-call elements is the one place where
  a virtual DOM is a liability).
- **`marked` + `DOMPurify`** and **`@speed-highlight/core`** replacing
  `esc`/`inline`/`block`/`highlight` — 324 hand-written lines for something
  every markdown bug report has already been filed against.
- **`oauth4webapi`** for PKCE, token exchange/refresh and JWT validation
  (keep the OpenCode Go device-flow glue — that flow is bespoke).
- **`idb-keyval`** for the share-target draft (today ~40 lines by hand).
- **Biome** (lint + format, one binary, no plugin zoo), **Vitest** for unit
  tests, **`@playwright/test`** as the e2e runner, **GitHub Actions** for CI
  (repo is public, so it is free).

Alternative if you want to stay dependency-free: same plan, but
`@preact/signals-core` alone plus template helpers instead of Preact, and keep
the hand-written markdown and highlighter. Everything below still applies.

## Target layout

```
index.html                    the document only (sprite extracted, no inline script)
src/
  main.ts                     boot + wiring, the only file that touches everything
  styles/{tokens,base}.css + components/*.css   (layers: tokens, base, components)
  lib/{storage,events,dom}.ts  typed localStorage, NDJSON reader, $ helpers
  kernel/{boot,guest,turn}.ts  kernel lifecycle, guest helpers, one kelir run
  features/
    chat/{reducer,transcript.tsx,markdown.ts,highlight.ts,calls.tsx,composer.tsx}
    convos/{store.ts,drawer.tsx,replay.ts}
    machines/{store.ts,picker.tsx,settings.tsx}
    providers/{openrouter.ts,opencode-go.ts,local.ts,models.ts}
    shell/{status,toast,dictation,files,wake,notify,storage}.ts
public/                       manifest.json, icons/, sw.ts (built), no app code
scripts/{build-image.mjs,deploy.mjs}   docker bake and rsync survive, as assets
```

Rules for the split, so it does not drift back into one file: one feature
directory owns its state, its markup and its storage keys; cross-feature talk
goes through a small exported function or a signal; **no module reads another
feature's DOM node**.

The single biggest quality win is the turn pipeline. `createRenderer()` already
proves live and replay share one path — make that a **pure reducer**
`(state, event) → state` in `chat/reducer.ts`, with the DOM write behind it.
Then the whole event grammar (`session_started`, `step_started`, `assistant`,
`call_started`, `call_settled`, `error`, `turn_ended`) is unit-testable from a
recorded `events.jsonl`, with no browser and no model turn.

## Phases (each one shippable, e2e green at the end)

**P0 · safety net — ~1 day.** Biome (format the tree once, commit alone),
`tsc --checkJs` to see the damage without fixing it, Vitest with the two pure
modules that exist (`net-fetch`, `markdown`), `@playwright/test` wrapping the
existing scripts into one config with a shared fixture. Stop shipping
`window.__kelir*` in production: gate them behind `import.meta.env.DEV` or a
`?debug` flag (the e2e suite already passes such a flag).

**P1 · Vite — ~2–3 days.** `vite.config.ts` with a small plugin that emits
`vm/` (unkernel), `llm/` (wllama), `assets/image.erofs` (the Docker bake stays
a script, run as a separate `npm run image`), `sw.ts` → `sw.js`, and
`base: "./"` so the page still works from any subpath. Dev server sets
COOP/COEP, so the reload-into-isolation dance disappears in dev. `build.mjs`
is deleted. Verify: same boot time, `e2e` + `e2e-extra` green against the
built page.

**P2 · module split, behaviour frozen — ~3–4 days.** Mechanical extraction in
the order the dependency graph allows: pure modules (markdown, highlight, event
reducer, storage keys, models list) → kernel/turn → shell services → features.
No visual change; tests stay green after every directory.

**P3 · UI as components — ~2–4 days.** Preact per feature, smallest first:
the machine picker, Settings, the conversations drawer, status/toast, then the
composer and transcript. The transcript keeps imperative appends; only its
container becomes a component.

**P4 · libraries — ~2 days.** marked+DOMPurify, @speed-highlight/core,
oauth4webapi, idb-keyval. Each one has its own e2e (`test:ui`, `test:oauth`)
sitting there to prove the swap.

**P5 · CI and assets — ~half a day.** GitHub Actions: typecheck, Biome,
Vitest, and a Playwright smoke that boots the page with no key. Then flip
Caddy: hashed `assets/` get `max-age=31536000, immutable`, `index.html` stays
`no-cache`, the image is hashed too — on a 1/8-OCPU edge that removes the
per-visit revalidation of 112 KB + 47 KB.

Total: roughly 2 weeks of part-time work, in six landings, each deployable.

## Risks

- **wasm asset paths.** unkernel resolves `unkernel.wasm`/`virgl.wasm` via
  `new URL(…, import.meta.url)`; Vite keeps that working only if those files
  are emitted next to the chunk (`assetsInclude` + `?url`), not inlined. This
  is the one thing to prove on day one of P1, before any other migration.
- **Service worker + hashed names.** `sw.js` must not precache hashed chunks
  (it deliberately caches nothing); keep it that way or every deploy strands
  the old shell.
- **Two build systems at once.** Land P1 alone, delete `build.mjs`, then
  start P2 in the new tree — never migrate modules into a tree that still has
  a hand-rolled copier.
- **Preact creep.** The transcript and the boot overlay stay imperative;
  if a component starts owning streaming state, stop.
- **Existing tests reach into prod globals.** Fix in P0, not later, otherwise
  P2 has no safety net.

## What to do first

P0 + P1 in that order, as one branch. They are mechanical, they unblock
everything else, and if you stop after P1 you already have a dev loop that
does not need a rebuild.
