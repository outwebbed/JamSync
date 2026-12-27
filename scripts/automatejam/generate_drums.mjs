import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SR = 48000;

function createRng(seed) {
  let state = seed >>> 0;
  let spare = null;
  function uniform() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function gaussian() {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = uniform();
    v = uniform();
    const mag = Math.sqrt(-2.0 * Math.log(u));
    spare = mag * Math.sin(2.0 * Math.PI * v);
    return mag * Math.cos(2.0 * Math.PI * v);
  }
  return { gaussian };
}

function addAt(buf, sampleIdx, sound, gain = 1.0) {
  if (sampleIdx >= buf.length) return;
  const end = Math.min(buf.length, sampleIdx + sound.length);
  for (let i = sampleIdx, j = 0; i < end; i++, j++) {
    buf[i] += sound[j] * gain;
  }
}

function synthKick(vel = 1.0) {
  const dur = 0.42;
  const n = Math.floor(dur * SR);
  const out = new Float32Array(n);
  const fStart = 155.0;
  const fEnd = 46.0;
  const tauF = 0.032;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const phase =
      2.0 * Math.PI * (fEnd * t + (fStart - fEnd) * tauF * (1.0 - Math.exp(-t / tauF)));
    const body = Math.sin(phase) * Math.exp(-t / 0.14);
    const attack = Math.min(1.0, t / 0.002);
    const click = Math.sin(2.0 * Math.PI * 1650.0 * t) * Math.exp(-t / 0.004) * 0.25;
    out[i] = Math.tanh((body * 0.95 + click) * attack * 1.45) * 0.85 * vel;
  }
  return out;
}

function synthSnare(rng, vel = 1.0, ghost = false) {
  const dur = ghost ? 0.14 : 0.26;
  const n = Math.floor(dur * SR);
  const hp = new Float64Array(n);
  const alpha = 0.86;
  let prevY = 0.0;
  let prevX = 0.0;
  for (let i = 0; i < n; i++) {
    const x = rng.gaussian();
    const y = alpha * (prevY + x - prevX);
    hp[i] = y;
    prevY = y;
    prevX = x;
  }
  const out = new Float32Array(n);
  const f0 = 210.0;
  const f1 = 145.0;
  const tau = 0.018;
  const bodyGain = ghost ? 0.30 : 0.45;
  const wireTau = ghost ? 0.045 : 0.095;
  const wireGain = ghost ? 0.45 : 0.65;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const phase = 2.0 * Math.PI * (f1 * t + (f0 - f1) * tau * (1.0 - Math.exp(-t / tau)));
    const body = Math.sin(phase) * Math.exp(-t / 0.055) * bodyGain;
    const lp =
      (i > 0 ? hp[i - 1] * 0.2 : 0) +
      hp[i] * 0.6 +
      (i + 1 < n ? hp[i + 1] * 0.2 : 0);
    const wires = lp * Math.exp(-t / wireTau) * wireGain;
    const attack = Math.min(1.0, t / 0.0015);
    out[i] = Math.tanh((body + wires) * 1.35) * 0.78 * vel * attack;
  }
  return out;
}

function synthHihat(rng, vel = 0.7, openHat = false, maxDur = null) {
  let dur = openHat ? 0.34 : 0.065;
  if (maxDur !== null) dur = Math.min(dur, maxDur);
  const n = Math.floor(dur * SR);
  const ratios = [205.3, 304.4, 369.6, 522.7, 540.0, 800.0];
  const raw = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let metal = 0.0;
    for (const f of ratios) {
      metal += Math.sign(Math.sin(2.0 * Math.PI * f * 6.0 * t));
    }
    metal /= ratios.length;
    raw[i] = metal * 0.42 + rng.gaussian() * 0.58;
  }
  const hp1 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    hp1[i] = raw[i] - (i > 0 ? raw[i - 1] : 0.0);
  }
  const out = new Float32Array(n);
  const tau = openHat ? 0.16 : 0.022;
  const fadeN = Math.min(n, Math.floor(0.012 * SR));
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const hp2 = hp1[i] - (i > 0 ? hp1[i - 1] : 0.0);
    let env = Math.exp(-t / tau);
    if (fadeN > 0 && i >= n - fadeN) {
      const frac = fadeN > 1 ? (i - (n - fadeN)) / (fadeN - 1) : 1.0;
      env *= 1.0 - frac;
    }
    const attack = Math.min(1.0, t / 0.001);
    out[i] = hp2 * env * attack * 0.34 * vel;
  }
  return out;
}

function synthClap(rng, vel = 0.85) {
  const dur = 0.22;
  const n = Math.floor(dur * SR);
  const diff = new Float64Array(n);
  let prev = 0.0;
  for (let i = 0; i < n; i++) {
    const cur = rng.gaussian();
    diff[i] = cur - prev;
    prev = cur;
  }
  const env = new Float64Array(n);
  for (const offsetMs of [0.0, 10.0, 20.0]) {
    const idx = Math.floor(offsetMs * 0.001 * SR);
    for (let i = idx; i < n; i++) {
      env[i] += Math.exp(-(i - idx) / SR / 0.010) * 0.65;
    }
  }
  const tailIdx = Math.floor(0.026 * SR);
  for (let i = tailIdx; i < n; i++) {
    env[i] += Math.exp(-(i - tailIdx) / SR / 0.068) * 0.85;
  }
  const kernel = [0.15, 0.35, 0.35, 0.15];
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let bp = 0.0;
    for (let k = 0; k < kernel.length; k++) {
      const idx = i + k - 1;
      if (idx >= 0 && idx < n) bp += diff[idx] * kernel[k];
    }
    out[i] = Math.tanh(bp * env[i] * 1.4) * 0.58 * vel;
  }
  return out;
}

function synthShaker(rng, vel = 0.5) {
  const dur = 0.055;
  const n = Math.floor(dur * SR);
  const out = new Float32Array(n);
  let prev = 0.0;
  for (let i = 0; i < n; i++) {
    const cur = rng.gaussian();
    const hp = cur - prev;
    prev = cur;
    const t = i / SR;
    const env = Math.pow(Math.sin(Math.PI * Math.min(1.0, t / dur)), 1.4);
    out[i] = hp * env * 0.18 * vel;
  }
  return out;
}

function synthCrash(rng, vel = 0.55) {
  const dur = 1.6;
  const n = Math.floor(dur * SR);
  const ratios = [312.0, 447.0, 619.0, 881.0];
  const out = new Float32Array(n);
  let prev = 0.0;
  for (let i = 0; i < n; i++) {
    const cur = rng.gaussian();
    const hp = cur - prev;
    prev = cur;
    const t = i / SR;
    let metal = 0.0;
    for (const f of ratios) metal += Math.sin(2.0 * Math.PI * f * 5.0 * t);
    metal /= ratios.length;
    const env = Math.exp(-t / 0.55) * Math.min(1.0, t / 0.004);
    out[i] = (hp * 0.72 + metal * 0.28) * env * 0.26 * vel;
  }
  return out;
}

function saveWav(filePath, buf) {
  let peak = 0.0;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]);
    if (a > peak) peak = a;
  }
  const scale = peak > 0.92 ? 0.92 / peak : 1.0;
  const dataBytes = buf.length * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SR, 24);
  wav.writeUInt32LE(SR * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < buf.length; i++) {
    const s = Math.max(-32768, Math.min(32767, Math.round(buf[i] * scale * 32767.0)));
    wav.writeInt16LE(s, 44 + i * 2);
  }
  fs.writeFileSync(filePath, wav);
  console.log(
    `Wrote ${filePath} (${buf.length} samples, ${(buf.length / SR).toFixed(3)}s, peak=${peak.toFixed(3)})`
  );
}

function parseArgs(argv) {
  const opts = {
    outDir: path.join(os.tmpdir(), "jamsync-automatejam"),
    bpm: 100,
    bars: 8,
    seed: 20261224,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--out-dir" && v) {
      opts.outDir = v;
      i++;
    } else if (k === "--bpm" && v) {
      opts.bpm = Number(v);
      i++;
    } else if (k === "--bars" && v) {
      opts.bars = Number(v);
      i++;
    } else if (k === "--seed" && v) {
      opts.seed = Number(v);
      i++;
    }
  }
  if (!Number.isFinite(opts.bpm) || opts.bpm < 60 || opts.bpm > 180) {
    throw new Error(`Invalid --bpm "${opts.bpm}". Expected 60..180.`);
  }
  if (!Number.isInteger(opts.bars) || ![2, 4, 8].includes(opts.bars)) {
    throw new Error(`Invalid --bars "${opts.bars}". Expected 2, 4, or 8.`);
  }
  return opts;
}

function main() {
  const args = parseArgs(process.argv);
  fs.mkdirSync(args.outDir, { recursive: true });
  const rng = createRng(args.seed);
  const beatSec = 60.0 / args.bpm;
  const totalBeats = args.bars * 4;
  const totalSamples = Math.round(totalBeats * beatSec * SR);
  const halfBar = Math.max(1, Math.floor(args.bars / 2));

  const beatSample = (beat) => Math.round(beat * beatSec * SR);

  // 1. Kick & Snare Groove
  const ks = new Float32Array(totalSamples);
  for (let bar = 0; bar < args.bars; bar++) {
    const b0 = bar * 4.0;
    addAt(ks, beatSample(b0 + 0.0), synthKick(1.0));
    addAt(ks, beatSample(b0 + 2.0), synthKick(0.88));
    addAt(
      ks,
      beatSample(b0 + 2.5),
      synthKick(bar === halfBar - 1 || bar === args.bars - 1 ? 0.82 : 0.76)
    );
    addAt(ks, beatSample(b0 + 1.0), synthSnare(rng, 0.92));
    addAt(ks, beatSample(b0 + 3.0), synthSnare(rng, 0.95));

    if (bar >= halfBar && bar < args.bars - 1) {
      addAt(ks, beatSample(b0 + 1.75), synthSnare(rng, 0.32, true));
    }
    if (bar === halfBar - 1) {
      addAt(ks, beatSample(b0 + 3.5), synthSnare(rng, 0.6, true));
      addAt(ks, beatSample(b0 + 3.75), synthSnare(rng, 0.82));
    }
    if (bar === args.bars - 1) {
      addAt(ks, beatSample(b0 + 3.25), synthSnare(rng, 0.55, true));
      addAt(ks, beatSample(b0 + 3.5), synthSnare(rng, 0.75));
      addAt(ks, beatSample(b0 + 3.75), synthSnare(rng, 0.96));
    }
  }
  saveWav(path.join(args.outDir, "drums_kick_snare.wav"), ks);

  // 2. Hi-Hats, Clap & Shaker Lift
  const hp = new Float32Array(totalSamples);
  for (let bar = 0; bar < args.bars; bar++) {
    const b0 = bar * 4.0;
    if (bar === halfBar) {
      addAt(hp, beatSample(b0 + 0.0), synthCrash(rng, 0.65));
    }

    for (let eighth = 0; eighth < 8; eighth++) {
      const beat = b0 + eighth * 0.5;
      const isOpen = eighth === 7 && bar % 2 === 1 && bar < args.bars - 1;
      if (isOpen) {
        addAt(hp, beatSample(beat), synthHihat(rng, 0.78, true, beatSec * 0.48));
      } else {
        let vel = eighth % 2 === 0 ? 0.72 : 0.44;
        if (bar >= halfBar) vel *= 1.12;
        addAt(hp, beatSample(beat), synthHihat(rng, vel, false));
      }
    }

    if (bar >= halfBar) {
      addAt(hp, beatSample(b0 + 1.0), synthClap(rng, 0.72));
      addAt(hp, beatSample(b0 + 3.0), synthClap(rng, 0.8));
      for (let sixteenth = 0; sixteenth < 16; sixteenth++) {
        const beat = b0 + sixteenth * 0.25;
        const sVel =
          sixteenth % 4 === 2 ? 0.58 : sixteenth % 2 === 1 ? 0.34 : 0.42;
        addAt(hp, beatSample(beat), synthShaker(rng, sVel));
      }
    }
  }
  saveWav(path.join(args.outDir, "drums_hats_perc.wav"), hp);
}

main();
