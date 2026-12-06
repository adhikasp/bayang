#!/bin/sh
# Runs inside the toolbox. In:  /in/alpine.erofs (stock unkernel image), /in/kelir
# (static aarch64 binary), /in/prompt.md (kelir's default base prompt), /in/docs/*.md
# (reference notes for the guest, listed by the prompt), $PACKAGES.
# Out: /out/image.erofs.
set -eu
PACKAGES="${PACKAGES:-bash git curl python3 py3-pip}"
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
# pip: the guest is discardable, so no venv. Drop the PEP 668 guard and default pip to the
# user site (~/.local, on PATH, on the persistent disk): / is read-only and the agent is not root.
rm -f "$R"/usr/lib/python3*/EXTERNALLY-MANAGED
printf '[global]\nuser = true\nbreak-system-packages = true\n' >"$R/etc/pip.conf"
# The reference docs the prompt's table of contents points at.
mkdir -p "$R/usr/share/bayang/docs"
cp /in/docs/*.md "$R/usr/share/bayang/docs/"
chmod -R a+rX "$R/usr/share/bayang"
# The default base prompt, at the machine layer kelir reads (~/.config/kelir/prompt.md),
# so a fresh browser gets kelir's own prompt plus the guest's runtime facts below.
# unkernel does not copy /etc/skel (the stock image has one and /home/user is
# still empty), so it is written to /home/user directly too.
mkdir -p "$R/etc/skel/.config/kelir"
{
	cat /in/prompt.md 2>/dev/null || :
	cat <<'PROMPT'

## This machine <!-- bayang-prompt 4 -->

- You are kelir in a **browser tab**, inside the bayang app: a small Alpine Linux on
  WebAssembly (aarch64), user `user` (not root), cwd under `/home/user`. The page runs
  `kelir run --json` per message; there is no TTY, so a `[y/n]` prompt reaches nobody.
- `git`, `curl`, `python3` and `pip` are in the image. `pip install x` just works (no
  venv; it goes to `~/.local`). `apk` and anything needing root do not.
- Default network: only the OpenRouter API. Any other host fails with "could not resolve
  host": name that and ask for a Wisp URL in Settings → Network instead of retrying.
- `/home/user` is the persistent disk; the rest of the image is read-only.
- `~/apps/<slug>/index.html` is an **app**: a page the user runs from the Apps button, and
  it calls this guest through `window.bayang` (`run`, `exec`, `read`, `write`, `list`).
  Asked for one, write that single file and read `apps.md` first — the conventions there
  (scoped CSS, `onCleanup`, a fresh shell per call) are what makes it work.
- An app also runs **live inside your answer**: `![](app:<slug>)` or a ```app <slug>```
  fence embeds it in the chat, and a ```html-app``` fence shows one you have not saved.
  Up to 4 per chat. That syntax and the per-mount `bayang` rules are in `apps.md`.
- Details, read only when the task needs them (`/usr/share/bayang/docs/`):
  `machine.md` guest and limits · `python.md` pip, wheels · `network.md` modes, how to
  tell · `machines.md` machines and chats · `storage.md` disk, uploads, export ·
  `environment.md` Settings → Environment variables · `models.md` providers, on-device
  limits · `apps.md` writing an app, embedding one in a reply · `source.md` bayang's repo.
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
