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
  const ctx = Tone.getContext().rawContext as AudioContext;
  return (ctx.baseLatency ?? 0) + (ctx.outputLatency ?? 0);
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
  const players: Tone.Player[] = [];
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
    const buffer = Tone.ToneAudioBuffer.fromArray(burst);
    const t0 = Tone.now() + 0.5;
    const expected: number[] = [];
    for (let i = 0; i < CLICKS; i++) {
      const t = t0 + i * SPACING_SEC;
      const player = new Tone.Player(buffer).toDestination();
      player.start(t);
      players.push(player);
      expected.push(Math.round(t * sr));
    }
    const lastFrame = expected[CLICKS - 1] ?? 0;
    await capture.waitForFrame(lastFrame + Math.round(sr * 0.6), 6000);

    const delays: number[] = [];
    for (const start of expected) {
      const win = capture.slice(start, Math.round(sr * 0.5));
      let peak = 0;
      for (const v of win) peak = Math.max(peak, Math.abs(v));
      if (peak < 0.02) continue; // nothing audible in this window
      const thr = peak * 0.3;
      const idx = win.findIndex((v) => Math.abs(v) >= thr);
      if (idx >= 0) delays.push((idx / sr) * 1000);
    }
    if (delays.length < 2) {
      throw new Error(
        "Calibration heard no clicks. Turn up the speakers and keep the mic unmuted."
      );
    }
    delays.sort((a, b) => a - b);
    const roundTripMs = delays[Math.floor(delays.length / 2)] ?? 0;
    const newOffsetMs = setLatencyOffsetMs(
      roundTripMs - getReportedLatencySec() * 1000
    );
    return { roundTripMs: Math.round(roundTripMs), offsetMs: newOffsetMs };
  } finally {
    for (const p of players) p.dispose();
    capture?.dispose();
    release?.(); // only our own lease
    audioRecorder.endCalibration();
  }
}
