#!/usr/bin/env bash
# Builds dist/IdeaBox-<version>-x86_64.AppImage containing the IdeaBox
# desktop binary plus a bundled static ffmpeg (used for desktop video
# composition). Reusable locally and in CI:
#   FFMPEG_BIN=/path/to/ffmpeg scripts/build-appimage.sh
# Without FFMPEG_BIN it looks for ./tools/ffmpeg/ffmpeg, then `ffmpeg` on
# PATH, then downloads a static build (johnvansickle).
set -euo pipefail
cd "$(dirname "$0")/.."

export PATH="$HOME/.cargo/bin:$HOME/.rustup/toolchains/1.100.1-x86_64-unknown-linux-gnu/bin:$PATH"
export IDEABOX_BACKEND_URL="${IDEABOX_BACKEND_URL:-https://ideabox-api.ideabox.workers.dev}"

VERSION="${VERSION:-$(grep -m1 '^version' Cargo.toml | sed -E 's/.*"([^"]+)".*/\1/')}"
echo "==> Building release binary (v$VERSION)"
cargo build --release --bin idea-machine

BIN=target/release/idea-machine
FFMPEG_BIN="${FFMPEG_BIN:-./tools/ffmpeg/ffmpeg}"
if [ ! -x "$FFMPEG_BIN" ]; then
  if command -v ffmpeg >/dev/null 2>&1; then
    FFMPEG_BIN="$(command -v ffmpeg)"
  else
    echo "==> Downloading static ffmpeg"
    mkdir -p tools/ffmpeg
    curl -L -o /tmp/ffmpeg.tar.xz \
      https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz
    tar -xJf /tmp/ffmpeg.tar.xz -C tools/ffmpeg --strip-components=1
    FFMPEG_BIN=./tools/ffmpeg/ffmpeg
  fi
fi
echo "==> ffmpeg: $FFMPEG_BIN"

APPDIR=dist/AppDir
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/share/applications" "$APPDIR/usr/share/icons/hicolor/256x256/apps"

cp "$BIN" "$APPDIR/ideabox"
cp "$FFMPEG_BIN" "$APPDIR/ffmpeg"
chmod +x "$APPDIR/ideabox" "$APPDIR/ffmpeg"

cat > "$APPDIR/AppRun" <<'EOF'
#!/bin/sh
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/ideabox" "$@"
EOF
chmod +x "$APPDIR/AppRun"

cat > "$APPDIR/ideabox.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=IdeaBox
Comment=YouTube ideas, plans and narrated explainers
Exec=ideabox
Icon=ideabox
Categories=AudioVideo;
Terminal=false
EOF
cp "$APPDIR/ideabox.desktop" "$APPDIR/usr/share/applications/ideabox.desktop"

# Icon: convert the app SVG if a rasterizer is available, else reuse the SVG.
ICON_SRC=ui/assets/app-icon.svg
if command -v rsvg-convert >/dev/null 2>&1; then
  rsvg-convert -w 256 -h 256 "$ICON_SRC" -o "$APPDIR/ideabox.png"
elif command -v convert >/dev/null 2>&1; then
  convert -background none -resize 256x256 "$ICON_SRC" "$APPDIR/ideabox.png"
else
  cp "$ICON_SRC" "$APPDIR/ideabox.png"
fi
cp "$APPDIR/ideabox.png" "$APPDIR/usr/share/icons/hicolor/256x256/apps/ideabox.png"
cp "$APPDIR/ideabox.png" "$APPDIR/.DirIcon"

TOOL="${APPIMAGETOOL:-./tools/appimagetool-x86_64.AppImage}"
if [ ! -x "$TOOL" ]; then
  echo "==> Downloading appimagetool"
  mkdir -p tools
  curl -L -o "$TOOL" \
    https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage
  chmod +x "$TOOL"
fi

mkdir -p dist
OUT="dist/IdeaBox-$VERSION-x86_64.AppImage"
echo "==> Building $OUT"
# ARCH is set so the AppImage is named/la belled x86_64 on any host arch.
ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 "$TOOL" "$APPDIR" "$OUT"
chmod +x "$OUT"
ls -lh "$OUT"
