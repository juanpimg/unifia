# UNIFIA promo video

24-second animated promo (16:9, 1920x1080, 30 fps) showing the pain of
switching between OpenCode and DeepSeek UIs, then both merging into Unifia.
Two cuts: English and Spanish.

## Outputs

- `out/unifia-promo-en.mp4` - English overlays
- `out/unifia-promo-es.mp4` - Spanish overlays
- `out/audio.wav` - synthesized soundtrack (shared by both cuts)

## How it works

- `src/index.html` + `src/style.css` + `src/scene.js`: a deterministic GSAP
  timeline. `window.seek(t)` renders any exact time; copy is localized with
  `?lang=en|es`.
- `tools/render.mjs`: serves the folder, drives headless Chrome (puppeteer-core
  with the system Chrome) and captures every frame as JPEG.
- `tools/audio.py`: synthesizes the soundtrack with numpy (accelerating ticks,
  hard silence at the cut, riser + impact boom, calm pad) and writes WAV.
- `build.sh`: audio + both frame renders + ffmpeg encode/mux.

## Rebuild

```sh
npm install
./build.sh
```

Stills for quick review:

```sh
node tools/render.mjs en --stills 2,10,13.5,15.5,19,21.5
```

## Notes

- No external media: all visuals are HTML/CSS/SVG and the audio is synthesized.
- The UI mockups are stylized, not real OpenCode/DeepSeek screenshots.
- Music/voice can be swapped for a licensed track or ElevenLabs later.
