#!/usr/bin/env python3
"""Synthesize the 24s soundtrack for the UNIFIA promo (no external assets needed).

Tension ticks accelerate through the switching/chaos scenes, hard silence at the
cut, a riser + impact boom when the two panels merge, then a warm A-add9 pad.
"""
import json
import wave
from pathlib import Path

import numpy as np

SR = 48000
ROOT = Path(__file__).resolve().parent.parent
DATA = json.loads((ROOT / "timeline.json").read_text())
DUR = DATA["duration"]
B = DATA["beats"]
N = int(SR * DUR)
rng = np.random.default_rng(42)

mix = np.zeros((N, 2))


def place(t0, sig, gain=1.0, pan=0.0):
    i0 = int(t0 * SR)
    if i0 >= N or i0 < 0:
        return
    n = min(len(sig), N - i0)
    l = np.cos((pan + 1) * np.pi / 4)
    r = np.sin((pan + 1) * np.pi / 4)
    mix[i0:i0 + n, 0] += sig[:n] * gain * l
    mix[i0:i0 + n, 1] += sig[:n] * gain * r


def t_axis(d):
    return np.arange(int(SR * d)) / SR


def env_exp(d, decay):
    return np.exp(-t_axis(d) * decay)


def sine(freq, d):
    return np.sin(2 * np.pi * freq * t_axis(d))


def sweep(f0, f1, d, curve=1.0):
    t = t_axis(d)
    p = (t / d) ** curve
    f = f0 + (f1 - f0) * p
    phase = 2 * np.pi * np.cumsum(f) / SR
    return np.sin(phase)


def lowpass(sig, cutoff):
    spec = np.fft.rfft(sig)
    freqs = np.fft.rfftfreq(len(sig), 1 / SR)
    spec *= 1 / (1 + (freqs / cutoff) ** 2)
    return np.fft.irfft(spec, len(sig))


def bandpass(sig, lo, hi):
    spec = np.fft.rfft(sig)
    freqs = np.fft.rfftfreq(len(sig), 1 / SR)
    mask = (1 / (1 + (lo / np.maximum(freqs, 1e-6)) ** 4)) * (1 / (1 + (freqs / hi) ** 4))
    return np.fft.irfft(spec * mask, len(sig))


def click(freq=1400, d=0.03, decay=140):
    n = rng.standard_normal(int(SR * d))
    n = bandpass(n, freq * 0.7, freq * 2.2)
    return n * env_exp(d, decay)


def tick(freq, d=0.035, decay=120):
    s = sine(freq, d) * env_exp(d, decay) * 0.6
    s += click(freq * 1.4, d, decay * 1.2) * 0.5
    return s


def bell(freq, d=0.9, decay=5):
    s = sine(freq, d) * env_exp(d, decay)
    s += sine(freq * 2.01, d) * env_exp(d, decay * 1.6) * 0.4
    s += sine(freq * 3.02, d) * env_exp(d, decay * 2.2) * 0.15
    return s


def boom(d=1.8):
    s = sweep(120, 36, d, curve=0.55) * env_exp(d, 2.6)
    thump = lowpass(rng.standard_normal(int(SR * 0.25)), 180) * env_exp(0.25, 30)
    s[: len(thump)] += thump * 1.4
    return s


def whoosh(d, lo=300, hi=2500, rise=True):
    n = rng.standard_normal(int(SR * d))
    n = bandpass(n, lo, hi)
    t = t_axis(d)
    env = (t / d) ** 2 if rise else np.exp(-t * 6)
    return n * env


# ---------- intro drone ----------
drone_d = B["cut"]
drone = (sine(55, drone_d) * 0.5 + sine(82.5, drone_d) * 0.25 + sine(110, drone_d) * 0.15)
env = np.ones(len(drone))
fade = int(SR * 0.8)
env[:fade] = np.linspace(0, 1, fade)
env[-fade:] = np.linspace(1, 0, fade)
place(0.0, drone * env, gain=0.055)

# ---------- UI pops ----------
place(0.5, bell(1318.5, 0.25, 12), gain=0.10, pan=-0.4)
place(0.7, bell(1760.0, 0.25, 12), gain=0.08, pan=0.4)

# ---------- accelerating ticks ----------
t, interval, i = B["switching"], 0.42, 0
while t < B["cut"]:
    p = (t - B["switching"]) / (B["cut"] - B["switching"])
    place(t, tick(900 + 900 * p), gain=0.07 + 0.20 * p, pan=(-0.3 if i % 2 else 0.3))
    interval = max(0.075, interval * 0.94)
    t += interval
    i += 1

# ---------- typing clusters ----------
t = 2.0
gap = 0.8
while t < 10.2:
    for k in range(5):
        place(t + k * 0.045, click(1000 + rng.random() * 500, 0.025, 160), gain=0.06 + 0.05 * (t / 10.5), pan=rng.uniform(-0.5, 0.5))
    gap = max(0.3, gap * 0.9)
    t += gap

# ---------- chaos extras ----------
for w in (7.6, 8.3, 9.0):
    place(w, bell(880, 0.5, 8), gain=0.11, pan=0.2)
    place(w + 0.12, bell(1320, 0.45, 9), gain=0.08, pan=-0.2)

t = B["chaos"]
while t < B["cut"]:
    place(t, sine(58, 0.16) * env_exp(0.16, 24), gain=0.30)
    t += 0.42

# riser into the cut
riser_d = 0.9
place(B["cut"] - riser_d, whoosh(riser_d, 300, 3500, rise=True), gain=0.30)

# ---------- merge riser ----------
IMPACT = B["merge"] + 1.85
merge_riser_d = IMPACT - B["merge"]
place(B["merge"], whoosh(merge_riser_d, 200, 2200, rise=True), gain=0.26)
place(B["merge"] + 0.3, sweep(180, 720, 1.2) * np.linspace(0, 1, int(SR * 1.2)) ** 2, gain=0.05)

# ---------- impact ----------
place(IMPACT, boom(), gain=0.85)
shimmer_d = 1.6
shimmer = (sine(1760, shimmer_d) + sine(2217, shimmer_d) * 0.7 + sine(2637, shimmer_d) * 0.5)
place(IMPACT + 0.05, shimmer * env_exp(shimmer_d, 2.4), gain=0.05, pan=0.2)

# ---------- calm pad (A add9) ----------
pad_start = B["merge"] + 2.0
pad_d = DUR - pad_start
chord = [110.0, 164.81, 220.0, 277.18, 329.63, 493.88]
pad = np.zeros(int(SR * pad_d))
for f in chord:
    for det in (-0.0015, 0.0015):
        pad += np.sin(2 * np.pi * f * (1 + det) * t_axis(pad_d)) * 0.16
trem = 1 + 0.06 * np.sin(2 * np.pi * 0.12 * t_axis(pad_d))
env = np.ones(len(pad))
a = int(SR * 2.2)
env[:a] = np.linspace(0, 1, a) ** 1.5
rel = int(SR * 1.6)
env[-rel:] *= np.linspace(1, 0, rel)
pad *= env * trem
place(pad_start, pad, gain=0.10)

# ---------- calm typing ----------
for k in range(30):
    place(14.2 + k * 0.05, click(1100 + rng.random() * 300, 0.02, 200), gain=0.018, pan=0.1)

# ---------- end chime ----------
place(B["endcard"] + 0.2, bell(659.25, 1.1, 4), gain=0.12, pan=-0.15)
place(B["endcard"] + 0.45, bell(987.77, 1.0, 4.5), gain=0.09, pan=0.15)
place(B["endcard"] + 0.7, bell(1318.5, 0.8, 5), gain=0.06, pan=0.05)
place(B["endcard"], boom(1.2), gain=0.10)

# ---------- master ----------
mix = lowpass(mix.T, 16000).T if False else mix  # no-op, keep simple
peak = np.max(np.abs(mix))
mix = mix / peak * 0.85
mix = np.tanh(mix * 1.05) / np.tanh(1.05) * 0.85

out = (np.clip(mix, -1, 1) * 32767).astype(np.int16)
dest = ROOT / "out" / "audio.wav"
dest.parent.mkdir(parents=True, exist_ok=True)
with wave.open(str(dest), "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(out.tobytes())
print(f"wrote {dest} ({DUR}s, peak normalized)")
