/* =====================================================================
   ORBITAL SYNTH — station ambience generator
   Web Audio softsynth + scene presets + 8-bit visualizer
   ===================================================================== */

/* ---------- note -> frequency ---------- */
const NOTE_NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
const FLAT_TO_SHARP = { Db:'C#', Eb:'D#', Gb:'F#', Ab:'G#', Bb:'A#' };
function ntf(name) {
  const m = name.match(/^([A-G])([#b]?)(-?\d)$/);
  if (!m) throw new Error('bad note ' + name);
  let pitch = m[1] + m[2];
  if (m[2] === 'b') pitch = FLAT_TO_SHARP[pitch];
  const idx = NOTE_NAMES.indexOf(pitch);
  if (idx < 0) throw new Error('bad note ' + name);
  const oct = +m[3];
  const midi = (oct + 1) * 12 + idx;
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/* ---------- reverb impulse ---------- */
function makeImpulse(ctx, seconds, decay, rate) {
  rate = rate || ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const buf = ctx.createBuffer(2, len, rate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) {
      d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
  }
  return buf;
}

/* =====================================================================
   AudioEngine
   ===================================================================== */
class AudioEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.comp = null;
    this.analyser = null;
    this.reverb = null; this.reverbSend = null;
    this.delay = null; this.delayFb = null; this.delaySend = null;
    this.bus = null;
    this.nodes = [];
    this.scene = null;
    this.arpTimer = null;
    this.arpNext = 0; this.arpStep = 0;
    this.on = false;
    this.volume = 0.7;
    this.level = 0;
    this._freq = null; this._time = null;
  }

  async init() {
    if (this.ctx) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new Ctx({ sampleRate: 44100 });
    const ctx = this.ctx;

    this.master = ctx.createGain();
    this.master.gain.value = 0;
    this.comp = ctx.createDynamicsCompressor();
    this.comp.threshold.value = -16;
    this.comp.knee.value = 24;
    this.comp.ratio.value = 6;
    this.comp.attack.value = 0.01;
    this.comp.release.value = 0.2;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.82;
    this._freq = new Uint8Array(this.analyser.frequencyBinCount);
    this._time = new Uint8Array(this.analyser.frequencyBinCount);

    this.master.connect(this.comp);
    this.comp.connect(this.analyser);
    this.analyser.connect(ctx.destination);

    // reverb bus — ctx.sampleRate can disagree with ConvolverNode's
    // enforced rate on some hosts, so probe candidate rates and degrade
    // to a dry send if none are accepted.
    this.reverb = ctx.createConvolver();
    let impulse = null;
    for (const r of [ctx.sampleRate, 44100, 48000, 96000]) {
      try { this.reverb.buffer = makeImpulse(ctx, 3.4, 2.4, r); impulse = r; break; }
      catch (e) { /* rate rejected; try next */ }
    }
    this.reverbSend = ctx.createGain();
    this.reverbSend.gain.value = 0.35;
    if (impulse !== null) {
      this.reverbSend.connect(this.reverb);
      this.reverb.connect(this.master);
    } else {
      this.reverb = null;
      this.reverbSend.connect(this.master);
    }

    // delay bus
    this.delay = ctx.createDelay(2.0);
    this.delay.delayTime.value = 0.375;
    this.delayFb = ctx.createGain();
    this.delayFb.gain.value = 0.4;
    this.delaySend = ctx.createGain();
    this.delaySend.gain.value = 0;
    this.delaySend.connect(this.delay);
    this.delay.connect(this.delayFb);
    this.delayFb.connect(this.delay);
    this.delay.connect(this.master);
    this.delay.connect(this.reverbSend);
  }

  reg(node) { this.nodes.push(node); return node; }

  /* ---- power ---- */
  async powerOn() {
    await this.init();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    const t = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(t);
    this.master.gain.setValueAtTime(0.0001, t);
    this.master.gain.linearRampToValueAtTime(this.volume, t + 1.0);
    this.on = true;
  }
  powerOff() {
    if (!this.ctx) { this.on = false; return; }
    const t = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(t);
    this.master.gain.setValueAtTime(this.master.gain.value, t);
    this.master.gain.linearRampToValueAtTime(0, t + 0.4);
    this.stopAll();
    this.on = false;
  }
  setVolume(v) {
    this.volume = v;
    if (this.ctx && this.on) {
      const t = this.ctx.currentTime;
      this.master.gain.cancelScheduledValues(t);
      this.master.gain.setTargetAtTime(v, t, 0.03);
    }
  }

  /* ---- scene lifecycle ---- */
  start(scene) {
    if (!this.ctx) return;
    this.stopAll();
    const ctx = this.ctx;
    const bus = ctx.createGain();
    bus.gain.value = 0;
    bus.connect(this.master);
    bus.connect(this.reverbSend);
    bus.connect(this.delaySend);
    this.bus = bus;
    this.nodes = [bus];

    this.reverbSend.gain.value = scene.reverb ?? 0.35;
    this.delaySend.gain.value = scene.delay ?? 0;
    this.delay.delayTime.value = scene.delayTime ?? 0.375;
    this.delayFb.gain.value = scene.feedback ?? 0.4;

    scene.build(this);

    const t = ctx.currentTime;
    bus.gain.setValueAtTime(0, t + 0.02);
    bus.gain.linearRampToValueAtTime(1, t + 1.6);
    this.scene = scene;
    this.startArp(scene);
  }

  stopAll() {
    if (this.arpTimer) { clearInterval(this.arpTimer); this.arpTimer = null; }
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    if (this.bus) {
      this.bus.gain.cancelScheduledValues(t);
      this.bus.gain.setValueAtTime(this.bus.gain.value, t);
      this.bus.gain.linearRampToValueAtTime(0, t + 0.45);
    }
    const nodes = this.nodes; this.nodes = [];
    const bus = this.bus; this.bus = null;
    setTimeout(() => {
      nodes.forEach(n => { try { if (n.stop) n.stop(); } catch (e) {} try { n.disconnect(); } catch (e) {} });
      if (bus) { try { bus.disconnect(); } catch (e) {} }
    }, 520);
  }

  /* ---- scheduler ---- */
  startArp(scene) {
    if (!scene.arp) return;
    this.arpCfg = scene.arp;
    this.arpNext = this.ctx.currentTime + 0.12;
    this.arpStep = 0;
    this.arpTimer = setInterval(() => this._tick(), 25);
  }
  _tick() {
    if (!this.ctx || !this.arpCfg) return;
    const spb = 60 / this.arpCfg.tempo;
    const stepDur = spb / (this.arpCfg.div || 4);
    while (this.arpNext < this.ctx.currentTime + 0.12) {
      this.arpCfg.trigger(this.arpStep, this.arpNext, this);
      this.arpNext += stepDur;
      this.arpStep = (this.arpStep + 1) % (this.arpCfg.len || 16);
    }
  }

  /* =================================================================
     voice builders (sustained)
     ================================================================= */
  chord(cfg) {
    const ctx = this.ctx, bus = this.bus;
    const out = this.reg(ctx.createGain()); out.gain.value = 0;
    const filt = this.reg(ctx.createBiquadFilter());
    filt.type = cfg.filterType || 'lowpass';
    filt.frequency.value = cfg.filter ?? 2000;
    filt.Q.value = cfg.q ?? 0.8;
    filt.connect(out); out.connect(bus);
    const att = cfg.attack ?? 2.0;
    const per = (cfg.gain ?? 0.2) / cfg.notes.length;
    cfg.notes.forEach((f, i) => {
      const o = this.reg(ctx.createOscillator());
      o.type = cfg.type || 'sawtooth';
      o.frequency.value = f;
      o.detune.value = (i - (cfg.notes.length - 1) / 2) * (cfg.detune ?? 7);
      const g = this.reg(ctx.createGain()); g.gain.value = 0;
      o.connect(g); g.connect(filt); o.start();
      g.gain.setValueAtTime(0, ctx.currentTime + 0.05);
      g.gain.linearRampToValueAtTime(per, ctx.currentTime + att);
    });
    out.gain.setValueAtTime(0, ctx.currentTime + 0.05);
    out.gain.linearRampToValueAtTime(1, ctx.currentTime + Math.max(att, 1.5));
    if (cfg.filterLFO) {
      const l = this.reg(ctx.createOscillator()); l.frequency.value = cfg.filterLFO.rate;
      const lg = this.reg(ctx.createGain()); lg.gain.value = cfg.filterLFO.depth;
      l.connect(lg); lg.connect(filt.frequency); l.start();
    }
    if (cfg.gainLFO) {
      const l = this.reg(ctx.createOscillator()); l.frequency.value = cfg.gainLFO.rate;
      const lg = this.reg(ctx.createGain()); lg.gain.value = cfg.gainLFO.depth;
      l.connect(lg); lg.connect(out.gain); l.start();
    }
  }

  bass(cfg) {
    const ctx = this.ctx, bus = this.bus;
    const o = this.reg(ctx.createOscillator());
    o.type = cfg.type || 'sine'; o.frequency.value = cfg.freq;
    const g = this.reg(ctx.createGain()); g.gain.value = 0;
    o.connect(g); g.connect(bus); o.start();
    g.gain.setValueAtTime(0, ctx.currentTime + 0.05);
    g.gain.linearRampToValueAtTime(cfg.gain ?? 0.3, ctx.currentTime + 0.8);
    if (cfg.pulse) {
      const l = this.reg(ctx.createOscillator()); l.type = 'sine';
      l.frequency.value = cfg.pulse.rate;
      const lg = this.reg(ctx.createGain()); lg.gain.value = cfg.pulse.depth;
      l.connect(lg); lg.connect(g.gain); l.start();
    }
  }

  noiseVoice(cfg) {
    const ctx = this.ctx, bus = this.bus;
    const buf = ctx.createBuffer(2, ctx.sampleRate * 2, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    const src = this.reg(ctx.createBufferSource());
    src.buffer = buf; src.loop = true;
    const f = this.reg(ctx.createBiquadFilter());
    f.type = cfg.filter || 'lowpass';
    f.frequency.value = cfg.freq ?? 800;
    f.Q.value = cfg.q ?? 0.7;
    const g = this.reg(ctx.createGain()); g.gain.value = 0;
    src.connect(f); f.connect(g); g.connect(bus); src.start();
    g.gain.setValueAtTime(0, ctx.currentTime + 0.05);
    g.gain.linearRampToValueAtTime(cfg.gain ?? 0.05, ctx.currentTime + 2);
    if (cfg.lfo) {
      const l = this.reg(ctx.createOscillator()); l.frequency.value = cfg.lfo.rate;
      const lg = this.reg(ctx.createGain()); lg.gain.value = cfg.lfo.depth;
      l.connect(lg); lg.connect(f.frequency); l.start();
    }
    if (cfg.gainLFO) {
      const l = this.reg(ctx.createOscillator()); l.frequency.value = cfg.gainLFO.rate;
      const lg = this.reg(ctx.createGain()); lg.gain.value = cfg.gainLFO.depth;
      l.connect(lg); lg.connect(g.gain); l.start();
    }
  }

  /* =================================================================
     one-shot instruments (self-cleaning)
     ================================================================= */
  pluck(freq, time, dur, type = 'triangle', gain = 0.2, filterOpt = null) {
    const ctx = this.ctx, target = this.bus;
    const o = ctx.createOscillator(); o.type = type; o.frequency.value = freq;
    const g = ctx.createGain();
    if (filterOpt) {
      const f = ctx.createBiquadFilter();
      f.type = filterOpt.type || 'lowpass';
      f.frequency.value = filterOpt.freq;
      f.Q.value = filterOpt.q ?? 1;
      o.connect(f); f.connect(g);
    } else { o.connect(g); }
    g.connect(target);
    const a = Math.min(0.012, dur * 0.15);
    g.gain.setValueAtTime(0.0001, time);
    g.gain.linearRampToValueAtTime(gain, time + a);
    g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
    o.start(time); o.stop(time + dur + 0.03);
    o.onended = () => { try { g.disconnect(); } catch (e) {} try { o.disconnect(); } catch (e) {} };
  }

  noiseBurst(time, dur, filterType, freq, q, gain) {
    const ctx = this.ctx, target = this.bus;
    const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource(); src.buffer = buf;
    const f = ctx.createBiquadFilter(); f.type = filterType; f.frequency.value = freq; f.Q.value = q ?? 1;
    const g = ctx.createGain();
    src.connect(f); f.connect(g); g.connect(target);
    g.gain.setValueAtTime(gain, time);
    g.gain.exponentialRampToValueAtTime(0.0001, time + dur);
    src.start(time); src.stop(time + dur + 0.02);
    src.onended = () => { try { g.disconnect(); f.disconnect(); src.disconnect(); } catch (e) {} };
  }

  clang(freq, time) {
    const ctx = this.ctx, target = this.bus;
    // pitched metallic with pitch drop
    const o = ctx.createOscillator(); o.type = 'square';
    o.frequency.setValueAtTime(freq * 2, time);
    o.frequency.exponentialRampToValueAtTime(freq * 0.9, time + 0.12);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, time);
    g.gain.linearRampToValueAtTime(0.11, time + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, time + 0.4);
    o.connect(g); g.connect(target); o.start(time); o.stop(time + 0.45);
    o.onended = () => { try { g.disconnect(); o.disconnect(); } catch (e) {} };
    // inharmonic noise component
    this.noiseBurst(time, 0.22, 'bandpass', freq * 3.0, 8, 0.09);
  }

  /* ---- analyser read ---- */
  read() {
    if (!this.analyser) return null;
    this.analyser.getByteFrequencyData(this._freq);
    this.analyser.getByteTimeDomainData(this._time);
    // rms-ish level
    let s = 0;
    for (let i = 0; i < 64; i++) s += this._freq[i];
    this.level = this.level * 0.85 + (s / 64 / 255) * 0.15;
    return { freq: this._freq, time: this._time, level: this.level };
  }
}

/* =====================================================================
   SCENES
   ===================================================================== */
const SCENES = [
  /* 1 — CREW QUARTERS */
  {
    id: 'quarters', name: 'CREW QUARTERS', sub: 'DECK 4 · OFF-DUTY',
    accent: '#ffb347', reverb: 0.42, delay: 0.14, delayTime: 0.5, feedback: 0.34,
    status: 'ATMOSPHERE NOMINAL',
    build(e) {
      e.chord({ notes: [ntf('C2'), ntf('G2'), ntf('C3')], type: 'sawtooth', gain: 0.16, filter: 520, q: 1, detune: 8, filterLFO: { rate: 0.05, depth: 180 } });
      e.chord({ notes: [ntf('C4'), ntf('E4'), ntf('G4'), ntf('B4')], type: 'triangle', gain: 0.10, filter: 3000, detune: 4, attack: 4, gainLFO: { rate: 0.08, depth: 0.05 } });
      e.noiseVoice({ filter: 'highpass', freq: 900, gain: 0.028, lfo: { rate: 0.2, depth: 320 } });
    },
    arp: { tempo: 72, div: 4, len: 16, trigger(step, t, e) {
      const pat = [1,0,0,0, 0,1,0,0, 1,0,0,1, 0,0,1,0];
      if (!pat[step]) return;
      const S = [ntf('C4'),ntf('D4'),ntf('E4'),ntf('G4'),ntf('A4'),ntf('C5'),ntf('D5'),ntf('E5')];
      const f = S[(step * 2) % S.length];
      e.pluck(f, t, 0.7, 'triangle', 0.13, { type: 'lowpass', freq: 2400 });
      if (step % 5 === 0) e.pluck(f * 2, t, 0.5, 'sine', 0.06);
    }}
  },

  /* 2 — REACTOR CORE */
  {
    id: 'reactor', name: 'REACTOR CORE', sub: 'DECK -2 · CONTAINMENT',
    accent: '#ff5a4d', reverb: 0.28, delay: 0.05, delayTime: 0.3, feedback: 0.3,
    status: 'CORE STABLE · 84% OUTPUT',
    build(e) {
      e.chord({ notes: [ntf('C1'), ntf('C2')], type: 'sawtooth', gain: 0.22, filter: 320, q: 1.2, detune: 10, filterLFO: { rate: 0.3, depth: 130 } });
      e.bass({ freq: ntf('C1'), type: 'sine', gain: 0.28, pulse: { rate: 0.7, depth: 0.16 } });
      e.noiseVoice({ filter: 'lowpass', freq: 220, gain: 0.10, gainLFO: { rate: 0.6, depth: 0.06 } });
      e.noiseVoice({ filter: 'bandpass', freq: 120, q: 0.8, gain: 0.04, lfo: { rate: 0.25, depth: 60 } });
    },
    arp: { tempo: 100, div: 4, len: 16, trigger(step, t, e) {
      if (step % 4 === 0) e.pluck(ntf('C2'), t, 0.22, 'square', 0.18, { type: 'lowpass', freq: 420, q: 3 });
      if (step === 6 || step === 14) e.clang(ntf('C2'), t);
      if (step === 10) e.pluck(ntf('Eb2'), t, 0.3, 'sawtooth', 0.10, { type: 'lowpass', freq: 500 });
    }}
  },

  /* 3 — HYDROPONICS DECK */
  {
    id: 'hydro', name: 'HYDROPONICS', sub: 'DECK 3 · BIO DOME',
    accent: '#6dff9a', reverb: 0.5, delay: 0.26, delayTime: 0.45, feedback: 0.5,
    status: 'GROWTH CYCLE ACTIVE',
    build(e) {
      e.chord({ notes: [ntf('C3'), ntf('F3'), ntf('A3')], type: 'triangle', gain: 0.12, filter: 1800, detune: 6, filterLFO: { rate: 0.07, depth: 420 } });
      e.chord({ notes: [ntf('C4'), ntf('F4'), ntf('A4'), ntf('C5')], type: 'triangle', gain: 0.09, filter: 4000, detune: 4, attack: 5, gainLFO: { rate: 0.06, depth: 0.04 } });
      e.noiseVoice({ filter: 'bandpass', freq: 1200, q: 0.7, gain: 0.035, lfo: { rate: 0.15, depth: 650 } });
    },
    arp: { tempo: 96, div: 4, len: 16, trigger(step, t, e) {
      const S = [ntf('C5'),ntf('D5'),ntf('E5'),ntf('F#5'),ntf('G5'),ntf('A5'),ntf('B5'),ntf('C6')];
      if (Math.random() < 0.4) { const f = S[Math.floor(Math.random() * S.length)]; e.pluck(f, t, 0.9, 'triangle', 0.09, { type: 'lowpass', freq: 6000 }); }
      if (step % 8 === 3) e.pluck(S[0] * 2, t, 1.2, 'sine', 0.05);
    }}
  },

  /* 4 — DERELICT WING */
  {
    id: 'derelict', name: 'DERELICT WING', sub: 'DECK 7 · UNSTABLE',
    accent: '#84f0c8', reverb: 0.6, delay: 0.2, delayTime: 0.7, feedback: 0.55,
    status: 'WARNING · STRUCTURAL DRIFT',
    build(e) {
      e.chord({ notes: [ntf('C2'), ntf('C#2'), ntf('G2')], type: 'sawtooth', gain: 0.14, filter: 800, detune: 14, filterLFO: { rate: 0.03, depth: 320 } });
      e.chord({ notes: [ntf('C3'), ntf('C#3'), ntf('G3')], type: 'sawtooth', gain: 0.08, filter: 1400, detune: 10, attack: 6, gainLFO: { rate: 0.02, depth: 0.04 } });
      e.noiseVoice({ filter: 'bandpass', freq: 600, q: 1.2, gain: 0.05, lfo: { rate: 0.08, depth: 420 } });
    },
    arp: { tempo: 60, div: 4, len: 16, trigger(step, t, e) {
      const S = [ntf('C3'),ntf('D3'),ntf('Eb3'),ntf('G3'),ntf('Ab3'),ntf('C4')];
      if (Math.random() < 0.28) { const f = S[Math.floor(Math.random() * S.length)]; e.pluck(f, t, 1.6, 'triangle', 0.12, { type: 'lowpass', freq: 1400 }); }
      if (step === 7 && Math.random() < 0.5) e.pluck(ntf('C5'), t, 2.0, 'sine', 0.05);
    }}
  },

  /* 5 — DOCKING BAY */
  {
    id: 'docking', name: 'DOCKING BAY', sub: 'DECK 1 · AIRLOCK',
    accent: '#5aa9ff', reverb: 0.55, delay: 0.18, delayTime: 0.5, feedback: 0.4,
    status: 'BAY PRESSURIZED · STANDBY',
    build(e) {
      e.chord({ notes: [ntf('C2'), ntf('G2')], type: 'sawtooth', gain: 0.14, filter: 1200, detune: 6, filterLFO: { rate: 0.1, depth: 520 } });
      e.bass({ freq: ntf('C2'), type: 'square', gain: 0.20, pulse: { rate: 1.1, depth: 0.12 } });
      e.noiseVoice({ filter: 'bandpass', freq: 300, q: 0.6, gain: 0.055, lfo: { rate: 0.25, depth: 220 } });
    },
    arp: { tempo: 110, div: 4, len: 16, trigger(step, t, e) {
      const C = [ntf('C2'), ntf('E2'), ntf('G2')];
      const pat = [1,0,0,1, 0,1,0,0, 1,0,1,0, 0,1,0,1];
      if (pat[step]) e.clang(C[step % C.length], t);
      if (step === 0 || step === 8) e.noiseBurst(t, 0.3, 'bandpass', 180, 0.8, 0.06);
    }}
  },

  /* 6 — COMMAND BRIDGE */
  {
    id: 'bridge', name: 'COMMAND BRIDGE', sub: 'DECK 5 · CIC',
    accent: '#6fe6ff', reverb: 0.35, delay: 0.15, delayTime: 0.33, feedback: 0.3,
    status: 'ALL SYSTEMS GREEN · ON WATCH',
    build(e) {
      e.chord({ notes: [ntf('C2'), ntf('G2')], type: 'sine', gain: 0.10, gainLFO: { rate: 0.5, depth: 0.04 } });
      e.chord({ notes: [ntf('C4'), ntf('Eb4'), ntf('G4'), ntf('Bb4')], type: 'triangle', gain: 0.08, filter: 2200, detune: 4, attack: 3, gainLFO: { rate: 0.12, depth: 0.03 } });
      e.bass({ freq: ntf('C2'), type: 'sine', gain: 0.13, pulse: { rate: 1.5, depth: 0.08 } });
      e.noiseVoice({ filter: 'highpass', freq: 2200, gain: 0.018 });
    },
    arp: { tempo: 120, div: 4, len: 16, trigger(step, t, e) {
      const pat = [1,0,0,0, 0,0,1,0, 0,1,0,0, 1,0,0,1];
      if (pat[step]) e.pluck(ntf('C6'), t, 0.3, 'sine', 0.09);
      if (step === 6) e.pluck(ntf('E6'), t, 0.25, 'sine', 0.08);
      if (step === 14) { e.pluck(ntf('G5'), t, 0.12, 'sine', 0.10); e.pluck(ntf('C6'), t + 0.14, 0.12, 'sine', 0.10); }
      if (step % 4 === 0) e.pluck(ntf('C3'), t, 0.1, 'square', 0.05, { type: 'highpass', freq: 600 });
    }}
  },
];

/* =====================================================================
   Visualizer
   ===================================================================== */
function hexToRgb(h) {
  const m = h.replace('#', '');
  return { r: parseInt(m.slice(0,2),16), g: parseInt(m.slice(2,4),16), b: parseInt(m.slice(4,6),16) };
}

class Viz {
  constructor(canvas, engine) {
    this.cv = canvas; this.eng = engine;
    this.ctx = canvas.getContext('2d');
    this.PX = 4;
    this.bars = 64;
    this.stars = Array.from({ length: 90 }, () => ({
      x: Math.random(), y: Math.random() * 0.55,
      s: Math.random() < 0.2 ? 2 : 1, p: Math.random() * Math.PI * 2, sp: 0.4 + Math.random() * 1.2
    }));
    this.accent = { r: 77, g: 255, b: 176 };
    this.target = { ...this.accent };
    this.t = 0;
    this.resize();
    window.addEventListener('resize', () => this.resize());
  }
  setAccent(hex) { this.target = hexToRgb(hex); }
  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const r = this.cv.getBoundingClientRect();
    this.W = Math.max(320, r.width);
    this.H = Math.max(200, r.height);
    this.cv.width = Math.floor(this.W * dpr);
    this.cv.height = Math.floor(this.H * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.ctx.imageSmoothingEnabled = false;
  }
  lerp(a, b, t) { return a + (b - a) * t; }
  draw() {
    requestAnimationFrame(() => this.draw());
    this.t += 0.016;
    // morph accent
    this.accent.r = this.lerp(this.accent.r, this.target.r, 0.05);
    this.accent.g = this.lerp(this.accent.g, this.target.g, 0.05);
    this.accent.b = this.lerp(this.accent.b, this.target.b, 0.05);
    const ac = this.accent;
    const acc = `rgb(${ac.r|0},${ac.g|0},${ac.b|0})`;
    const accDim = `rgba(${ac.r|0},${ac.g|0},${ac.b|0},0.18)`;
    const accMid = `rgba(${ac.r|0},${ac.g|0},${ac.b|0},0.5)`;

    const ctx = this.ctx, W = this.W, H = this.H, PX = this.PX;
    const data = this.eng.read();
    const level = data ? data.level : 0;

    // bg
    ctx.fillStyle = '#03060a';
    ctx.fillRect(0, 0, W, H);

    // grid
    ctx.strokeStyle = accDim;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= W; x += 32) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); }
    for (let y = 0; y <= H; y += 32) { ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); }
    ctx.stroke();

    // stars
    for (const st of this.stars) {
      const tw = 0.5 + 0.5 * Math.sin(this.t * st.sp + st.p);
      const a = 0.25 + tw * 0.6 + level * 0.4;
      ctx.fillStyle = `rgba(${ac.r|0},${ac.g|0},${ac.b|0},${Math.min(1,a)})`;
      ctx.fillRect((st.x * W)|0, (st.y * H)|0, st.s, st.s);
    }

    // baseline
    const baseY = H * 0.92;
    ctx.strokeStyle = accMid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, baseY + 0.5); ctx.lineTo(W, baseY + 0.5); ctx.stroke();
    // ticks
    ctx.fillStyle = accMid;
    for (let x = 0; x < W; x += 16) ctx.fillRect(x, baseY + 2, 1, 3);

    if (data) {
      const freq = data.freq;
      // spectrum bars (bottom)
      const barW = W / this.bars;
      const maxH = baseY - H * 0.30;
      for (let i = 0; i < this.bars; i++) {
        const bin = Math.floor(2 + i * 6);
        let v = 0;
        for (let k = 0; k < 6; k++) v = Math.max(v, freq[bin + k] || 0);
        v = v / 255;
        const h = Math.round((Math.pow(v, 1.3) * maxH) / PX) * PX;
        if (h < PX) continue;
        const x = Math.round((i * barW) / PX) * PX;
        const bw = Math.max(PX, Math.round(barW / PX) * PX - PX);
        // body gradient by height
        ctx.fillStyle = accDim;
        ctx.fillRect(x, baseY - h, bw, h);
        ctx.fillStyle = acc;
        ctx.fillRect(x, baseY - h, bw, PX); // top cap bright
        // reflection
        ctx.fillStyle = `rgba(${ac.r|0},${ac.g|0},${ac.b|0},0.10)`;
        const rh = Math.min(h * 0.4, H - baseY - 4);
        for (let ry = 0; ry < rh; ry += PX) ctx.fillRect(x, baseY + 2 + ry, bw, PX - 1);
      }

      // oscilloscope
      const time = data.time;
      const cy = H * 0.30;
      const amp = H * 0.16;
      ctx.shadowColor = acc; ctx.shadowBlur = 8;
      ctx.fillStyle = acc;
      const N = 96;
      for (let i = 0; i < N; i++) {
        const idx = Math.floor((i / N) * time.length);
        const v = (time[idx] - 128) / 128;
        const x = Math.round((i / N) * W);
        const y = Math.round((cy + v * amp) / PX) * PX;
        ctx.fillRect(x, y, PX - 1, PX - 1);
      }
      ctx.shadowBlur = 0;
      // center line
      ctx.strokeStyle = accDim; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(0, cy + 0.5); ctx.lineTo(W, cy + 0.5); ctx.stroke();
    } else {
      ctx.fillStyle = accDim;
      ctx.font = "12px 'Press Start 2P', monospace";
      ctx.fillText('— SIGNAL OFFLINE —', W / 2 - 90, H / 2);
    }
  }
}

/* =====================================================================
   UI wiring
   ===================================================================== */
const engine = new AudioEngine();
let viz = null;
let selectedId = SCENES[0].id;

const $ = (s) => document.querySelector(s);

function renderScenes() {
  const list = $('#scene-list');
  list.innerHTML = '';
  SCENES.forEach((sc, i) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.className = 'scene-btn';
    btn.dataset.id = sc.id;
    btn.style.setProperty('--ac', sc.accent);
    btn.innerHTML =
      `<span class="idx">${String(i+1).padStart(2,'0')}</span>` +
      `<span class="swatch" style="background:${sc.accent}"></span>` +
      `<span class="meta"><span class="nm">${sc.name}</span><span class="sb">${sc.sub}</span></span>` +
      `<span class="pip"></span>`;
    btn.addEventListener('click', () => selectScene(sc.id, true));
    li.appendChild(btn);
    list.appendChild(li);
  });
}

function selectScene(id, autoplay) {
  selectedId = id;
  const sc = SCENES.find(s => s.id === id);
  document.querySelectorAll('.scene-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.id === id);
  });
  $('#stat-scene').textContent = sc.name;
  $('#stat-status').textContent = sc.status;
  $('#stat-sub').textContent = sc.sub;
  $('#hud-scene').textContent = sc.name;
  document.documentElement.style.setProperty('--accent', sc.accent);
  if (viz) viz.setAccent(sc.accent);
  if (autoplay && engine.on) engine.start(sc);
  if (autoplay && !engine.on) doPower(true, sc);
}

async function doPower(on, scene) {
  if (on) {
    await engine.powerOn();
    const sc = scene || SCENES.find(s => s.id === selectedId);
    engine.start(sc);
    $('#power').textContent = 'POWER · ON';
    $('#power').classList.add('on');
    $('#stat-power').textContent = 'ONLINE';
  } else {
    engine.powerOff();
    $('#power').textContent = 'POWER · OFF';
    $('#power').classList.remove('on');
    $('#stat-power').textContent = 'STANDBY';
  }
}

/* telemetry */
const TMPL = {
  o2: 98.4, temp: 21.6, pwr: 78, orbit: 412.3, grav: 0.98,
};
let tm = { ...TMPL };
function tickTelemetry() {
  const lvl = engine.level || 0;
  tm.o2 = clamp(tm.o2 + (Math.random()-0.5)*0.06, 96.5, 99.6);
  tm.temp = clamp(tm.temp + (Math.random()-0.5)*0.04, 20.4, 22.8);
  tm.pwr = clamp(70 + lvl*40 + (Math.random()-0.5)*1.5, 60, 99);
  tm.orbit = clamp(tm.orbit + (Math.random()-0.5)*0.02, 411.5, 413.2);
  $('#tm-o2').textContent = tm.o2.toFixed(1) + '%';
  $('#tm-temp').textContent = tm.temp.toFixed(1) + 'C';
  $('#tm-pwr').textContent = tm.pwr.toFixed(0) + '%';
  $('#tm-orbit').textContent = tm.orbit.toFixed(1) + ' KM';
}
function clamp(v,a,b){return Math.max(a,Math.min(b,v));}

/* boot */
function boot() {
  renderScenes();
  selectScene(SCENES[0].id, false);

  const cv = $('#viz');
  viz = new Viz(cv, engine);
  viz.setAccent(SCENES[0].accent);
  viz.draw();

  $('#power').addEventListener('click', () => doPower(!engine.on));
  $('#vol').addEventListener('input', (e) => { const v = +e.target.value / 100; engine.setVolume(v); $('#vol-val').textContent = e.target.value; });
  $('#vol').value = 70;

  setInterval(tickTelemetry, 900);
  tickTelemetry();

  const bootEl = $('#boot');
  bootEl.addEventListener('click', async () => {
    bootEl.classList.add('gone');
    await doPower(true, SCENES.find(s => s.id === selectedId));
    setTimeout(() => bootEl.remove(), 400);
  }, { once: true });
}

document.addEventListener('DOMContentLoaded', boot);
