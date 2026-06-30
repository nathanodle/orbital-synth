# ORBITAL SYNTH

An 8-bit space-station ambient softsynth that runs in the browser. Pick a scene,
hit power, and let the station hum. Built entirely on the Web Audio API — no
samples, no build step, no dependencies.

A pure-synthesis ambient generator for a game set on a space station: six
selectable "scenes," each a different location with its own sonic character,
color identity, and status readout. A CRT-styled audio visualizer reacts to the
live FFT + oscilloscope output.

## Run it

It's three static files. Serve the directory with anything:

```bash
cd station-synth
python3 -m http.server 8765 --bind 0.0.0.0
```

Then open `http://localhost:8765/`.

To expose it on your LAN (so other devices can reach it), bind to
`0.0.0.0` as above and visit `http://<your-ip>:8765/` from a phone or
laptop on the same network.

> Audio requires a click to initialize (browser autoplay policy). Click the
> boot overlay to cold-start the audio subsystem.

## Scenes

| # | Scene | Vibe |
|---|-------|------|
| 1 | Crew Quarters | warm pads, gentle arpeggio |
| 2 | Reactor Core | sub drone, pulsing bass, metallic clangs |
| 3 | Hydroponics | lush triangle pads, randomized sparkles |
| 4 | Derelict Wing | detuned dissonant drone, drifting plucks |
| 5 | Docking Bay | clang sequence, airlock noise bursts |
| 6 | Command Bridge | tight sine arpeggio, clean watch-stand tone |

Each scene recolors the entire interface and visualizer to its accent color.

## How it works

```
[scene bus] ─┬─► master ─► compressor ─► analyser ─► destination
             ├─► reverbSend ─► convolver ─► master
             └─► delaySend  ─► delay ◄─► feedback ─► master
```

- **Synthesis** — oscillators (saw/triangle/sine/square), sub bass, filtered
  noise beds, and LFO-driven filter + amplitude sweeps. All deterministic
  except where a scene deliberately randomizes (e.g. Hydroponics sparkles).
- **Effects** — a global convolution reverb and a feedback delay, both driven
  by per-scene send levels. A pluck automatically inherits the scene's reverb
  tail because it routes through the shared bus.
- **Scheduler** — a look-ahead arpeggio sequencer: a 25 ms poll schedules any
  steps falling within a 120 ms look-ahead window at their exact audio-clock
  time, so timing is sample-accurate rather than jittery JS-timer timing.
- **Voices** — three sustained builders (`chord`, `bass`, `noiseVoice`) tracked
  for cleanup, plus three self-cleaning one-shots (`pluck`, `noiseBurst`,
  `clang`). `clang` is a square-wave pitch drop paired with an inharmonic
  bandpass noise burst — the signature station clank.

Scenes are plain preset objects with a `build(engine)` method and an optional
`arp` block, so adding a new location is one object literal with no engine
changes.

## Files

- `index.html` — the 8-bit CRT interface
- `app.js` — the synth engine, scene presets, and visualizer
- `favicon.svg` — pixel-art station orb

## Tech

Vanilla JS, Web Audio API, Canvas 2D. No frameworks, no bundler, no npm.
