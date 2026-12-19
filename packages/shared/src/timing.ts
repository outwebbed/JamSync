import { BEATS_PER_BAR, MAX_BPM, MIN_BPM } from "./types.js";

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
