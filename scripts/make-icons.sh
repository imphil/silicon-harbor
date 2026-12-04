#!/usr/bin/env bash
# Renders the app and installer icons in build/ from the SVGs in build/logo/.
# The results are committed; run this after changing a logo SVG.
#
# Needs Inkscape, ImageMagick 7 (magick) and Python 3.
set -euo pipefail

cd "$(dirname "$0")/../build"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

render() { # svg size out.png
  inkscape "$1" --export-width="$2" --export-height="$2" --export-filename="$3" 2>/dev/null
}

# Windows: app, installer and uninstaller icon.
ico_sizes=(16 24 32 48 64 128 256)
for size in "${ico_sizes[@]}"; do render logo/mark.svg "$size" "$tmp/win-$size.png"; done
# 24 px has its own drawing on a 24-pixel grid.
render logo/mark-24.svg 24 "$tmp/win-24.png"
ico_pngs=()
for size in "${ico_sizes[@]}"; do ico_pngs+=("$tmp/win-$size.png"); done
magick "${ico_pngs[@]}" icon.ico

# Linux: one PNG per size; electron-builder installs them into the icon theme.
rm -rf icons && mkdir icons
for size in 16 32 48 64 128 256 512; do render logo/mark.svg "$size" "icons/${size}x${size}.png"; done

# macOS: an .icns of PNGs (icp4/icp5 for 16/32, ic07-ic14 for the rest).
for size in 16 32 64 128 256 512 1024; do render logo/mark-macos.svg "$size" "$tmp/mac-$size.png"; done
python3 -I - "$tmp" icon.icns <<'EOF'
import struct, sys
tmp, out = sys.argv[1], sys.argv[2]
entries = [("icp4", 16), ("icp5", 32), ("ic11", 32), ("ic12", 64), ("ic07", 128),
           ("ic13", 256), ("ic08", 256), ("ic14", 512), ("ic09", 512), ("ic10", 1024)]
body = b""
for kind, size in entries:
    data = open(f"{tmp}/mac-{size}.png", "rb").read()
    body += kind.encode() + struct.pack(">I", len(data) + 8) + data
open(out, "wb").write(b"icns" + struct.pack(">I", len(body) + 8) + body)
EOF

# Installer pages: 24-bit BMPs, as NSIS expects.
for name in installer-sidebar:installerSidebar installer-header:installerHeader; do
  inkscape "logo/${name%%:*}.svg" --export-filename="$tmp/${name%%:*}.png" 2>/dev/null
  magick "$tmp/${name%%:*}.png" -background white -flatten -alpha off "BMP3:${name##*:}.bmp"
done

ls -l icon.ico icon.icns installerSidebar.bmp installerHeader.bmp icons/
