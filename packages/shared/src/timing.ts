import {
  BEATS_PER_BAR,
  MAX_BPM,
  MAX_QUANTIZE_SWING,
  MIDI_QUANTIZE_BEATS,
  MIN_BPM,
  MIN_QUANTIZE_SWING,
  type MidiNote,
  type MidiQuantizeGrid,
} from "./types.js";

/**
 * Convert musical beats (quarter notes in 4/4) to seconds at the given BPM.
 */
export function beatsToSeconds(beats: number, bpm: number): number {
  const safeBpm = clampBpm(bpm);
  return (beats * 60) / safeBpm;
}

/**
 * Convert elapsed seconds to musical beats (quarter notes in 4/4) at the given BPM.
 */
export function secondsToBeats(seconds: number, bpm: number): number {
  const safeBpm = clampBpm(bpm);
  return (seconds * safeBpm) / 60;
}

/**
 * Clamp BPM to the supported session range (60–180).
 */
export function clampBpm(bpm: number): number {
  if (!Number.isFinite(bpm)) return 110;
  return Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(bpm)));
}

/**
 * Total number of quarter-note beats in a loop of `loopBars` bars (4/4 time).
 */
export function totalLoopBeats(loopBars: number): number {
  return Math.max(1, loopBars) * BEATS_PER_BAR;
}

/**
 * Duration of one full loop in seconds.
 */
export function loopDurationSeconds(loopBars: number, bpm: number): number {
  return beatsToSeconds(totalLoopBeats(loopBars), bpm);
}

/**
 * Snap a beat value to the nearest grid division (default 0.5 beat = eighth note).
 */
export function quantizeBeat(beat: number, gridSize = 0.5): number {
  if (gridSize <= 0) return beat;
  return Math.round(beat / gridSize) * gridSize;
}

/**
 * Clamp MIDI quantize swing percentage to [0, 75].
 * 0% = straight, 50% = classic MPC pocket, 66–67% = triplet shuffle, 75% = heavy shuffle.
 */
export function clampQuantizeSwing(swingPct: number): number {
  if (!Number.isFinite(swingPct)) return MIN_QUANTIZE_SWING;
  return Math.min(
    MAX_QUANTIZE_SWING,
    Math.max(MIN_QUANTIZE_SWING, Math.round(swingPct))
  );
}

/**
 * Non-destructively quantize a clip's MIDI notes onto a standardized beat grid
 * ("1/4", "1/8", or "1/16") with optional swing (0–75%) on odd subdivisions.
 *
 * - Keeps every note strictly inside [0, clipDurationBeats).
 * - Preserves note durations/velocities while deduping same-pitch collisions
 *   at the same quantized onset and trimming same-pitch overlaps cleanly.
 */
export function quantizeMidiNotes(
  notes: readonly MidiNote[],
  grid: MidiQuantizeGrid,
  clipDurationBeats: number,
  swingPct = 0
): MidiNote[] {
  if (notes.length === 0) return [];
  const step = MIDI_QUANTIZE_BEATS[grid];
  const safeDuration = Math.max(0.25, clipDurationBeats);
  const clampedSwing = clampQuantizeSwing(swingPct);
  const swingDelayBeats = (clampedSwing / 100) * (step * 0.5);
  const maxGridSlot = Math.max(0, Math.floor((safeDuration - 0.001) / step));
  const slotStartBeat = (slot: number) =>
    slot * step + (slot % 2 === 1 ? swingDelayBeats : 0);

  const snapped = notes.map((n) => {
    const rawSlot = Math.max(0, Math.round(n.timeBeat / step));
    let slot = Math.min(maxGridSlot, rawSlot);
    // Keep onsets on an in-bounds grid/swung point without pulling valid grid
    // onsets off-grid; if swing pushes an odd slot past the clip end, step back
    // to the preceding in-bounds grid slot.
    while (slot > 0 && slotStartBeat(slot) >= safeDuration - 1e-4) {
      slot -= 1;
    }
    const timeBeat = Number(Math.max(0, slotStartBeat(slot)).toFixed(4));
    const remaining = Math.max(0.01, safeDuration - timeBeat);
    const durationBeats = Number(
      Math.min(remaining, Math.max(0.01, n.durationBeats)).toFixed(4)
    );
    const velocity = Number(
      Math.min(1, Math.max(0.01, n.velocity)).toFixed(2)
    );
    return {
      note: n.note,
      timeBeat,
      durationBeats,
      velocity,
    };
  });

  // Sort deterministically by onset, pitch, then strongest velocity first.
  snapped.sort((a, b) => {
    if (a.timeBeat !== b.timeBeat) return a.timeBeat - b.timeBeat;
    if (a.note !== b.note) return a.note < b.note ? -1 : 1;
    return b.velocity - a.velocity;
  });

  // Deduplicate same-pitch collisions landing on the exact same snapped onset
  // (e.g., rapid 1/16 hits snapped to 1/4) so PolySynth doesn't stack identical voices.
  const deduped: MidiNote[] = [];
  const seenOnsets = new Map<string, MidiNote>();
  for (const n of snapped) {
    const key = `${n.note}@${Math.round(n.timeBeat * 2000)}`;
    const prev = seenOnsets.get(key);
    if (prev) {
      prev.durationBeats = Math.max(prev.durationBeats, n.durationBeats);
      prev.velocity = Math.max(prev.velocity, n.velocity);
    } else {
      const copy = { ...n };
      deduped.push(copy);
      seenOnsets.set(key, copy);
    }
  }

  // Trim same-pitch overlaps so an earlier note releases cleanly before the next attack.
  const lastByPitch = new Map<string, MidiNote>();
  for (const n of deduped) {
    const prev = lastByPitch.get(n.note);
    if (prev && prev.timeBeat + prev.durationBeats > n.timeBeat - 0.02) {
      prev.durationBeats = Number(
        Math.max(0.01, n.timeBeat - prev.timeBeat - 0.02).toFixed(4)
      );
    }
    lastByPitch.set(n.note, n);
  }

  return deduped;
}

/**
 * Clamp a clip's startBeat so it stays within [0, maxStartBeat].
 * Keeps at least 0.5 beat inside the loop if clip is longer than loop.
 */
export function clampClipStartBeat(
  startBeat: number,
  durationBeats: number,
  loopBars: number,
  gridSize = 0.5
): number {
  const loopLength = totalLoopBeats(loopBars);
  const maxStart = Math.max(0, loopLength - Math.min(durationBeats, loopLength));
  const snapped = quantizeBeat(startBeat, gridSize);
  return Math.min(maxStart, Math.max(0, snapped));
}

/**
 * Format a 0-based beat index as 1-based "Bar.Beat" (e.g., beat 0 -> "1.1", beat 4 -> "2.1").
 */
export function formatBarBeat(beat: number): string {
  const safeBeat = Math.max(0, beat);
  const bar = Math.floor(safeBeat / BEATS_PER_BAR) + 1;
  const beatInBar = Math.floor(safeBeat % BEATS_PER_BAR) + 1;
  return `${bar}.${beatInBar}`;
}

/**
 * Convert a 0-based beat offset into Tone.js Bars:Beats:Sixteenths transport notation.
 */
export function beatsToToneTime(beats: number): string {
  const safeBeats = Math.max(0, beats);
  const bars = Math.floor(safeBeats / BEATS_PER_BAR);
  const remAfterBars = safeBeats - bars * BEATS_PER_BAR;
  const wholeBeats = Math.floor(remAfterBars);
  const sixteenths = Number(((remAfterBars - wholeBeats) * 4).toFixed(4));
  return `${bars}:${wholeBeats}:${sixteenths}`;
}

/**
 * Parse a Tone.Transport.position string ("bars:beats:sixteenths") into 0-based beats.
 */
export function tonePositionToBeats(position: string): number {
  const parts = position.split(":").map((part) => Number.parseFloat(part));
  if (parts.length < 2 || parts.some((n) => Number.isNaN(n))) {
    return 0;
  }
  const bars = parts[0] ?? 0;
  const beats = parts[1] ?? 0;
  const sixteenths = parts[2] ?? 0;
  return bars * BEATS_PER_BAR + beats + sixteenths / 4;
}
