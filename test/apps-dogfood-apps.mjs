// The three dogfood apps issue #5 asks for, as the HTML kelir would write: the
// same three run offline (against test/apps-mock.mjs) and in the real guest
// (test/apps-dogfood.mjs). Kept as data so both drivers seed byte-identical
// apps, and so a change to the convention shows up in one place.
//
// Each follows the convention: one file, everything inline, CSS scoped under
// `.app-<slug>`, ids prefixed, a module script, and every listener/timer paired
// with `bayang.onCleanup` (the driver asserts the cleanup ran).

export const SYSTEM_INFO = `<!doctype html>
<html><head><meta charset="utf-8"><title>Machine info</title>
<style>
  .app-system-info { display: grid; gap: 12px; font-size: 14px; }
  .app-system-info h2 { margin: 0; font-size: 16px; }
  .app-system-info pre { margin: 0; padding: 12px; border-radius: 8px; background: var(--surface-2); overflow: auto; font-family: var(--mono); font-size: 12.5px; line-height: 1.5; }
  .app-system-info .app-si-b { display: inline-block; padding: 5px 12px; border-radius: 8px; background: var(--accent); color: var(--bg); font-weight: 600; width: max-content; cursor: pointer; }
</style></head>
<body><div class="app-system-info">
  <h2 id="app-si-title">This machine</h2>
  <pre id="app-si-out">running…</pre>
  <button class="app-si-b" id="app-si-again" type="button">Ask again</button>
</div>
<script type="module">
  const out = document.getElementById("app-si-out");
  const ask = async () => {
    const r = await window.bayang.run("uname -a; df -h /home/user | tail -1");
    out.textContent = r.stdout.trim() + "\\nexit " + r.code;
    out.dataset.calls = String((Number(out.dataset.calls) || 0) + 1);
  };
  document.getElementById("app-si-again").addEventListener("click", ask);
  window.bayang.onCleanup(() => { window.__siCleaned = (window.__siCleaned || 0) + 1; });
  await ask();
</script>
</body></html>`;

export const FILE_BROWSER = `<!doctype html>
<html><head><meta charset="utf-8"><title>Files</title>
<style>
  .app-files { display: grid; gap: 10px; font-size: 14px; }
  .app-files ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .app-files li button { display: flex; justify-content: space-between; gap: 12px; width: 100%; text-align: left; font-family: var(--mono); font-size: 12.5px; }
  .app-files pre { margin: 0; padding: 12px; border-radius: 8px; background: var(--surface-2); max-height: 40vh; overflow: auto; font-family: var(--mono); font-size: 12px; }
</style></head>
<body><div class="app-files">
  <strong id="app-files-head">Files in this app's directory</strong>
  <ul id="app-files-list"></ul>
  <pre id="app-files-body">Pick a file…</pre>
</div>
<script type="module">
  const list = document.getElementById("app-files-list");
  const body = document.getElementById("app-files-body");
  const show = async (name) => {
    const text = await window.bayang.read(name);
    body.textContent = name + "\\n\\n" + text.slice(0, 2000);
    body.dataset.showing = name;
  };
  const rows = await window.bayang.list();
  list.replaceChildren(...rows.filter((e) => !e.dir).map((e) => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    const n = document.createElement("span");
    n.textContent = e.name;
    const s = document.createElement("span");
    s.textContent = e.size + " B";
    b.append(n, s);
    b.addEventListener("click", () => show(e.name));
    li.append(b);
    return li;
  }));
  list.dataset.count = String(rows.length);
  window.bayang.onCleanup(() => { window.__filesCleaned = (window.__filesCleaned || 0) + 1; });
</script>
</body></html>`;

// Writes tool.py beside index.html through the bridge, runs it, and draws the
// JSON it printed as an inline SVG bar chart (no <img>, no data: URL).
export const PYTHON_DATA = `<!doctype html>
<html><head><meta charset="utf-8"><title>Disk use</title>
<style>
  .app-python-data { display: grid; gap: 12px; font-size: 14px; }
  .app-python-data svg { width: 100%; height: 180px; }
  .app-python-data pre { margin: 0; font-family: var(--mono); font-size: 12px; opacity: 0.8; }
</style></head>
<body><div class="app-python-data">
  <strong id="app-pd-head">Disk use, measured by python</strong>
  <div id="app-pd-chart"></div>
  <pre id="app-pd-json">running…</pre>
</div>
<script type="module">
  const py = [
    "import json, os",
    "st = os.statvfs('/home/user')",
    "total = st.f_blocks * st.f_frsize",
    "free = st.f_bavail * st.f_frsize",
    "print(json.dumps({'used': total - free, 'free': free, 'path': '/home/user'}))",
  ].join("\\n");
  await window.bayang.write("tool.py", py);
  const r = await window.bayang.exec("python3", ["tool.py"]);
  document.getElementById("app-pd-json").textContent = r.stdout.trim();
  const data = JSON.parse(r.stdout);
  const w = 300, barH = 30, h = barH * 3 + 8;
  const usedFrac = data.used / (data.used + data.free);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 " + w + " " + h);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "disk free vs used");
  const mk = (y, wf, fill, label) => {
    const b = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    b.setAttribute("x", "0"); b.setAttribute("y", String(y));
    b.setAttribute("width", String(w)); b.setAttribute("height", "8"); b.setAttribute("rx", "4");
    b.setAttribute("fill", "currentColor"); b.setAttribute("opacity", "0.18");
    const f = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    f.setAttribute("x", "0"); f.setAttribute("y", String(y));
    f.setAttribute("width", String(Math.max(1, w * wf))); f.setAttribute("height", "8"); f.setAttribute("rx", "4");
    f.setAttribute("fill", fill);
    const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
    t.setAttribute("x", "0"); t.setAttribute("y", String(y + 22));
    t.setAttribute("font-size", "9"); t.setAttribute("fill", "currentColor"); t.setAttribute("opacity", "0.75");
    t.textContent = label;
    return [b, f, t];
  };
  const mb = (n) => Math.round(n / (1024 * 1024)) + " MB";
  svg.append(...mk(2, usedFrac, "var(--accent)", "used " + mb(data.used)));
  svg.append(...mk(barH + 2, 1 - usedFrac, "var(--accent-2)", "free " + mb(data.free)));
  svg.append(...mk(barH * 2 + 2, 1, "var(--text)", data.path));
  document.getElementById("app-pd-chart").append(svg);
  window.bayang.onCleanup(() => { window.__pdCleaned = (window.__pdCleaned || 0) + 1; });
</script>
</body></html>`;

/** slug -> HTML, for seeding a guest or a stub tree. */
export const DOGFOOD = {
	"system-info": SYSTEM_INFO,
	"file-browser": FILE_BROWSER,
	"python-data": PYTHON_DATA,
};

/** `~/apps/<slug>/index.html` for each, plus a manifest naming the slug. */
export function dogfoodTree(root = "/home/user/apps") {
	const tree = {};
	for (const [slug, html] of Object.entries(DOGFOOD)) {
		tree[`${root}/${slug}/index.html`] = html;
		tree[`${root}/${slug}/manifest.json`] = JSON.stringify({ name: slug.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()) });
	}
	return tree;
}
