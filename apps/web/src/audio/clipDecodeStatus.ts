import type { ClipAudioStatus } from "./clipAudio";

export type AudioDecodePhase = "loading" | "decoding" | "ready" | "error";

export interface AudioDecodeState {
  phase: AudioDecodePhase;
  /** Integer percentage in 0..100 (0..50 = byte load, 50..99 = Web Audio decode, 100 = ready). */
  progress: number;
}

export type ClipPlaybackBadgeKind =
  | "fetching"
  | "loading"
  | "decoding"
  | "next-loop"
  | "live"
  | "ready"
  | "error";

export interface ClipPlaybackBadge {
  kind: ClipPlaybackBadgeKind;
  label: string;
  title: string;
  progress?: number;
}

/**
 * Compute an asymptotic 52..95% progress estimate while `AudioContext.decodeAudioData`
 * runs off the main thread. Scales expected decode duration by payload byte size so
 * both short loops and long stereo takes advance smoothly without hitting 100% early.
 */
export function computeDecodeProgress(
  elapsedMs: number,
  byteLength: number
): number {
  const safeElapsed = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  const safeBytes = Math.max(16_384, Number.isFinite(byteLength) ? byteLength : 16_384);
  // Rough expected decode window: ~120ms base + ~90ms per MiB of encoded/PCM payload.
  const expectedMs = 120 + (safeBytes / (1024 * 1024)) * 90;
  const fraction = 1 - Math.exp(-safeElapsed / expectedMs);
  return Math.min(95, Math.max(52, Math.round(52 + 43 * fraction)));
}

export interface ResolveClipPlaybackBadgeInput {
  clipType: "audio" | "midi";
  muted: boolean;
  isLocallyMuted: boolean;
  isPlaying: boolean;
  clipAudioStatus: ClipAudioStatus;
  decodeState: AudioDecodeState | null;
  isPendingNextLoop: boolean;
}

/**
 * Derive the compact real-time audio lifecycle badge shown directly to the right
 * of an audio clip's title in the subtrack lane header.
 */
export function resolveClipPlaybackBadge(
  input: ResolveClipPlaybackBadgeInput
): ClipPlaybackBadge | null {
  if (input.clipType !== "audio" || input.muted) return null;

  if (input.clipAudioStatus === "fetching") {
    return {
      kind: "fetching",
      label: "Fetching…",
      title:
        "Receiving audio bytes from local store or peers — will decode before playback",
    };
  }

  if (input.decodeState?.phase === "loading") {
    const pct = Math.min(50, Math.max(0, Math.round(input.decodeState.progress)));
    return {
      kind: "loading",
      label: `Loading ${pct}%`,
      progress: pct,
      title: `Loading audio data (${pct}%) — will not play until decode completes`,
    };
  }

  if (input.decodeState?.phase === "decoding") {
    const pct = Math.min(99, Math.max(50, Math.round(input.decodeState.progress)));
    return {
      kind: "decoding",
      label: `Decoding ${pct}%`,
      progress: pct,
      title: `Decoding audio buffer (${pct}%) — will not play on this pass until ready`,
    };
  }

  if (input.decodeState?.phase === "error") {
    return {
      kind: "error",
      label: "Decode error",
      title: "Could not decode this audio take — JamSync will retry automatically",
    };
  }

  if (input.isPendingNextLoop) {
    return {
      kind: "next-loop",
      label: "Ready · Next loop",
      progress: 100,
      title:
        "Audio decoded (100%) — armed to start cleanly on the next sync loop at Bar 1.1",
    };
  }

  if (input.decodeState?.phase === "ready") {
    if (input.isLocallyMuted) {
      return {
        kind: "ready",
        label: "Ready",
        progress: 100,
        title: "Audio decoded and ready (currently muted locally)",
      };
    }
    if (input.isPlaying) {
      return {
        kind: "live",
        label: "Live",
        progress: 100,
        title: "Audio decoded and live on the active sync loop",
      };
    }
    return {
      kind: "ready",
      label: "Ready",
      progress: 100,
      title: "Audio decoded and ready — press Play to hear it on the loop",
    };
  }

  return null;
}
