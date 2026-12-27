export const DEFAULT_BPM = 110;
export const MIN_BPM = 60;
export const MAX_BPM = 180;
export const ALLOWED_LOOP_BARS = [2, 4, 8] as const;
export type LoopBars = (typeof ALLOWED_LOOP_BARS)[number];
export const DEFAULT_LOOP_BARS: LoopBars = 4;
export const BEATS_PER_BAR = 4;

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
  loopBars: number;     // 2, 4, or 8, default 4 (4/4 time)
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
}

export interface Clip {
  id: string;
  subtrackId: string;
  ownerId: string;
  name?: string;
  startBeat: number;    // 0 to (loopBars * 4)
  durationBeats: number;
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
  createdAt?: number;   // Local epoch ms when the take was created (metadata)
}

export interface DraggingClipPreview {
  clipId: string;
  previewStartBeat: number;
}

export interface UserAwareness {
  userId: string;
  name: string;
  color: string;
  isRecording: boolean;
  armedSubtrackId: string | null;
  inputLevel: number;   // 0.0 to 1.0 for live meter badge
  draggingClip: DraggingClipPreview | null;
}

export interface AudioUploadResponse {
  clipId: string;
  url: string;
  size: number;
  contentType: string;
}
