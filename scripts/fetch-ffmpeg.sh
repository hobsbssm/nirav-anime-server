#!/usr/bin/env bash
# Fetch a static ffmpeg for the AI scene-cut analysis («قسم القص والحجب»).
# Render's Node runtime has no ffmpeg. This runs as the build command;
# it must NEVER fail the deploy — if the download fails, the server
# still starts and analysis reports 'no_ffmpeg' (and retries a lazy
# runtime download on first use, see src/analyze.js).
set -u
cd "$(dirname "$0")/.." || exit 0
if [ -x bin/ffmpeg ]; then echo "[build] ffmpeg already present"; exit 0; fi
URL="${ANALYSIS_FFMPEG_URL:-https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz}"
mkdir -p bin
echo "[build] fetching static ffmpeg from $URL"
if curl -fsSL --max-time 300 "$URL" -o /tmp/ffmpeg.tar.xz \
   && tar -xJf /tmp/ffmpeg.tar.xz -C bin --strip-components=1 --wildcards '*/ffmpeg' \
   && chmod +x bin/ffmpeg; then
  ./bin/ffmpeg -version | head -1 || true
  echo "[build] ffmpeg ready"
else
  echo "[build] WARNING: ffmpeg fetch failed — analysis will report no_ffmpeg"
  rm -f bin/ffmpeg
fi
rm -f /tmp/ffmpeg.tar.xz
exit 0
