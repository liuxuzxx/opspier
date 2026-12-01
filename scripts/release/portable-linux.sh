#!/usr/bin/env bash
set -euo pipefail

output=$(cd -- "${1:?release-assets directory required}" && pwd -P)
version=${2:?version required}
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || exit 1
name="OpsPier_${version}_linux_x86_64"
archive="${name}_portable.tar.gz"
manifest="SHA256SUMS-linux-x86_64.txt"
(cd "$output" && sha256sum -c "$manifest")

scratch=$(mktemp -d "$output/.portable.XXXXXXXX")
trap 'rm -r -- "$scratch"' EXIT
install -m 0755 "$output/$name.AppImage" "$scratch/OpsPier.AppImage"
(cd "$scratch" && ./OpsPier.AppImage --appimage-extract > /dev/null)
test -x "$scratch/squashfs-root/AppRun"
mkdir "$scratch/$name"
mv "$scratch/squashfs-root" "$scratch/$name/AppDir"
cat >"$scratch/$name/OpsPier" <<'LAUNCHER'
#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
export APPDIR="$root/AppDir"
exec "$APPDIR/AppRun" "$@"
LAUNCHER
chmod 0755 "$scratch/$name/OpsPier"
printf 'OpsPier %s for Linux x86_64\n\nOpen OpsPier in this directory or run ./OpsPier.\nKeep AppDir next to the launcher. A compatible Linux desktop is required.\n' "$version" \
  >"$scratch/$name/README.txt"
tar --numeric-owner --owner=0 --group=0 -czf "$scratch/$archive" -C "$scratch" "$name"
mv -- "$scratch/$archive" "$output/$archive"
awk -v archive="$archive" '$2 != archive' "$output/$manifest" >"$scratch/$manifest"
(cd "$output" && sha256sum "$archive") >>"$scratch/$manifest"
mv -- "$scratch/$manifest" "$output/$manifest"
(cd "$output" && sha256sum -c "$manifest")
