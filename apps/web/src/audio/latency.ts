import * as Tone from "tone";
import { readPref, writePref } from "../prefs";
import { audioRecorder } from "./recorder";
import { PcmCapture } from "./pcmCapture";

const KEY = "jamsync_latency_offset_ms";
export const MAX_LATENCY_OFFSET_MS = 300;

export function clampOffsetMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.min(MAX_LATENCY_OFFSET_MS, Math.max(0, Math.round(ms)));
}

/** User calibration offset (ms) on top of the browser-reported latency. */
let offsetMs: number | null = null; // in-memory source of truth

export function getLatencyOffsetMs(): number {
  if (offsetMs === null) offsetMs = clampOffsetMs(Number(readPref(KEY) ?? 0));
  return offsetMs;
}

export function setLatencyOffsetMs(ms: number): number {
  const v = clampOffsetMs(ms);
  offsetMs = v;
  writePref(KEY, String(v)); // best effort; blocked storage keeps the memory value
  return v;
}

/** What the browser reports: input buffering (base) + output device latency. */
export function getReportedLatencySec(): number {
  // Tone's rawContext is a standardized-audio-context wrapper, which has no
  // outputLatency: that has to be read from the native context it wraps.
  const ctx = Tone.getContext().rawContext as unknown as {
    baseLatency?: number;
    outputLatency?: number;
    _nativeAudioContext?: { outputLatency?: number };
  };
  const output = ctx.outputLatency ?? ctx._nativeAudioContext?.outputLatency;
  return (ctx.baseLatency ?? 0) + (output ?? 0);
}

/** Total shift applied when placing a recorded take on the grid. */
export function getCompensationSec(): number {
  return getReportedLatencySec() + getLatencyOffsetMs() / 1000;
}

export interface CalibrationResult {
  roundTripMs: number;
  offsetMs: number;
}

const CLICKS = 4;
const SPACING_SEC = 0.7;
const WINDOW_SEC = 0.5;
const PRE_SEC = 0.15; // noise floor is measured just before each burst
const MIN_MATCHES = 3;
const MATCH_TOLERANCE_MS = 15;

/**
 * Plays clicks through the speakers, records them with the mic, and measures
 * the round trip. offset = round trip - browser-reported latency (clamped), so
 * reported + offset ~ the true round trip. Needs speakers audible to the mic.
 */
export async function calibrateLatency(): Promise<CalibrationResult> {
  if (!audioRecorder.beginCalibration()) {
    throw new Error("Stop recording before calibrating latency.");
  }
  let release: (() => void) | null = null;
  let capture: PcmCapture | null = null;
  const sources: AudioBufferSourceNode[] = [];
  let wasMuted: boolean | null = null;
  try {
    await Tone.start();
    const lease = await audioRecorder.leaseStream();
    release = lease.release;
    capture = await PcmCapture.create(lease.stream);
    const sr = capture.sampleRate;
    // 4 ms decaying noise burst: sharp onset, easy to find.
    const burst = new Float32Array(Math.round(sr * 0.004));
    for (let i = 0; i < burst.length; i++) {
      burst[i] = (Math.random() * 2 - 1) * (1 - i / burst.length);
    }
    // Silence everything the app plays (loop, metronome, synth) and send the
    // bursts straight to the hardware output, bypassing the muted master.
    wasMuted = Tone.getDestination().mute;
    Tone.getDestination().mute = true;
    const ctx = Tone.getContext().rawContext as AudioContext;
    const buffer = ctx.createBuffer(1, burst.length, ctx.sampleRate);
    buffer.copyToChannel(burst, 0);
    const t0 = Tone.now() + 0.5;
    const expected: number[] = [];
    for (let i = 0; i < CLICKS; i++) {
      const t = t0 + i * SPACING_SEC;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(t);
      sources.push(source);
      expected.push(Math.round(t * sr));
    }
    const lastFrame = expected[CLICKS - 1] ?? 0;
    await capture.waitForFrame(lastFrame + Math.round(sr * 0.6), 6000);

    const peakOf = (a: Float32Array) =>
      a.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    const delays: number[] = [];
    for (const start of expected) {
      const pre = Math.round(sr * PRE_SEC);
      const floor = peakOf(capture.slice(start - pre, pre));
      const win = capture.slice(start, Math.round(sr * WINDOW_SEC));
      const peak = peakOf(win);
      const minimum = Math.max(0.02, floor * 3);
      if (peak < minimum) continue; // nothing stands out of the noise
      const thr = Math.max(minimum, peak * 0.3);
      const idx = win.findIndex((v) => Math.abs(v) >= thr);
      if (idx >= 0) delays.push((idx / sr) * 1000);
    }
    // Our bursts all arrive after the same delay; unrelated sounds do not.
    const mid = [...delays].sort((a, b) => a - b)[Math.floor(delays.length / 2)] ?? 0;
    const matched = delays.filter((d) => Math.abs(d - mid) <= MATCH_TOLERANCE_MS);
    if (matched.length < MIN_MATCHES) {
      throw new Error(
        "Calibration could not pick out its clicks. Turn up the speakers, reduce other noise and keep the mic unmuted."
      );
    }
    matched.sort((a, b) => a - b);
    const roundTripMs = matched[Math.floor(matched.length / 2)] ?? 0;
    const newOffsetMs = setLatencyOffsetMs(
      roundTripMs - getReportedLatencySec() * 1000
    );
    return { roundTripMs: Math.round(roundTripMs), offsetMs: newOffsetMs };
  } finally {
    for (const s of sources) s.disconnect();
    if (wasMuted !== null) Tone.getDestination().mute = wasMuted;
    capture?.dispose();
    release?.(); // only our own lease
    audioRecorder.endCalibration();
  }
}
