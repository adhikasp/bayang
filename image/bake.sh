#!/bin/sh
# Runs inside the toolbox. In:  /in/alpine.erofs (stock unkernel image), /in/kelir
# (static aarch64 binary), $PACKAGES. Out: /out/image.erofs.
set -eu
PACKAGES="${PACKAGES:-bash git curl}"
R=/rootfs
mkdir -p "$R" /out

echo ">> unpacking the stock image"
fsck.erofs --extract="$R" --no-preserve-owner=0 /in/alpine.erofs >/dev/null 2>&1 || fsck.erofs --extract="$R" /in/alpine.erofs
[ -x "$R/bin/sh" ] || [ -e "$R/bin/sh" ] || { echo "extract produced no /bin/sh"; ls "$R"; exit 1; }

echo ">> release: $(cat $R/etc/alpine-release 2>/dev/null || echo unknown)"
REPOS="$R/etc/apk/repositories"
[ -s "$REPOS" ] || { echo "no /etc/apk/repositories in the image"; exit 1; }
cat "$REPOS"

echo ">> installing: $PACKAGES (aarch64, scripts off)"
# apk of the toolbox (x86) installs foreign-arch packages into the unpacked root.
# Package scripts would need an aarch64 shell, so they are skipped; the few that
# matter are done by hand below.
ARGS=""
while read -r line; do
	case "$line" in ''|'#'*) ;; *) ARGS="$ARGS -X $line" ;; esac
done < "$REPOS"
mkdir -p "$R/lib/apk/db" "$R/var/cache/apk"
[ -e "$R/lib/apk/db/installed" ] || : > "$R/lib/apk/db/installed"
# shellcheck disable=SC2086
apk --root "$R" --arch aarch64 --no-cache --no-scripts \
    --allow-untrusted $ARGS add $PACKAGES

echo ">> kelir + glue"
install -m 0755 /in/kelir "$R/usr/local/bin/kelir"
grep -q '^/bin/bash$' "$R/etc/shells" 2>/dev/null || echo /bin/bash >> "$R/etc/shells"
mkdir -p "$R/etc/skel/.config/kelir"
printf '# kelir inside unkernel: one provider, OpenRouter.\nprovider = "openrouter"\n' > "$R/etc/kelir.toml"

echo ">> packing"
mkfs.erofs -zzstd,level=12 -C 65536 -E fragments,dedupe -L kwroot -U clear "$@" /out/image.erofs "$R"
ls -l /out/image.erofs
