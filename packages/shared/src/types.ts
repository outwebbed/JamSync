export const DEFAULT_BPM = 110;
export const MIN_BPM = 60;
export const MAX_BPM = 180;
export const ALLOWED_LOOP_BARS = [2, 4, 8, 16, 32] as const;
export type LoopBars = (typeof ALLOWED_LOOP_BARS)[number];
export const DEFAULT_LOOP_BARS: LoopBars = 4;
export const BEATS_PER_BAR = 4;

export type SessionMode = "syncloop" | "freejam";
export const DEFAULT_SESSION_MODE: SessionMode = "syncloop";
/** Safety ceiling for linear FreeJam sessions (5 minutes) to keep browser RAM/OPFS bounded. */
export const MAX_FREEJAM_SECONDS = 300;
/** Supported FreeJam recording segment lengths (measures/bars) or unbounded single-take capture. */
export const FREEJAM_SEGMENT_OPTIONS = [1, 2, 4, 6, 8, "unbounded"] as const;
export type FreeJamSegmentBars = (typeof FREEJAM_SEGMENT_OPTIONS)[number];
/** Default bar length of each gap-free streaming segment published during FreeJam recording. */
export const DEFAULT_FREEJAM_SEGMENT_BARS: FreeJamSegmentBars = 1;
/** Default numeric bar count for FreeJam streaming segments (1 measure). */
export const FREEJAM_CHUNK_BARS = 1;
/** Upper bar ceiling across all supported tempos (180 BPM × 5 min = 225 bars). */
export const MAX_FREEJAM_BARS_CEILING = 240;

export const CONTRIBUTOR_COLORS = [
  "#38bdf8", // sky
  "#a78bfa", // violet
  "#34d399", // emerald
  "#fb7185", // rose
  "#fbbf24", // amber
  "#f472b6", // pink
  "#22d3ee", // cyan
  "#fb923c", // orange
] as const;

export interface SessionMeta {
  id: string;
  bpm: number;          // 60 - 180, default 110
  loopBars: number;     // 2, 4, 8, 16, or 32, default 4 (4/4 time)
  mode?: SessionMode;   // "syncloop" (default) or "freejam" (linear up to 5 min)
}

export interface ContributorTrack {
  id: string;           // userId
  name: string;         // e.g., "Mike"
  color: string;        // Hex color for track header, clips, cursor
  volume: number;       // 0.0 to 1.0 (local mixer override optional)
  muted: boolean;
  solo: boolean;
  isExpanded: boolean;
  subtrackIds: string[];
}

export type SubtrackType = "audio" | "midi";

export const MIDI_QUANTIZE_GRIDS = ["1/4", "1/8", "1/16"] as const;
export type MidiQuantizeGrid = (typeof MIDI_QUANTIZE_GRIDS)[number];

export const MIDI_QUANTIZE_BEATS: Record<MidiQuantizeGrid, number> = {
  "1/4": 1,
  "1/8": 0.5,
  "1/16": 0.25,
};

/** Timeline drag & clip-resize snap grid options (fraction of a 4/4 measure). */
export const TIMELINE_SNAP_GRIDS = ["1/4", "1/8", "1/16"] as const;
export type TimelineSnapGrid = (typeof TIMELINE_SNAP_GRIDS)[number];
export type TimelineSnapBeats = 1 | 0.5 | 0.25;

export const TIMELINE_SNAP_BEATS_BY_GRID: Record<
  TimelineSnapGrid,
  TimelineSnapBeats
> = {
  "1/4": 1,
  "1/8": 0.5,
  "1/16": 0.25,
};

export const DEFAULT_TIMELINE_SNAP_BEATS: TimelineSnapBeats = 1;

export const MIN_QUANTIZE_SWING = 0;
export const MAX_QUANTIZE_SWING = 75;

/**
 * Local-only partner mute tier (Invariant 1: never mutates remote session state).
 * - "off": All partner clips are audible.
 * - "all": Tier A — Mute all sibling contributors (past and future).
 * - "future": Tier B — Keep baseline clips audible, mute newly added partner clips.
 * - "past": Tier C — Mute baseline clips, allow only newly added partner clips.
 */
export type PartnerMuteMode = "off" | "all" | "future" | "past";

export function isClipMutedByPartnerMode(
  clip: Pick<Clip, "id" | "ownerId">,
  currentUserId: string | null,
  mode: PartnerMuteMode,
  baselineClipIds: Readonly<Record<string, boolean>>
): boolean {
  if (mode === "off" || !currentUserId || clip.ownerId === currentUserId) {
    return false;
  }
  if (mode === "all") return true;
  const isBaseline = Boolean(baselineClipIds[clip.id]);
  if (mode === "future") return !isBaseline;
  if (mode === "past") return isBaseline;
  return false;
}

export interface Subtrack {
  id: string;
  parentId: string;
  name: string;         // e.g., "Guitar", "Synth Bass"
  type: SubtrackType;
  clipIds: string[];
}

export interface MidiNote {
  note: string;         // e.g., "C4"
  timeBeat: number;     // Offset relative to clip startBeat
  durationBeats: number;
  velocity: number;     // 0.0 to 1.0
  /** True when this note continues a key already held across the previous FreeJam segment boundary. */
  tiedFromPrev?: boolean;
}

export interface Clip {
  id: string;
  subtrackId: string;
  ownerId: string;
  name?: string;
  startBeat: number;    // 0 to (loopBars * 4)
  durationBeats: number;
  /**
   * Non-destructive beat offset into the original recording/MIDI data where
   * playback begins (non-zero when trimmed from the left edge or split mid-take).
   * Defaults to 0.
   */
  sourceOffsetBeats?: number;
  /**
   * Optional beat origin within the original source where subsequent
   * stretch-loop cycles wrap back to. Defaults to `sourceOffsetBeats` when
   * omitted; preserved separately when a stretched clip is split mid-cycle so
   * the right half finishes the current pass then repeats from the original origin.
   */
  sourceLoopStartBeats?: number;
  /**
   * Original recorded length in beats before user trimming or stretch-looping.
   * Restoring a trimmed clip reveals the full original take up to this length;
   * extending beyond `sourceDurationBeats - sourceOffsetBeats` self-loops.
   */
  sourceDurationBeats?: number;
  muted?: boolean;      // Skipped by playback (older passes of a continuous recording)
  type: SubtrackType;
  audioUrl?: string;    // Optional server copy: "/api/audio/<clipId>" (legacy / server mode)
  audioHash?: string;   // SHA-256 hex of the take's bytes; peers fetch it by hash (P2P)
  peaks?: number[];     // Pre-computed 0..1 amplitude peaks for fast canvas draw
  midiNotes?: MidiNote[];
  /** Active non-destructive MIDI quantization grid ("1/4", "1/8", "1/16"), if applied. */
  quantizeGrid?: MidiQuantizeGrid;
  /** Optional swing amount (0–75%) delaying odd grid subdivisions for human feel. */
  quantizeSwing?: number;
  /** Snapshot of original unquantized MIDI notes so grid/swing changes are lossless & reversible. */
  originalMidiNotes?: MidiNote[];
  /** Unique identifier of the live FreeJam recording session that produced this segment. */
  freeJamStreamId?: string;
  /** Strictly increasing 0-based segment index within `freeJamStreamId` for ordered live audition. */
  freeJamStreamSeq?: number;
  createdAt?: number;   // Local epoch ms when the take was created (metadata)
}

export interface ClipResizePatch {
  startBeat: number;
  durationBeats: number;
  sourceOffsetBeats: number;
  sourceDurationBeats: number;
}

export interface DraggingClipPreview {
  clipId: string;
  previewStartBeat: number;
  previewDurationBeats?: number;
  previewSourceOffsetBeats?: number;
}

export interface LiveRecordingAwareness {
  subtrackId: string;
  /** Unique identifier of the active FreeJam recording stream (matches `Clip.freeJamStreamId`). */
  streamId?: string;
  /** Beat where the currently capturing segment started (rolls forward each measure/segment). */
  startBeat: number;
  /** Beat where this continuous recording take began. */
  sessionStartBeat: number;
  /** Latest playhead beat reported by the recorder. */
  currentBeat: number;
  /** Segment length setting active for this recording ("unbounded" or bar count). */
  segmentBars: FreeJamSegmentBars;
  mode: SessionMode;
}

export interface UserAwareness {
  userId: string;
  name: string;
  color: string;
  isRecording: boolean;
  armedSubtrackId: string | null;
  inputLevel: number;   // 0.0 to 1.0 for live meter badge
  draggingClip: DraggingClipPreview | null;
  liveRecording?: LiveRecordingAwareness | null;
}

export interface AudioUploadResponse {
  clipId: string;
  url: string;
  size: number;
  contentType: string;
}
