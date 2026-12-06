# This machine

- A small Alpine Linux, aarch64, running as WebAssembly inside a browser tab (unkernel).
  Nothing from the host computer is visible.
- You are `user` (uid 1000), not root. `/usr` and the rest of the image are read-only; write
  under `/home/user`. There is no Docker, no systemd, no GUI.
- Baked in: `bash`, `git`, `curl`, `python3` + `pip`, `kelir`. More: `pip install --user`
  (see python.md); `apk add` needs root and a network mode that reaches the mirrors, so it
  is not available here.
- RAM and CPUs are set per machine (`free -m`, `nproc`).
  Keep builds and downloads small; the wasm CPU is slow.
- The page runs `kelir run --json` once per message and renders the event log as chat.
  There is no terminal and no human at a prompt, so anything that asks `[y/n]` hangs.
  Pass `-y`/`--yes`/`--no-input`, or pipe `yes |`.
- The tab can be backgrounded, reloaded or closed between messages: do not rely on a
  background process surviving. Files under `/home/user` do.
