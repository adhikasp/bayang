#!/bin/sh
# Runs inside the toolbox. In:  /in/alpine.erofs (stock unkernel image), /in/kelir
# (static aarch64 binary), /in/prompt.md (kelir's default base prompt), $PACKAGES.
# Out: /out/image.erofs.
set -eu
PACKAGES="${PACKAGES:-bash git curl python3}"
R=/rootfs
mkdir -p "$R" /out

echo ">> unpacking the stock image"
fsck.erofs --extract="$R" --no-preserve-owner=0 /in/alpine.erofs >/dev/null 2>&1 || fsck.erofs --extract="$R" /in/alpine.erofs
[ -x "$R/bin/sh" ] || [ -e "$R/bin/sh" ] || {
	echo "extract produced no /bin/sh"
	ls "$R"
	exit 1
}

echo ">> release: $(cat $R/etc/alpine-release 2>/dev/null || echo unknown)"
REPOS="$R/etc/apk/repositories"
[ -s "$REPOS" ] || {
	echo "no /etc/apk/repositories in the image"
	exit 1
}
cat "$REPOS"

echo ">> installing: $PACKAGES (aarch64, scripts off)"
# apk of the toolbox (x86) installs foreign-arch packages into the unpacked root.
# Package scripts would need an aarch64 shell, so they are skipped; the few that
# matter are done by hand below.
ARGS=""
while read -r line; do
	case "$line" in '' | '#'*) ;; *) ARGS="$ARGS -X $line" ;; esac
done <"$REPOS"
mkdir -p "$R/lib/apk/db" "$R/var/cache/apk"
[ -e "$R/lib/apk/db/installed" ] || : >"$R/lib/apk/db/installed"
# shellcheck disable=SC2086
apk --root "$R" --arch aarch64 --no-cache --no-scripts \
	--allow-untrusted $ARGS add $PACKAGES

echo ">> kelir + glue"
install -m 0755 /in/kelir "$R/usr/local/bin/kelir"
# kelir run --json, not the TUI, which is in the image but not the point of it.
grep -q '^/bin/bash$' "$R/etc/shells" 2>/dev/null || echo /bin/bash >>"$R/etc/shells"
# No package scripts ran above, so the alternative links (python3 -> python3.x,
# pip) are made here or the interpreter is not on PATH.
if [ -x "$R/usr/bin/python3" ]; then
	ln -sf python3 "$R/usr/bin/python"
elif py=$(ls "$R"/usr/bin/python3.* 2>/dev/null | head -n1) && [ -n "$py" ]; then
	ln -sf "$(basename "$py")" "$R/usr/bin/python3"
fi
# The default base prompt, at the machine layer kelir reads (~/.config/kelir/prompt.md),
# so a fresh browser gets kelir's own prompt plus the guest's runtime facts below.
# unkernel does not copy /etc/skel (the stock image has one and /home/user is
# still empty), so it is written to /home/user directly too.
mkdir -p "$R/etc/skel/.config/kelir"
{
	cat /in/prompt.md 2>/dev/null || :
	cat <<'PROMPT'

## This machine

- You are kelir in a **browser tab**, inside the bayang app (unkernel: Linux as
  WebAssembly). The page runs `kelir run --json` per message and renders its
  event log as the chat: no TUI, no terminal, so a `[y/n]` prompt reaches nobody.
- The guest is a small Alpine Linux on wasm: aarch64, ~1 GB RAM, no Docker, no
  package manager cache, nothing from the host. `git`, `curl` and `python3` are
  baked in. Python is "externally managed" (PEP 668), so `pip` lives in a venv:
  `python3 -m venv ~/venv && ~/venv/bin/pip install …`. `apk add` needs network
  mode "custom" (a Wisp URL), not the default.
- The disk is per browser tab (IndexedDB or OPFS, under /home/user) and survives
  a reload; it is reset from the settings dialog. Secrets: none are in the image.
- The only network in the default mode is the OpenRouter API (plain HTTP to
  openrouter.ai, replayed by the page's fetch). Everything else — other hosts,
  DNS, apt/apk mirrors — fails with "could not resolve host".
- Bayang source repo (public): https://github.com/adhikasp/bayang — clone it to
  ~/bayang when the task is bayang itself. Needs a Wisp network mode; in Direct
  mode DNS fails, so name that instead of retrying.
- Tool calls with `description` are mandatory; long output goes to a file under
  the session's scratch dir and gets read back with `head`/`tail`.
PROMPT
} >"$R/etc/skel/.config/kelir/prompt.md"
mkdir -p "$R/home/user/.config/kelir"
cp "$R/etc/skel/.config/kelir/prompt.md" "$R/home/user/.config/kelir/prompt.md"
chown -R 1000:1000 "$R/home/user/.config" 2>/dev/null || true
printf '# kelir inside unkernel: one provider, OpenRouter.\nprovider = "openrouter"\n' >"$R/etc/kelir.toml"
ls -l "$R/usr/bin/python3"* "$R/usr/bin/python" 2>/dev/null || true

echo ">> packing"
mkfs.erofs -zzstd,level=12 -C 65536 -E fragments,dedupe -L kwroot -U clear "$@" /out/image.erofs "$R"
ls -l /out/image.erofs
