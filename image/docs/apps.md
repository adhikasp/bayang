# Apps: HTML pages you write for this machine

The user can press Apps in the sidebar (grid icon, under New chat) to see pages you wrote
and run them.
An app is **one directory** on the data disk:

```
~/apps/<slug>/index.html      one file: HTML, CSS and JS inline
~/apps/<slug>/manifest.json   optional: {"name": "Disk usage", "description": "…"}
~/apps/<slug>/tool.py         optional: any files the app needs (it can read them)
```

`<slug>` is lowercase letters, digits and `-` (`disk-usage`, `file-browser`), up to 48 chars.
Write the files with your `write`/`bash` tools; nothing has to be registered, the Apps page
scans `~/apps` every time it opens. Apps live on the persistent disk, so they survive a
reloads and are part of Export home.

Asked to "make an app that …", write `~/apps/<slug>/index.html` and tell the user the name.
Do not open a server, do not reach for a framework, do not split into several files.

## `window.bayang`: how an app talks to the machine

The page installs this object before the app's scripts run. Every call is one process in
this guest — the same shell the user's own commands run in.

| call | returns |
|---|---|
| `await bayang.run(cmd, opts?)` | `{code, stdout, stderr}` from `sh -lc cmd` |
| `await bayang.exec(file, args?, opts?)` | the same, from one program and an argv (no shell) |
| `await bayang.read(path)` | the file's text |
| `await bayang.readBytes(path)` | `Uint8Array` — for images, use `URL.createObjectURL` |
| `await bayang.write(path, textOrBytes)` | `{path, bytes}`; the page syncs the disk after |
| `await bayang.list(dir?)` | `[{name, size, mtime, dir}]`, defaults to the app's own directory |
| `bayang.onCleanup(fn)` | nothing; `fn` runs (last registered first) when the app closes |
| `bayang.dir` | the app's absolute directory, e.g. `/home/user/apps/disk-usage` |

`opts` for `run`/`exec`: `timeout` (ms, default 30000, max 120000), `maxBuffer` (bytes,
default 2 MiB), `input` (stdin). A non-zero exit is a normal result, not an exception;
only a timeout, an output overflow and a refused path **reject**, with a message you can
show. Paths must be under `/home/user`; relative ones resolve against `bayang.dir`.

Minimal app:

```html
<!doctype html>
<title>Machine info</title>
<style>
  .app-machine-info pre { margin: 0; white-space: pre-wrap; font: 13px/1.5 ui-monospace, monospace; }
</style>
<div class="app-machine-info"><pre id="out">running…</pre></div>
<script type="module">
  const out = document.getElementById("out");
  const r = await bayang.run("uname -a; df -h /home/user | tail -1");
  out.textContent = r.code === 0 ? r.stdout : r.stderr || `exit ${r.code}`;
</script>
```

## Gotchas worth knowing before you write one

- **Every call is a fresh shell.** `cd`, `export`, a `VAR=…` prefix and background jobs do
  not survive from one call to the next, and `run` already starts in `bayang.dir`. Pass
  `cwd`-free absolute paths, or do the whole job in one call.
- **Prefer a script file over a long inline command.** Two calls that each run
  `python3 -c '…'` were hard to write and hard to read here; `bayang.write("tool.py", src)`
  then `bayang.exec("python3", ["tool.py"])` is not. That is why `tool.py` next to
  `index.html` is a normal part of an app.
- **Do not background work** (`cmd &`). The timeout aborts the direct child only, so a
  detached grandchild keeps running while the app thinks it stopped.
- **The default network is OpenRouter only.** An app inherits the machine's network mode;
  `fetch()` from the page and `curl` from the guest both fail for any other host in the
  default Direct mode. Say so in your answer instead of shipping an app that calls an API.
- **Scope CSS under `.app-<slug>`** and prefix every id and class (`#disk-usage-out`). The
  app is transplanted into bayang's own page — no iframe — so an unscoped `button {…}` or
  `#out` restyles or hijacks the chat. `bayang` itself is the page's global: do not
  reassign it.
- **Use `<script type="module">`** for anything that awaits; a classic script runs at
  insertion and its top-level `await` is a syntax error.
- **Register every listener and interval with `bayang.onCleanup`.** Closing the app removes
  its markup and its `<style>` tags but cannot unload its script: a `setInterval` you keep
  will keep running (and keep calling the guest) after the user closed the app.
  ```js
  const t = setInterval(refresh, 5000);
  bayang.onCleanup(() => clearInterval(t));
  ```
- **Relative `src=`/`href=` do not resolve** — the page's URL is bayang's, not the guest's.
  Inline assets, or `readBytes()` + a blob URL.
- **`~/apps/<slug>/` must hold `index.html`**, under 5 MiB (the page refuses bigger). A
  directory without one is listed as an error, not as an app.
- Keep the manifest's `name` short; without it the page shows the HTML's `<title>`, and
  failing that the directory name.

## Checking your work

You cannot see the rendered app, so verify the parts that would break:

```sh
ls -l ~/apps/<slug>/                      # index.html is there and non-trivial
python3 - <<'EOF'                         # the HTML parses and there is a script
import html.parser,sys
class P(html.parser.HTMLParser):
    def __init__(s): super().__init__(); s.t=[]; s.has=0
    def handle_starttag(s,tag,a):
        if tag=="script": s.has=1
p=P(); p.feed(open("/home/user/apps/<slug>/index.html").read()); print("script:", p.has)
EOF
sh -lc '<the exact command the app runs>' # every bayang.run() string, once
python3 ~/apps/<slug>/tool.py             # every exec() it calls
```

Then tell the user the app's name and that Apps in the sidebar (grid icon, under New chat)
runs it. If you changed an app they already have open, say they should press Reload in the app's
toolbar.

## Putting an app in your answer: a live embed

An app can run **inside your reply**, in the chat, live and usable — not a link, not a card
that opens on click. Three ways to ask for one, all of them markdown you write normally:

````markdown
![](app:disk-usage)          <!-- an app already on this machine, image style -->

```app disk-usage             <!-- the same app, fence style -->
```

```html-app                  <!-- an app that is not saved yet: the fence IS its index.html -->
<!doctype html>
<title>Countdown</title>
<div class="app-countdown"><p id="countdown-out">…</p></div>
<script type="module">
  const out = document.getElementById("countdown-out");
  const t = setInterval(() => { out.textContent = new Date().toLocaleTimeString(); }, 1000);
  bayang.onCleanup(() => clearInterval(t));
</script>
```
````

What the person sees, and what you should know when you write one:

- The app appears in a bordered frame with a small header: its name, `~/apps/<slug>`, and
  **Open in Apps** for the full-screen version. Its body scrolls inside the frame (420 px,
  or 60 vh on a phone), so a tall app cannot swallow the transcript.
- **The `<slug>` must be a real app** — the same rules as above, and the directory has to
  exist. A missing app shows an error box in the chat that says so; it never renders blank.
- **At most 4 apps run in one chat at a time.** A fifth becomes one line with an Open in
  Apps button. Embed the one or two the person actually needs, not a gallery.
- **`html-app` is for a small app you are showing right now**, not for saving one. Its
  `bayang.dir` is `/home/user` (it has no directory yet), it has no page in the Apps list,
  and it is gone when the message is re-rendered. To keep an app, write it to
  `~/apps/<slug>/` and embed it by name.
- **Every embed runs on every replay.** A conversation re-read from disk renders its
  markdown again, so a reply with an embed starts the app again when the person opens that
  chat later. Do not embed an app whose mere loading does something expensive or
  destructive; put that behind a button.
- **An embed is torn down when its chat is left.** The app's `onCleanup` callbacks run and
  its style tags go away, exactly as when the full-screen app closes. It comes back mounted
  when the chat is opened again.
- Do not put an embed inside a table cell, a list item or a sentence; give it its own
  paragraph the way you would a picture.

### Which `bayang` an embed sees

A reply can hold several embeds at once, and the Apps page can be open on another app
beside them, so there is no single `window.bayang`. Each mount gets **its own bridge**, and
the `bayang` in your app's own script is bound to it:

- a `<script type="module">` gets `const bayang = …` in front of its first statement;
- a classic `<script>` has its whole body run as a function whose parameter is that bridge;

so `bayang.run(…)` at your script's top level always reaches **your** mount, with **your**
`bayang.dir`. What is NOT per-mount: an explicit `window.bayang` (the global answers with
the viewer's bridge while the Apps page has an app open, and with a live embed's otherwise),
and anything that runs after your app was torn down — a `setTimeout` you never registered
with `onCleanup` reads that global, which by then belongs to another app or to nobody. That
is the same rule as always: register what you start, and never cache `window.bayang`.
