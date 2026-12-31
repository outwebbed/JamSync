import {
  BEATS_PER_BAR,
  DEFAULT_FREEJAM_SEGMENT_BARS,
  DEFAULT_SESSION_MODE,
  MAX_BPM,
  MAX_FREEJAM_BARS_CEILING,
  MAX_FREEJAM_SECONDS,
  MAX_QUANTIZE_SWING,
  MIDI_QUANTIZE_BEATS,
  MIN_BPM,
  MIN_QUANTIZE_SWING,
  type Clip,
  type ClipResizePatch,
  type FreeJamSegmentBars,
  type LiveRecordingAwareness,
  type MidiNote,
  type MidiQuantizeGrid,
  type SessionMode,
  type TimelineSnapBeats,
  type TimelineSnapGrid,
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
 * Coerce unknown persisted/synced session mode value to "syncloop" | "freejam".
 */
export function parseSessionMode(raw: unknown): SessionMode {
  return raw === "freejam" ? "freejam" : DEFAULT_SESSION_MODE;
}

/**
 * Coerce persisted/unknown FreeJam segment length option to 1 | 2 | 4 | 6 | 8 | "unbounded".
 */
export function parseFreeJamSegmentBars(raw: unknown): FreeJamSegmentBars {
  if (raw === "unbounded") return "unbounded";
  const num = typeof raw === "number" ? raw : Number(raw);
  if (num === 1 || num === 2 || num === 4 || num === 6 || num === 8) {
    return num;
  }
  return DEFAULT_FREEJAM_SEGMENT_BARS;
}

/**
 * Human-readable label for a FreeJam segment length option ("1b".."8b" or "Unbounded").
 */
export function formatFreeJamSegmentLabel(seg: FreeJamSegmentBars): string {
  return seg === "unbounded" ? "Unbounded" : `${seg}b`;
}

/**
 * Maximum whole 4/4 bars permitted in a 5-minute linear FreeJam session at `bpm`.
 */
export function maxFreeJamBars(bpm: number): number {
  const safeBpm = clampBpm(bpm);
  const bars = Math.floor(
    (MAX_FREEJAM_SECONDS * safeBpm) / (60 * BEATS_PER_BAR)
  );
  return Math.min(MAX_FREEJAM_BARS_CEILING, Math.max(32, bars));
}

/**
 * Compute visible timeline bars in FreeJam mode: starts at 16 bars and expands
 * in clean 4-bar increments ahead of the furthest active clip or live playhead,
 * capped at the 5-minute FreeJam ceiling.
 */
export function computeFreeJamTimelineBars(
  bpm: number,
  clips: ReadonlyArray<Pick<Clip, "startBeat" | "durationBeats" | "muted">>,
  playheadBeat = 0
): number {
  const cap = maxFreeJamBars(bpm);
  let furthestBeat = Number.isFinite(playheadBeat) ? Math.max(0, playheadBeat) : 0;
  for (const clip of clips) {
    // Include muted clips in visible geometry so muting a late clip never
    // shrinks the timeline and hides its individual unmute/delete controls.
    const endBeat = clip.startBeat + clip.durationBeats;
    if (Number.isFinite(endBeat) && endBeat > furthestBeat) {
      furthestBeat = endBeat;
    }
  }
  const runwayBeats = furthestBeat + BEATS_PER_BAR * 4;
  const bars = Math.ceil(runwayBeats / (BEATS_PER_BAR * 4)) * 4;
  return Math.min(cap, Math.max(16, bars));
}

/**
 * Compute exact bar span to render when exporting a linear FreeJam session so
 * exports end cleanly after the last audible clip instead of trailing silence.
 */
export function computeFreeJamExportBars(
  bpm: number,
  clips: ReadonlyArray<Pick<Clip, "startBeat" | "durationBeats" | "muted">>
): number {
  const cap = maxFreeJamBars(bpm);
  let furthestBeat = 0;
  for (const clip of clips) {
    if (clip.muted) continue;
    const endBeat = clip.startBeat + clip.durationBeats;
    if (Number.isFinite(endBeat) && endBeat > furthestBeat) {
      furthestBeat = endBeat;
    }
  }
  const bars = Math.ceil(furthestBeat / BEATS_PER_BAR);
  return Math.min(cap, Math.max(4, bars));
}

/**
 * Compute the ideal bar-aligned beat for a contributor clicking "Follow Live"
 * while a remote peer is actively recording in FreeJam mode.
 *
 * Jumps straight to the recorder's most recently committed segment behind the
 * active recording head (so the listener immediately hears the trailing segment
 * and rolls seamlessly into every new segment as it commits), or falls back to
 * the start of the active recording session when no segment has committed yet.
 */
export function computeFreeJamFollowBeat(
  liveRecording: Pick<
    LiveRecordingAwareness,
    "subtrackId" | "streamId" | "startBeat" | "sessionStartBeat" | "currentBeat"
  >,
  clips: ReadonlyArray<
    Pick<
      Clip,
      "subtrackId" | "startBeat" | "durationBeats" | "muted" | "freeJamStreamId"
    >
  >,
  bpm: number
): number {
  const maxBeats = totalLoopBeats(maxFreeJamBars(bpm));
  const maxTarget = Math.max(0, maxBeats - BEATS_PER_BAR);

  let latestCommitted: Pick<Clip, "startBeat" | "durationBeats"> | null = null;
  for (const clip of clips) {
    if (clip.muted || clip.subtrackId !== liveRecording.subtrackId) continue;
    if (liveRecording.streamId) {
      if (clip.freeJamStreamId !== liveRecording.streamId) continue;
    } else if (clip.startBeat < liveRecording.sessionStartBeat - 0.05) {
      continue;
    }
    if (clip.startBeat > liveRecording.currentBeat + 0.05) continue;
    if (
      !latestCommitted ||
      clip.startBeat > latestCommitted.startBeat
    ) {
      latestCommitted = clip;
    }
  }

  const rawTarget = latestCommitted
    ? latestCommitted.startBeat
    : Math.max(0, liveRecording.sessionStartBeat);
  const barAligned = Math.floor(Math.max(0, rawTarget) / BEATS_PER_BAR) * BEATS_PER_BAR;
  return Math.min(maxTarget, Math.max(0, barAligned));
}

/**
 * Format elapsed seconds as `M:SS` (e.g., 0:00 .. 5:00) for FreeJam transport UI.
 */
export function formatElapsedClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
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
      ...(n.tiedFromPrev && timeBeat <= 0.05 ? { tiedFromPrev: true } : {}),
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
      if (!n.tiedFromPrev) delete prev.tiedFromPrev;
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
 * Parse/format a timeline snap division ("1/4" = 1 beat, "1/8" = 0.5 beat, "1/16" = 0.25 beat).
 */
export function snapBeatsToGridLabel(beats: TimelineSnapBeats): TimelineSnapGrid {
  if (beats === 0.25) return "1/16";
  if (beats === 0.5) return "1/8";
  return "1/4";
}

export function nextTimelineSnapBeats(
  current: TimelineSnapBeats
): TimelineSnapBeats {
  if (current === 1) return 0.5;
  if (current === 0.5) return 0.25;
  return 1;
}

export function parseTimelineSnapBeats(
  raw: string | null | undefined
): TimelineSnapBeats {
  if (raw === "0.25" || raw === "1/16") return 0.25;
  if (raw === "0.5" || raw === "1/8") return 0.5;
  return 1;
}

/**
 * Clamp a clip's startBeat so it stays within [0, maxStartBeat].
 * Keeps at least 0.25 beat inside the loop if clip is longer than loop.
 */
export function clampClipStartBeat(
  startBeat: number,
  durationBeats: number,
  loopBars: number,
  gridSize = 1
): number {
  const loopLength = totalLoopBeats(loopBars);
  const maxStart = Math.max(0, loopLength - Math.min(durationBeats, loopLength));
  const snapped = quantizeBeat(startBeat, gridSize);
  return Number(Math.min(maxStart, Math.max(0, snapped)).toFixed(4));
}

/**
 * Original recorded length of a clip in beats before any user trimming or
 * stretch-looping. Legacy clips without `sourceDurationBeats` default to
 * their current `durationBeats`.
 */
export function getClipSourceDurationBeats(
  clip: Pick<Clip, "durationBeats" | "sourceDurationBeats">
): number {
  const raw =
    typeof clip.sourceDurationBeats === "number" &&
    Number.isFinite(clip.sourceDurationBeats) &&
    clip.sourceDurationBeats > 0
      ? clip.sourceDurationBeats
      : clip.durationBeats;
  return Math.max(0.25, raw);
}

/**
 * Non-destructive beat offset into the clip's original recording/MIDI data.
 */
export function getClipSourceOffsetBeats(
  clip: Pick<Clip, "durationBeats" | "sourceOffsetBeats" | "sourceDurationBeats">
): number {
  const sourceDur = getClipSourceDurationBeats(clip);
  const raw =
    typeof clip.sourceOffsetBeats === "number" &&
    Number.isFinite(clip.sourceOffsetBeats)
      ? clip.sourceOffsetBeats
      : 0;
  return Math.max(0, Math.min(Math.max(0, sourceDur - 0.25), raw));
}

/**
 * Beat origin within the clip's source where subsequent stretch-loop cycles
 * wrap back to. Defaults to `sourceOffsetBeats` unless preserved separately
 * (e.g. when splitting a stretched clip mid-cycle).
 */
export function getClipLoopStartBeats(
  clip: Pick<
    Clip,
    | "durationBeats"
    | "sourceOffsetBeats"
    | "sourceLoopStartBeats"
    | "sourceDurationBeats"
  >
): number {
  const sourceDur = getClipSourceDurationBeats(clip);
  if (
    typeof clip.sourceLoopStartBeats === "number" &&
    Number.isFinite(clip.sourceLoopStartBeats)
  ) {
    return Math.max(0, Math.min(Math.max(0, sourceDur - 0.25), clip.sourceLoopStartBeats));
  }
  return getClipSourceOffsetBeats(clip);
}

/**
 * Length in beats of the initial pass from `sourceOffsetBeats` to the end of
 * the source recording before the first stretch-loop wrap.
 */
export function getClipFirstCycleBeats(
  clip: Pick<Clip, "durationBeats" | "sourceOffsetBeats" | "sourceDurationBeats">
): number {
  const sourceDur = getClipSourceDurationBeats(clip);
  const offset = getClipSourceOffsetBeats(clip);
  return Math.max(0.25, Number((sourceDur - offset).toFixed(4)));
}

/**
 * Length in beats of each repeat cycle of the clip's source segment when
 * stretched beyond its first pass.
 */
export function getClipLoopCycleBeats(
  clip: Pick<
    Clip,
    | "durationBeats"
    | "sourceOffsetBeats"
    | "sourceLoopStartBeats"
    | "sourceDurationBeats"
  >
): number {
  const sourceDur = getClipSourceDurationBeats(clip);
  const loopStart = getClipLoopStartBeats(clip);
  return Math.max(0.25, Number((sourceDur - loopStart).toFixed(4)));
}

/** True when a clip has been stretched past its initial pass and self-loops. */
export function isClipSelfLooped(
  clip: Pick<
    Clip,
    | "durationBeats"
    | "sourceOffsetBeats"
    | "sourceLoopStartBeats"
    | "sourceDurationBeats"
  >
): boolean {
  const firstCycle = getClipFirstCycleBeats(clip);
  return clip.durationBeats > firstCycle + 1e-3;
}

/** True when a clip has been trimmed or stretched away from its original recording bounds. */
export function isClipResized(
  clip: Pick<
    Clip,
    | "durationBeats"
    | "sourceOffsetBeats"
    | "sourceLoopStartBeats"
    | "sourceDurationBeats"
  >
): boolean {
  const sourceDur = getClipSourceDurationBeats(clip);
  const offset = getClipSourceOffsetBeats(clip);
  const loopStart = getClipLoopStartBeats(clip);
  return (
    offset > 1e-3 ||
    loopStart > 1e-3 ||
    Math.abs(clip.durationBeats - sourceDur) > 1e-3
  );
}

export interface ComputeResizeInput {
  edge: "left" | "right";
  startBeat: number;
  durationBeats: number;
  sourceOffsetBeats?: number;
  sourceDurationBeats?: number;
  deltaBeats: number;
  loopBars: number;
  gridSize: number;
}

/**
 * Compute non-destructive left- or right-edge DAW clip resize bounds snapped to
 * `gridSize` (1/4 = 1 beat, 1/8 = 0.5 beat, 1/16 = 0.25 beat).
 *
 * - Right-edge drag shrinks/restores up to `sourceDurationBeats - sourceOffsetBeats`,
 *   and smoothly stretches beyond it (triggering automatic self-looping) up to `loopLen`.
 * - Left-edge drag trims inward (`sourceOffsetBeats` increases) or restores hidden
 *   leading material back toward `sourceOffsetBeats = 0`, never dragging past `0`.
 */
export function computeResizedClipBounds(
  input: ComputeResizeInput
): ClipResizePatch {
  const loopLen = totalLoopBeats(input.loopBars);
  const step = Math.max(0.25, input.gridSize);
  const minDur = Math.min(loopLen, step);
  const sourceDurationBeats = Number(
    getClipSourceDurationBeats(input).toFixed(4)
  );
  const sourceOffsetBeats = Number(
    getClipSourceOffsetBeats({
      durationBeats: input.durationBeats,
      sourceOffsetBeats: input.sourceOffsetBeats,
      sourceDurationBeats,
    }).toFixed(4)
  );

  if (input.edge === "right") {
    const rawEnd = input.startBeat + input.durationBeats + input.deltaBeats;
    const snappedEnd = quantizeBeat(rawEnd, step);
    const minEnd = Math.min(loopLen, input.startBeat + minDur);
    const clampedEnd = Math.min(loopLen, Math.max(minEnd, snappedEnd));
    const nextDuration = Number(
      Math.max(0.25, clampedEnd - input.startBeat).toFixed(4)
    );
    return {
      startBeat: Number(input.startBeat.toFixed(4)),
      durationBeats: nextDuration,
      sourceOffsetBeats,
      sourceDurationBeats,
    };
  }

  // Left-edge drag: keep clip end anchored while adjusting startBeat + sourceOffsetBeats.
  const clipEnd = Math.min(loopLen, input.startBeat + input.durationBeats);
  const rawStart = input.startBeat + input.deltaBeats;
  const snappedStart = quantizeBeat(rawStart, step);
  // Cannot reveal before beat 0 of the source recording, and cannot trim past source end - minDur,
  // while preserving an existing finer offset if the user switched to a coarser snap grid.
  const minStartBySource = input.startBeat - sourceOffsetBeats;
  const maxOffset = Math.max(sourceOffsetBeats, sourceDurationBeats - minDur);
  const maxStartBySource = input.startBeat + (maxOffset - sourceOffsetBeats);
  const minStart = Math.max(0, minStartBySource);
  const maxStart = Math.max(
    minStart,
    Math.min(clipEnd - minDur, maxStartBySource)
  );
  const clampedStart = Math.min(maxStart, Math.max(minStart, snappedStart));
  const shift = clampedStart - input.startBeat;
  if (Math.abs(shift) <= 1e-6) {
    return {
      startBeat: Number(input.startBeat.toFixed(4)),
      durationBeats: Number(input.durationBeats.toFixed(4)),
      sourceOffsetBeats,
      sourceDurationBeats,
    };
  }
  const nextOffset = Number(
    Math.min(maxOffset, Math.max(0, sourceOffsetBeats + shift)).toFixed(4)
  );
  const nextDuration = Number(Math.max(0.25, clipEnd - clampedStart).toFixed(4));

  return {
    startBeat: Number(clampedStart.toFixed(4)),
    durationBeats: nextDuration,
    sourceOffsetBeats: nextOffset,
    sourceDurationBeats,
  };
}

/**
 * Map a clip's `sourceStartBeat` proportionally into seconds within the
 * recorded `AudioBuffer` duration, independent of timeline tempo changes.
 */
export function mapClipSourceOffsetToSeconds(
  sourceStartBeat: number,
  sourceDurationBeats: number,
  bufferDurationSec: number
): number {
  if (!Number.isFinite(bufferDurationSec) || bufferDurationSec <= 0) return 0;
  const safeSourceDur = Math.max(0.25, sourceDurationBeats);
  const ratio = Math.min(
    1,
    Math.max(0, Number.isFinite(sourceStartBeat) ? sourceStartBeat / safeSourceDur : 0)
  );
  return ratio * bufferDurationSec;
}

export interface ExpandedAudioSegment {
  timelineStartBeat: number;
  sourceStartBeat: number;
  durationBeats: number;
  iteration: number;
}

/**
 * Expand an audio clip into one or more playable timeline segments inside
 * `[0, loopLen)`. The first pass starts at `sourceOffsetBeats`; clips stretched
 * beyond `sourceDurationBeats - sourceOffsetBeats` repeat from
 * `sourceLoopStartBeats` (defaulting to `sourceOffsetBeats`) on subsequent cycles.
 */
export function expandAudioClipSegments(
  clip: Pick<
    Clip,
    | "startBeat"
    | "durationBeats"
    | "sourceOffsetBeats"
    | "sourceLoopStartBeats"
    | "sourceDurationBeats"
  >,
  loopBars: number
): ExpandedAudioSegment[] {
  const loopLen = totalLoopBeats(loopBars);
  if (clip.startBeat < 0 || clip.startBeat >= loopLen) return [];
  const playableEnd = Math.min(clip.startBeat + clip.durationBeats, loopLen);
  const totalPlayable = playableEnd - clip.startBeat;
  if (totalPlayable <= 1e-4) return [];

  const initialSourceStart = getClipSourceOffsetBeats(clip);
  const loopSourceStart = getClipLoopStartBeats(clip);
  const firstCycleBeats = getClipFirstCycleBeats(clip);
  const repeatCycleBeats = getClipLoopCycleBeats(clip);
  const segments: ExpandedAudioSegment[] = [];
  let pos = 0;
  let iteration = 0;
  const maxIterations = Math.ceil(totalPlayable / repeatCycleBeats) + 2;

  while (pos < totalPlayable - 1e-4 && iteration < maxIterations) {
    const segSourceStart = iteration === 0 ? initialSourceStart : loopSourceStart;
    const segCapacity = iteration === 0 ? firstCycleBeats : repeatCycleBeats;
    const segDur = Math.min(segCapacity, totalPlayable - pos);
    if (segDur <= 1e-4) break;
    segments.push({
      timelineStartBeat: Number((clip.startBeat + pos).toFixed(4)),
      sourceStartBeat: Number(segSourceStart.toFixed(4)),
      durationBeats: Number(segDur.toFixed(4)),
      iteration,
    });
    pos += segDur;
    iteration += 1;
  }

  return segments;
}

export interface SpanningAudioSegment {
  segment: ExpandedAudioSegment;
  segmentIndex: number;
  beatsIntoSegment: number;
  sourceBeatAtTarget: number;
  remainingBeats: number;
}

/**
 * Locate the expanded audio clip segment that spans `targetBeat` (including
 * an exact segment start boundary) so seeking or resuming mid-clip can start
 * playback immediately at the exact sample offset.
 */
export function findSpanningAudioSegment(
  clip: Pick<
    Clip,
    | "startBeat"
    | "durationBeats"
    | "sourceOffsetBeats"
    | "sourceLoopStartBeats"
    | "sourceDurationBeats"
  >,
  targetBeat: number,
  loopBars: number
): SpanningAudioSegment | null {
  if (!Number.isFinite(targetBeat) || targetBeat < 0) return null;
  const segments = expandAudioClipSegments(clip, loopBars);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const segEnd = seg.timelineStartBeat + seg.durationBeats;
    if (
      targetBeat >= seg.timelineStartBeat - 1e-3 &&
      targetBeat < segEnd - 0.005
    ) {
      const beatsIntoSegment = Math.max(0, targetBeat - seg.timelineStartBeat);
      const remainingBeats = Math.max(0.01, segEnd - targetBeat);
      return {
        segment: seg,
        segmentIndex: i,
        beatsIntoSegment: Number(beatsIntoSegment.toFixed(4)),
        sourceBeatAtTarget: Number(
          (seg.sourceStartBeat + beatsIntoSegment).toFixed(4)
        ),
        remainingBeats: Number(remainingBeats.toFixed(4)),
      };
    }
  }
  return null;
}

export interface ExpandedMidiEvent {
  /** Absolute beat on the session timeline (`clip.startBeat + clipRelativeBeat`). */
  timelineBeat: number;
  /** Beat offset relative to `clip.startBeat` (for piano-roll rendering). */
  clipRelativeBeat: number;
  /** Remaining playable beats before the current cycle or clip/loop boundary. */
  remainingBeats: number;
  note: MidiNote;
  iteration: number;
}

/**
 * Expand a MIDI clip's source notes across its trimmed window and any
 * stretch-looped repeats inside `[0, loopLen)`.
 */
export function expandMidiClipNotes(
  clip: Pick<
    Clip,
    | "startBeat"
    | "durationBeats"
    | "sourceOffsetBeats"
    | "sourceLoopStartBeats"
    | "sourceDurationBeats"
    | "midiNotes"
  >,
  loopBars: number
): ExpandedMidiEvent[] {
  const notes = clip.midiNotes ?? [];
  if (notes.length === 0) return [];
  const loopLen = totalLoopBeats(loopBars);
  if (clip.startBeat < 0 || clip.startBeat >= loopLen) return [];

  const playableEnd = Math.min(clip.startBeat + clip.durationBeats, loopLen);
  const totalPlayable = playableEnd - clip.startBeat;
  if (totalPlayable <= 1e-4) return [];

  const initialOffset = getClipSourceOffsetBeats(clip);
  const loopStart = getClipLoopStartBeats(clip);
  const firstCycle = getClipFirstCycleBeats(clip);
  const repeatCycle = getClipLoopCycleBeats(clip);
  const events: ExpandedMidiEvent[] = [];
  const maxIterations = Math.ceil(totalPlayable / repeatCycle) + 2;

  for (
    let iteration = 0, cycleStart = 0;
    cycleStart < totalPlayable - 1e-4 && iteration < maxIterations;
    iteration += 1
  ) {
    const segOffset = iteration === 0 ? initialOffset : loopStart;
    const segCapacity = iteration === 0 ? firstCycle : repeatCycle;
    const sourceWindowEnd = segOffset + segCapacity;
    const cyclePlayable = Math.min(segCapacity, totalPlayable - cycleStart);
    for (const n of notes) {
      const noteStart = n.timeBeat;
      const noteEnd = n.timeBeat + Math.max(0.01, n.durationBeats);
      if (noteEnd <= segOffset + 1e-4 || noteStart >= sourceWindowEnd - 1e-4) {
        continue;
      }
      const clippedStart = Math.max(segOffset, noteStart);
      const clippedEnd = Math.min(sourceWindowEnd, noteEnd);
      const clippedDur = Math.max(0.01, clippedEnd - clippedStart);
      const inCycleBeat = Math.max(0, clippedStart - segOffset);
      if (inCycleBeat >= cyclePlayable - 1e-4) continue;
      const clipRelativeBeat = cycleStart + inCycleBeat;
      const timelineBeat = clip.startBeat + clipRelativeBeat;
      if (timelineBeat < 0 || timelineBeat >= loopLen - 1e-4) continue;
      const remainingBeats = Math.max(
        0.01,
        Math.min(cyclePlayable - inCycleBeat, loopLen - timelineBeat)
      );
      const keepTie =
        Boolean(n.tiedFromPrev) &&
        iteration === 0 &&
        clippedStart <= 0.05 &&
        segOffset <= 0.05;
      const effectiveNote: MidiNote =
        clippedStart > noteStart + 1e-4 ||
        clippedDur < n.durationBeats - 1e-4 ||
        Boolean(n.tiedFromPrev) !== keepTie
          ? {
              note: n.note,
              timeBeat: Number(clippedStart.toFixed(4)),
              durationBeats: Number(clippedDur.toFixed(4)),
              velocity: n.velocity,
              ...(keepTie ? { tiedFromPrev: true } : {}),
            }
          : n;
      events.push({
        timelineBeat: Number(timelineBeat.toFixed(4)),
        clipRelativeBeat: Number(clipRelativeBeat.toFixed(4)),
        remainingBeats: Number(remainingBeats.toFixed(4)),
        note: effectiveNote,
        iteration,
      });
    }
    cycleStart += segCapacity;
  }

  return events;
}

const MIDI_TIE_EPSILON_BEATS = 0.05;

/**
 * Expand a MIDI clip's playable note events while seamlessly tying held notes
 * that span across contiguous unmuted FreeJam segment clips on the same lane:
 *
 * - A continuation note (`tiedFromPrev === true` at beat ~0 of a clip) is
 *   skipped when an immediately preceding unmuted clip on the same lane holds
 *   the same pitch right up to the shared boundary (preventing an audible gap
 *   and re-attack on the bar line).
 * - The originating note in the preceding clip extends its duration and
 *   `remainingBeats` continuously through the entire contiguous tied chain.
 * - If the preceding clip is muted, deleted, or moved away, the continuation
 *   note plays normally on its own so no notes are silently lost.
 */
export function expandMidiClipNotesWithTies(
  clip: Clip,
  allClips: readonly Clip[],
  loopBars: number
): ExpandedMidiEvent[] {
  const baseEvents = expandMidiClipNotes(clip, loopBars);
  if (baseEvents.length === 0) return [];
  if (clip.muted) return baseEvents;

  const loopLen = totalLoopBeats(loopBars);
  const clipEnd = Math.min(loopLen, clip.startBeat + clip.durationBeats);

  const laneClips = allClips
    .filter(
      (c) =>
        c.type === "midi" &&
        !c.muted &&
        c.ownerId === clip.ownerId &&
        c.subtrackId === clip.subtrackId
    )
    .sort((a, b) =>
      a.startBeat !== b.startBeat ? a.startBeat - b.startBeat : a.id.localeCompare(b.id)
    );

  const expandedCache = new Map<string, ExpandedMidiEvent[]>();
  const getExpanded = (c: Clip): ExpandedMidiEvent[] => {
    if (c.id === clip.id) return baseEvents;
    let cached = expandedCache.get(c.id);
    if (!cached) {
      cached = expandMidiClipNotes(c, loopBars);
      expandedCache.set(c.id, cached);
    }
    return cached;
  };

  const resolved: ExpandedMidiEvent[] = [];

  for (const ev of baseEvents) {
    // 1. Skip tied continuation notes whose pitch is already sustained right up
    // to this clip's start by an immediately preceding unmuted clip on the lane.
    if (ev.note.tiedFromPrev && ev.clipRelativeBeat <= MIDI_TIE_EPSILON_BEATS) {
      const carriedByPrev = laneClips.some((prevClip) => {
        if (prevClip.id === clip.id) return false;
        const prevEnd = Math.min(loopLen, prevClip.startBeat + prevClip.durationBeats);
        if (Math.abs(prevEnd - clip.startBeat) > MIDI_TIE_EPSILON_BEATS) {
          return false;
        }
        return getExpanded(prevClip).some((prevEv) => {
          if (prevEv.note.note !== ev.note.note) return false;
          const prevNoteDur = Math.min(
            prevEv.remainingBeats,
            Math.max(0.01, prevEv.note.durationBeats)
          );
          return prevEv.timelineBeat + prevNoteDur >= prevEnd - MIDI_TIE_EPSILON_BEATS;
        });
      });
      if (carriedByPrev) continue;
    }

    // 2. If this note sustains right up to the end of `clip`, walk forward
    // across contiguous unmuted clips to extend its duration through any tied chain.
    const origDur = Math.min(ev.remainingBeats, Math.max(0.01, ev.note.durationBeats));
    let extendedEnd = Math.min(loopLen, ev.timelineBeat + origDur);

    if (extendedEnd >= clipEnd - MIDI_TIE_EPSILON_BEATS && clipEnd < loopLen - 1e-4) {
      let currEnd = clipEnd;
      const visited = new Set<string>([clip.id]);

      while (currEnd < loopLen - 1e-4) {
        let nextClip: Clip | null = null;
        let nextEv: ExpandedMidiEvent | null = null;
        for (const cand of laneClips) {
          if (visited.has(cand.id)) continue;
          if (Math.abs(cand.startBeat - currEnd) > MIDI_TIE_EPSILON_BEATS) continue;
          const matchedEv = getExpanded(cand).find(
            (candEv) =>
              candEv.note.note === ev.note.note &&
              candEv.note.tiedFromPrev === true &&
              candEv.clipRelativeBeat <= MIDI_TIE_EPSILON_BEATS
          );
          if (matchedEv) {
            nextClip = cand;
            nextEv = matchedEv;
            break;
          }
        }
        if (!nextClip || !nextEv) break;

        visited.add(nextClip.id);
        const nextClipEnd = Math.min(
          loopLen,
          nextClip.startBeat + nextClip.durationBeats
        );
        const nextNoteDur = Math.min(
          nextEv.remainingBeats,
          Math.max(0.01, nextEv.note.durationBeats)
        );
        const nextNoteEnd = Math.min(loopLen, nextEv.timelineBeat + nextNoteDur);
        if (nextNoteEnd > extendedEnd) {
          extendedEnd = nextNoteEnd;
        }
        if (nextNoteEnd < nextClipEnd - MIDI_TIE_EPSILON_BEATS) {
          break;
        }
        currEnd = nextClipEnd;
      }
    }

    const totalDur = Number(Math.max(0.01, extendedEnd - ev.timelineBeat).toFixed(4));
    if (totalDur > origDur + 1e-4) {
      const nextRemaining = Number(
        Math.min(loopLen - ev.timelineBeat, Math.max(ev.remainingBeats, totalDur)).toFixed(4)
      );
      resolved.push({
        ...ev,
        remainingBeats: nextRemaining,
        note: {
          ...ev.note,
          durationBeats: totalDur,
        },
      });
    } else {
      resolved.push(ev);
    }
  }

  return resolved;
}

const MIN_SPLIT_PIECE_BEATS = 0.25;

/**
 * Compute a valid split beat inside `(clip.startBeat, clip.startBeat + clip.durationBeats)`
 * snapped to `gridSize`, ensuring both resulting pieces are at least 0.25 beats.
 */
export function computeClipSplitBeat(
  clip: Pick<Clip, "startBeat" | "durationBeats">,
  candidateBeat: number,
  gridSize = 0.25
): number | null {
  if (!Number.isFinite(candidateBeat) || clip.durationBeats < MIN_SPLIT_PIECE_BEATS * 2 - 1e-4) {
    return null;
  }
  const clipEnd = clip.startBeat + clip.durationBeats;
  const minSplit = clip.startBeat + MIN_SPLIT_PIECE_BEATS;
  const maxSplit = clipEnd - MIN_SPLIT_PIECE_BEATS;
  if (maxSplit < minSplit - 1e-4) return null;

  const snapped = gridSize > 0 ? quantizeBeat(candidateBeat, gridSize) : candidateBeat;
  if (snapped >= minSplit - 1e-4 && snapped <= maxSplit + 1e-4) {
    return Number(Math.min(maxSplit, Math.max(minSplit, snapped)).toFixed(4));
  }
  // If snapping pushed outside the clip bounds, fall back to clamping the raw beat
  // only if the raw beat itself lies strictly inside the valid split region.
  if (candidateBeat >= minSplit - 1e-4 && candidateBeat <= maxSplit + 1e-4) {
    return Number(Math.min(maxSplit, Math.max(minSplit, candidateBeat)).toFixed(4));
  }
  return null;
}

/**
 * Compute a clean midpoint split beat for one-click "Split in Half" actions.
 */
export function computeClipMidpointSplitBeat(
  clip: Pick<Clip, "startBeat" | "durationBeats">,
  gridSize = 0.25
): number | null {
  const mid = clip.startBeat + clip.durationBeats / 2;
  return computeClipSplitBeat(clip, mid, gridSize);
}

function formatSplitClipName(
  baseName: string | undefined,
  partIndex: 1 | 2
): string | undefined {
  if (!baseName) return undefined;
  const stripped = baseName.replace(/\s*\([12]\)$/, "").trim();
  const suffix = ` (${partIndex})`;
  return `${stripped.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
}

/**
 * Split a single Audio or MIDI clip cleanly at `splitBeat`.
 *
 * - **Audio**: zero-copy non-destructive split — both halves share the exact same
 *   `audioHash`, `audioUrl`, `peaks`, and `sourceDurationBeats`, advancing the right
 *   half's `sourceOffsetBeats` seamlessly (including across stretch-looped cycles).
 * - **MIDI**: materializes each half's active notes cleanly at the split boundary,
 *   trimming sustaining notes crossing the cut so there is no unintended re-attack.
 */
export function splitClipAtBeat(
  clip: Clip,
  splitBeat: number,
  rightClipId: string
): { left: Clip; right: Clip } | null {
  if (
    !Number.isFinite(splitBeat) ||
    clip.durationBeats < MIN_SPLIT_PIECE_BEATS * 2 - 1e-4
  ) {
    return null;
  }
  const clipEnd = clip.startBeat + clip.durationBeats;
  if (
    splitBeat < clip.startBeat + MIN_SPLIT_PIECE_BEATS - 1e-4 ||
    splitBeat > clipEnd - MIN_SPLIT_PIECE_BEATS + 1e-4
  ) {
    return null;
  }

  const leftDuration = Number((splitBeat - clip.startBeat).toFixed(4));
  const rightStart = Number(splitBeat.toFixed(4));
  const rightDuration = Number((clipEnd - rightStart).toFixed(4));
  if (leftDuration < MIN_SPLIT_PIECE_BEATS - 1e-4 || rightDuration < MIN_SPLIT_PIECE_BEATS - 1e-4) {
    return null;
  }

  const leftName = formatSplitClipName(clip.name, 1);
  const rightName = formatSplitClipName(clip.name, 2);

  if (clip.type === "audio") {
    const sourceOffset = getClipSourceOffsetBeats(clip);
    const loopStart = getClipLoopStartBeats(clip);
    const sourceDuration = getClipSourceDurationBeats(clip);
    const firstCycle = getClipFirstCycleBeats(clip);
    const repeatCycle = getClipLoopCycleBeats(clip);

    let rightSourceOffset: number;
    if (leftDuration < firstCycle - 1e-4) {
      rightSourceOffset = Number((sourceOffset + leftDuration).toFixed(4));
    } else {
      const remAfterFirst = leftDuration - firstCycle;
      const posInRepeat = remAfterFirst % repeatCycle;
      rightSourceOffset = Number((loopStart + posInRepeat).toFixed(4));
    }
    if (
      rightSourceOffset >= sourceDuration - MIN_SPLIT_PIECE_BEATS + 1e-4 ||
      rightSourceOffset < loopStart - 1e-4
    ) {
      rightSourceOffset = loopStart;
    }

    const {
      freeJamStreamId: _fsId,
      freeJamStreamSeq: _fsSeq,
      ...audioBase
    } = clip;

    const left: Clip = {
      ...audioBase,
      ...(leftName !== undefined ? { name: leftName } : {}),
      durationBeats: leftDuration,
      sourceDurationBeats: sourceDuration,
      ...(sourceOffset > 1e-4 ? { sourceOffsetBeats: sourceOffset } : {}),
      ...(Math.abs(loopStart - sourceOffset) > 1e-4
        ? { sourceLoopStartBeats: loopStart }
        : {}),
    };
    if (sourceOffset <= 1e-4) {
      delete left.sourceOffsetBeats;
    }
    if (Math.abs(loopStart - sourceOffset) <= 1e-4) {
      delete left.sourceLoopStartBeats;
    }

    const right: Clip = {
      ...audioBase,
      id: rightClipId,
      ...(rightName !== undefined ? { name: rightName } : {}),
      startBeat: rightStart,
      durationBeats: rightDuration,
      sourceDurationBeats: sourceDuration,
      ...(rightSourceOffset > 1e-4
        ? { sourceOffsetBeats: rightSourceOffset }
        : {}),
      ...(Math.abs(loopStart - rightSourceOffset) > 1e-4
        ? { sourceLoopStartBeats: loopStart }
        : {}),
    };
    if (rightSourceOffset <= 1e-4) {
      delete right.sourceOffsetBeats;
    }
    if (Math.abs(loopStart - rightSourceOffset) <= 1e-4) {
      delete right.sourceLoopStartBeats;
    }

    return { left, right };
  }

  // MIDI clip split: materialize active notes across any existing trim/stretch-loop
  // and partition cleanly at `leftDuration`.
  const spanBars = Math.max(1, Math.ceil(clipEnd / BEATS_PER_BAR) + 1);
  const expanded = expandMidiClipNotes(clip, spanBars);
  const leftNotes: MidiNote[] = [];
  const rightNotes: MidiNote[] = [];

  for (const ev of expanded) {
    const relStart = ev.clipRelativeBeat;
    const rawDur = Math.min(ev.remainingBeats, Math.max(0.01, ev.note.durationBeats));
    if (relStart < leftDuration - 1e-4) {
      const clampedDur = Math.max(0.01, Math.min(rawDur, leftDuration - relStart));
      leftNotes.push({
        note: ev.note.note,
        timeBeat: Number(Math.max(0, relStart).toFixed(4)),
        durationBeats: Number(clampedDur.toFixed(4)),
        velocity: ev.note.velocity,
        ...(ev.note.tiedFromPrev && relStart <= MIDI_TIE_EPSILON_BEATS
          ? { tiedFromPrev: true }
          : {}),
      });
    } else if (relStart < clip.durationBeats - 1e-4) {
      const shiftedStart = Math.max(0, relStart - leftDuration);
      const clampedDur = Math.max(0.01, Math.min(rawDur, rightDuration - shiftedStart));
      if (shiftedStart < rightDuration - 1e-4) {
        rightNotes.push({
          note: ev.note.note,
          timeBeat: Number(shiftedStart.toFixed(4)),
          durationBeats: Number(clampedDur.toFixed(4)),
          velocity: ev.note.velocity,
        });
      }
    }
  }

  leftNotes.sort((a, b) => a.timeBeat - b.timeBeat);
  rightNotes.sort((a, b) => a.timeBeat - b.timeBeat);

  const {
    sourceOffsetBeats: _so,
    sourceLoopStartBeats: _sls,
    sourceDurationBeats: _sd,
    originalMidiNotes: _orig,
    quantizeGrid: _qg,
    quantizeSwing: _qs,
    freeJamStreamId: _fsId,
    freeJamStreamSeq: _fsSeq,
    ...midiBase
  } = clip;

  const left: Clip = {
    ...midiBase,
    ...(leftName !== undefined ? { name: leftName } : {}),
    startBeat: clip.startBeat,
    durationBeats: leftDuration,
    sourceDurationBeats: leftDuration,
    midiNotes: leftNotes,
  };
  const right: Clip = {
    ...midiBase,
    id: rightClipId,
    ...(rightName !== undefined ? { name: rightName } : {}),
    startBeat: rightStart,
    durationBeats: rightDuration,
    sourceDurationBeats: rightDuration,
    midiNotes: rightNotes,
  };

  return { left, right };
}

/**
 * Merge 2 or more MIDI clips on the same subtrack into a single unified MIDI clip,
 * honoring each clip's active trim, stretch-looping, and quantization timing.
 */
export function mergeMidiClips(
  clips: readonly Clip[],
  mergedId: string,
  name?: string
): Clip | null {
  if (clips.length < 2) return null;
  const first = clips[0]!;
  if (first.type !== "midi") return null;
  for (const c of clips) {
    if (
      c.type !== "midi" ||
      c.subtrackId !== first.subtrackId ||
      c.ownerId !== first.ownerId
    ) {
      return null;
    }
  }

  const sorted = [...clips].sort((a, b) => a.startBeat - b.startBeat);
  const minStart = sorted[0]!.startBeat;
  const maxEnd = sorted.reduce(
    (acc, c) => Math.max(acc, c.startBeat + c.durationBeats),
    minStart
  );
  const totalDuration = Number(Math.max(MIN_SPLIT_PIECE_BEATS, maxEnd - minStart).toFixed(4));
  const spanBars = Math.max(1, Math.ceil(maxEnd / BEATS_PER_BAR) + 1);

  const collected: MidiNote[] = [];
  for (const c of sorted) {
    const expanded = expandMidiClipNotes(c, spanBars);
    for (const ev of expanded) {
      const shiftedStart = ev.timelineBeat - minStart;
      if (shiftedStart < -1e-4 || shiftedStart >= totalDuration - 1e-4) continue;
      const safeStart = Math.max(0, shiftedStart);
      const safeDur = Math.max(
        0.01,
        Math.min(ev.remainingBeats, ev.note.durationBeats, totalDuration - safeStart)
      );
      collected.push({
        note: ev.note.note,
        timeBeat: Number(safeStart.toFixed(4)),
        durationBeats: Number(safeDur.toFixed(4)),
        velocity: ev.note.velocity,
        ...(ev.note.tiedFromPrev ? { tiedFromPrev: true } : {}),
      });
    }
  }

  collected.sort((a, b) => {
    if (a.timeBeat !== b.timeBeat) return a.timeBeat - b.timeBeat;
    if (a.note !== b.note) return a.note < b.note ? -1 : 1;
    return b.velocity - a.velocity;
  });

  // Deduplicate exact same-pitch collisions, coalesce tied boundary notes into
  // single continuous sustains, and trim genuine same-pitch overlaps cleanly.
  const deduped: MidiNote[] = [];
  const seenOnsets = new Map<string, MidiNote>();
  for (const n of collected) {
    const key = `${n.note}@${Math.round(n.timeBeat * 2000)}`;
    const prev = seenOnsets.get(key);
    if (prev) {
      prev.durationBeats = Math.max(prev.durationBeats, n.durationBeats);
      prev.velocity = Math.max(prev.velocity, n.velocity);
      if (!n.tiedFromPrev) delete prev.tiedFromPrev;
    } else {
      const copy = { ...n };
      deduped.push(copy);
      seenOnsets.set(key, copy);
    }
  }

  const mergedNotes: MidiNote[] = [];
  const lastByPitch = new Map<string, MidiNote>();
  for (const n of deduped) {
    const prev = lastByPitch.get(n.note);
    if (
      prev &&
      n.tiedFromPrev &&
      prev.timeBeat + prev.durationBeats >= n.timeBeat - MIDI_TIE_EPSILON_BEATS
    ) {
      const combinedEnd = Math.min(
        totalDuration,
        Math.max(prev.timeBeat + prev.durationBeats, n.timeBeat + n.durationBeats)
      );
      prev.durationBeats = Number(
        Math.max(0.01, combinedEnd - prev.timeBeat).toFixed(4)
      );
      continue;
    }
    if (prev && prev.timeBeat + prev.durationBeats > n.timeBeat - 0.02) {
      prev.durationBeats = Number(
        Math.max(0.01, n.timeBeat - prev.timeBeat - 0.02).toFixed(4)
      );
    }
    // Preserve `tiedFromPrev` only if this note remains at the merged clip's left edge
    // so an even earlier unmerged clip can still tie seamlessly into the merged result.
    if (n.tiedFromPrev && n.timeBeat > MIDI_TIE_EPSILON_BEATS) {
      delete n.tiedFromPrev;
    }
    mergedNotes.push(n);
    lastByPitch.set(n.note, n);
  }

  const startBar = Math.floor(minStart / BEATS_PER_BAR) + 1;
  const endBar = Math.max(startBar, Math.ceil(maxEnd / BEATS_PER_BAR));
  const barLabel = startBar === endBar ? `Bar ${startBar}` : `Bars ${startBar}–${endBar}`;

  return {
    id: mergedId,
    subtrackId: first.subtrackId,
    ownerId: first.ownerId,
    name: (name ?? `Merged · ${barLabel} (${mergedNotes.length} notes)`).slice(0, 48),
    startBeat: Number(minStart.toFixed(4)),
    durationBeats: totalDuration,
    sourceDurationBeats: totalDuration,
    type: "midi",
    midiNotes: mergedNotes,
    createdAt: Date.now(),
  };
}

/**
 * Find the immediate next non-muted clip on the same subtrack owned by the same user
 * that touches or overlaps the end of `clip` (used for one-click "Merge with Next").
 */
export function findMergeNextClip(
  clip: Clip,
  laneClips: readonly Clip[]
): Clip | null {
  if (clip.muted) return null;
  const clipEnd = clip.startBeat + clip.durationBeats;
  const candidates = laneClips
    .filter(
      (other) =>
        other.id !== clip.id &&
        !other.muted &&
        other.ownerId === clip.ownerId &&
        other.subtrackId === clip.subtrackId &&
        other.type === clip.type &&
        other.startBeat >= clip.startBeat - 1e-4 &&
        other.startBeat <= clipEnd + 0.05
    )
    .sort((a, b) => a.startBeat - b.startBeat);
  return candidates[0] ?? null;
}

export type AppendLoopPlacement = "start-at-bar-1" | "append-after-end";
export type AppendLoopRepeats = 1 | 2 | 4;

export interface AppendLoopPlan {
  loopBars: number;
  loopBeats: number;
  maxFreeJamBars: number;
  maxFreeJamBeats: number;
  sourceClips: Clip[];
  contributorCount: number;
  furthestActiveEndBeat: number;
  defaultPlacement: AppendLoopPlacement;
  placement: AppendLoopPlacement;
  requestedRepeats: AppendLoopRepeats;
  copiesToCreate: number;
  fittingCopies: number;
  firstCopyStartBeat: number;
  resultStartBar: number;
  resultEndBar: number;
  truncatedByCeiling: boolean;
  canApply: boolean;
}

/**
 * Plan a zero-copy `SyncLoop -> FreeJam` section arrangement snapshot:
 * - Collects active (unmuted) clips inside `[0, loopBars * 4)`.
 * - `"start-at-bar-1"` keeps the existing Bar 1..`loopBars` clips untouched as
 *   Pass 1 and appends `repeats - 1` back-to-back copies immediately after them.
 * - `"append-after-end"` appends `repeats` back-to-back copies starting on the
 *   next bar boundary at or after the furthest active clip in the session.
 * - Clamps to the 5-minute FreeJam ceiling (`maxFreeJamBars(bpm)`).
 */
export function planAppendSyncLoopToFreeJam(params: {
  clips: readonly Clip[];
  loopBars: number;
  bpm: number;
  repeats: AppendLoopRepeats;
  placement?: AppendLoopPlacement;
}): AppendLoopPlan {
  const safeLoopBars = Math.max(1, Math.round(params.loopBars));
  const loopBeats = totalLoopBeats(safeLoopBars);
  const maxBars = maxFreeJamBars(params.bpm);
  const maxBeats = totalLoopBeats(maxBars);

  const sourceClips: Clip[] = [];
  const ownerIds = new Set<string>();
  let furthestActiveEndBeat = 0;

  for (const clip of params.clips) {
    if (clip.muted) continue;
    const endBeat = clip.startBeat + clip.durationBeats;
    if (Number.isFinite(endBeat) && endBeat > furthestActiveEndBeat) {
      furthestActiveEndBeat = endBeat;
    }
    if (clip.startBeat >= -1e-4 && clip.startBeat < loopBeats - 1e-4) {
      sourceClips.push(clip);
      ownerIds.add(clip.ownerId);
    }
  }

  sourceClips.sort((a, b) =>
    a.startBeat !== b.startBeat ? a.startBeat - b.startBeat : a.id.localeCompare(b.id)
  );

  const defaultPlacement: AppendLoopPlacement =
    furthestActiveEndBeat > loopBeats + 1e-4
      ? "append-after-end"
      : "start-at-bar-1";
  const placement = params.placement ?? defaultPlacement;

  let firstCopyStartBeat: number;
  let copiesToCreate: number;
  if (placement === "start-at-bar-1") {
    firstCopyStartBeat = loopBeats;
    copiesToCreate = Math.max(0, params.repeats - 1);
  } else {
    firstCopyStartBeat =
      Math.ceil(Math.max(0, furthestActiveEndBeat) / BEATS_PER_BAR) *
      BEATS_PER_BAR;
    copiesToCreate = params.repeats;
  }

  const availableBeats = Math.max(0, maxBeats - firstCopyStartBeat);
  const maxFitting = Math.floor(availableBeats / loopBeats);
  const fittingCopies = Math.min(copiesToCreate, maxFitting);
  const truncatedByCeiling = fittingCopies < copiesToCreate;

  let resultStartBar: number;
  let resultEndBar: number;
  if (placement === "start-at-bar-1") {
    resultStartBar = 1;
    resultEndBar = Math.min(maxBars, safeLoopBars * (1 + fittingCopies));
  } else if (fittingCopies > 0) {
    resultStartBar = Math.floor(firstCopyStartBeat / BEATS_PER_BAR) + 1;
    resultEndBar = Math.min(
      maxBars,
      Math.floor((firstCopyStartBeat + fittingCopies * loopBeats) / BEATS_PER_BAR)
    );
  } else {
    resultStartBar = Math.min(
      maxBars,
      Math.floor(firstCopyStartBeat / BEATS_PER_BAR) + 1
    );
    resultEndBar = resultStartBar;
  }

  const canApply =
    sourceClips.length > 0 &&
    (placement === "start-at-bar-1" || fittingCopies > 0);

  return {
    loopBars: safeLoopBars,
    loopBeats,
    maxFreeJamBars: maxBars,
    maxFreeJamBeats: maxBeats,
    sourceClips,
    contributorCount: ownerIds.size,
    furthestActiveEndBeat,
    defaultPlacement,
    placement,
    requestedRepeats: params.repeats,
    copiesToCreate,
    fittingCopies,
    firstCopyStartBeat,
    resultStartBar,
    resultEndBar,
    truncatedByCeiling,
    canApply,
  };
}

function formatAppendedSectionClipName(
  originalName: string | undefined,
  clipType: Clip["type"],
  sectionLabel: string | undefined
): string | undefined {
  const cleanLabel = sectionLabel?.trim() ?? "";
  if (!cleanLabel) return originalName;
  const base = originalName?.trim() || (clipType === "midi" ? "Synth" : "Audio");
  const prefix = `${cleanLabel} · `;
  if (base.toLowerCase().startsWith(prefix.toLowerCase())) {
    return base.slice(0, 48);
  }
  return `${prefix}${base}`.slice(0, 48);
}

function hashDeterministicKey(input: string): string {
  // Dual 32-bit hashes (FNV-1a + DJB2) for compact, deterministic CRDT clip keys.
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2, 33) ^ ch;
  }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
}

/**
 * Deterministic CRDT-safe clip ID for a `SyncLoop -> FreeJam` chained copy.
 * Two peers concurrently appending the same SyncLoop section to the same target
 * beat derive identical `clipsMap` keys, so Yjs merges them idempotently into
 * one copy instead of overlapping duplicates.
 */
export function createChainedSyncLoopClipId(
  subtrackId: string,
  sourceClipId: string,
  targetStartBeat: number
): string {
  const beatMillis = Math.round(Math.max(0, targetStartBeat) * 1000);
  return `clip_chain_${hashDeterministicKey(`${subtrackId}:${sourceClipId}`)}_b${beatMillis}`;
}

/**
 * Build zero-copy cloned clips for a `SyncLoop -> FreeJam` section snapshot.
 * Preserves each clip's original `ownerId`, `subtrackId`, `audioHash`/`audioUrl`,
 * and non-destructive source bounds while clamping each copy cleanly inside
 * the `loopBars` boundary and stripping transient FreeJam live-stream tags.
 *
 * Uses deterministic per-slot clip IDs by default (`createChainedSyncLoopClipId`)
 * so concurrent appends from multiple peers converge idempotently in Yjs
 * `clipsMap` without overlapping duplicate copies.
 */
export function buildAppendedSyncLoopClips(params: {
  clips: readonly Clip[];
  loopBars: number;
  bpm: number;
  repeats: AppendLoopRepeats;
  placement?: AppendLoopPlacement;
  sectionLabel?: string;
  createClipId?: (
    sourceClip: Clip,
    targetStartBeat: number,
    copyIndex: number
  ) => string;
  nowMs?: number;
}): { plan: AppendLoopPlan; createdClips: Clip[] } {
  const plan = planAppendSyncLoopToFreeJam(params);
  if (!plan.canApply || plan.fittingCopies === 0) {
    return { plan, createdClips: [] };
  }

  const now = params.nowMs ?? Date.now();
  const createdClips: Clip[] = [];

  for (let copyIdx = 0; copyIdx < plan.fittingCopies; copyIdx++) {
    const copyOffset = plan.firstCopyStartBeat + copyIdx * plan.loopBeats;
    for (const src of plan.sourceClips) {
      const safeStartInLoop = Math.max(0, src.startBeat);
      const maxDurInLoop = plan.loopBeats - safeStartInLoop;
      if (maxDurInLoop <= 0.01) continue;
      const clampedDur = Number(
        Math.min(src.durationBeats, maxDurInLoop).toFixed(4)
      );
      if (clampedDur <= 0.01) continue;

      const sourceDur = getClipSourceDurationBeats(src);
      const {
        freeJamStreamId: _dropStreamId,
        freeJamStreamSeq: _dropStreamSeq,
        ...cleanSrc
      } = src;
      const nextName = formatAppendedSectionClipName(
        src.name,
        src.type,
        params.sectionLabel
      );
      const targetStartBeat = Number((copyOffset + safeStartInLoop).toFixed(4));
      const clipId = params.createClipId
        ? params.createClipId(src, targetStartBeat, copyIdx)
        : createChainedSyncLoopClipId(src.subtrackId, src.id, targetStartBeat);

      createdClips.push({
        ...cleanSrc,
        id: clipId,
        ...(nextName !== undefined ? { name: nextName } : {}),
        startBeat: targetStartBeat,
        durationBeats: clampedDur,
        ...(clampedDur < sourceDur - 1e-4 || src.sourceDurationBeats !== undefined
          ? { sourceDurationBeats: sourceDur }
          : {}),
        createdAt: now,
      });
    }
  }

  return { plan, createdClips };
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
