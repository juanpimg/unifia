#!/usr/bin/env bash
# Build the UNIFIA promo: synthesized audio + frame capture + mp4 encode, in EN and ES.
set -euo pipefail
cd "$(dirname "$0")"

python3 tools/audio.py

for lang in en es; do
  node tools/render.mjs "$lang"
  ffmpeg -y -loglevel error \
    -framerate 30 -i "frames/$lang/%05d.jpg" \
    -i out/audio.wav \
    -c:v libx264 -pix_fmt yuv420p -crf 17 -preset medium \
    -c:a aac -b:a 192k -shortest \
    "out/unifia-promo-$lang.mp4"
  echo "rendered out/unifia-promo-$lang.mp4"
done
