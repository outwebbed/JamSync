import * as Tone from "tone";
import { resolveAudioUrl } from "../config";
import {
  computeDecodeProgress,
  type AudioDecodeState,
} from "./clipDecodeStatus";
import { externalBridge } from "./midiBridge";
import {
  BEATS_PER_BAR,
  DEFAULT_BPM,
  DEFAULT_LOOP_BARS,
  DEFAULT_SESSION_MODE,
  MAX_FREEJAM_SECONDS,
  beatsToSeconds,
  beatsToToneTime,
  clampBpm,
  expandAudioClipSegments,
  expandMidiClipNotesWithTies,
  findSpanningAudioSegment,
  getClipLoopStartBeats,
  getClipSourceDurationBeats,
  getClipSourceOffsetBeats,
  isClipMutedByPartnerMode,
  mapClipSourceOffsetToSeconds,
  maxFreeJamBars,
  parseSessionMode,
  secondsToBeats,
  totalLoopBeats,
  type Clip,
  type ContributorTrack,
  type ExpandedMidiEvent,
  type MidiNote,
  type PartnerMuteMode,
  type SessionMode,
} from "@jamsync/shared";

const AUDIO_BUFFER_WAIT_TIMEOUT_MS = 2500;
const AUDIO_FADE_IN_SEC = 0.008;
const AUDIO_FADE_OUT_SEC = 0.01;

interface ScheduledMidiEvent {
  time: string;
  midi: MidiNote;
  /** Beats left until the clip (or loop) end from this note's start. */
  remainingBeats: number;
}

interface ScheduledClipEntry {
  clipId: string;
  signature: string;
  ownerId: string;
  startBeat: number;
  /** Resolved sounding end beat (extends past `clip.durationBeats` for tied MIDI sustains). */
  soundingEndBeat: number;
  type: "audio" | "midi";
  activeSources?: Set<Tone.ToneBufferSource>;
  part?: Tone.Part<ScheduledMidiEvent>;
  synth?: Tone.PolySynth;
  muteGain?: Tone.Gain;
  resolvedMidiEvents?: ExpandedMidiEvent[];
  transportEventIds?: number[];
  /** Non-null when only triggers >= this beat were scheduled to protect a still-sounding edit. */
  partialMinStartBeat?: number;
  /** True only when canonical triggers were suppressed exclusively for a trailing FreeJam live audition. */
  suppressedForLiveAudition?: boolean;
  /** Suppresses a duplicate Transport callback when seek/resume already started this boundary segment. */
  skipScheduledBeat?: number;
  skipScheduledUntilMs?: number;
  clip: Clip;
}

interface PendingSwap {
  clip: Clip;
  signature: string;
  cancel: () => void;
}

interface RetiringClipEntry {
  entry: ScheduledClipEntry;
  timerId: ReturnType<typeof setTimeout>;
}

export interface MixerState {
  volume: number;
  muted: boolean;
  solo: boolean;
}

type PendingChangeListener = (clipId: string, pending: boolean) => void;

function audioBufferKey(
  clip: Pick<Clip, "audioHash" | "audioUrl">
): string | null {
  return clip.audioHash ?? clip.audioUrl ?? null;
}

function clipSignature(
  clip: Clip,
  effectiveBars: number,
  sessionMode: SessionMode,
  allActiveClips?: readonly Clip[]
): string {
  const midiKey =
    clip.type === "midi"
      ? (allActiveClips
          ? expandMidiClipNotesWithTies(clip, allActiveClips, effectiveBars).map(
              (ev) =>
                `${ev.note.note}@${ev.timelineBeat.toFixed(3)}:${ev.note.durationBeats.toFixed(3)}:${ev.remainingBeats.toFixed(3)}:${ev.note.velocity.toFixed(2)}`
            )
          : (clip.midiNotes ?? []).map(
              (n) =>
                `${n.note}@${n.timeBeat.toFixed(3)}:${n.durationBeats.toFixed(3)}:${n.velocity.toFixed(2)}:${n.tiedFromPrev ? "T" : ""}`
            )
        ).join("|")
      : "";
  // The hash identifies the audio itself: gaining a server URL, or switching
  // between it and a local blob: URL, is not a change to the clip.
  const audioKey = clip.audioHash ?? clip.audioUrl ?? "";
  const sourceOffset = getClipSourceOffsetBeats(clip).toFixed(4);
  const sourceLoopStart = getClipLoopStartBeats(clip).toFixed(4);
  const sourceDuration = getClipSourceDurationBeats(clip).toFixed(4);
  // Key by the clip's clamped playable end rather than raw effectiveBars so
  // BPM changes in FreeJam never invalidate or cut off unaffected clips.
  const clampedEnd = Math.min(
    clip.startBeat + clip.durationBeats,
    totalLoopBeats(effectiveBars)
  ).toFixed(4);
  return `${sessionMode}|${clampedEnd}|${clip.type}|${clip.ownerId}|${clip.subtrackId}|${clip.startBeat.toFixed(4)}|${clip.durationBeats.toFixed(4)}|${sourceOffset}|${sourceLoopStart}|${sourceDuration}|${audioKey}|${midiKey}`;
}

const METRONOME_GAIN = 0.45;

/**
 * Local-First Audio Engine singleton wrapping Tone.Transport.
 *
 * Enforces:
 * - Invariant 1: Local-first transport (play/pause/mute/solo never mutate remote state)
 * - Invariant 3: Boundary-safe audio scheduling (no mid-clip glitches; pendingNextLoop swaps)
 * - Memory hygiene: Disposes Tone.Player / Tone.Part / Tone.PolySynth on every removal/swap
 */
class AudioEngine {
  private started = false;
  private transportPlaying = false;
  private startPromise: Promise<void> | null = null;
  private pendingSeekBeat: number | null = null;
  private playRequestId = 0;
  private bpm = DEFAULT_BPM;
  private loopBars: number = DEFAULT_LOOP_BARS;
  private sessionMode: SessionMode = DEFAULT_SESSION_MODE;
  private metronomeEnabled = true;
  private onMaxDurationReached: (() => void) | null = null;
  private maxDurationTriggered = false;

  private metronomeSynth: Tone.MembraneSynth | null = null;
  private metronomeGain: Tone.Gain | null = null;
  private metronomeEventId: number | null = null;
  private metronomeBeatCounter = 0;

  private masterLimiter: Tone.Limiter | null = null;
  private trackChannels = new Map<string, Tone.Channel>();
  private scheduledClips = new Map<string, ScheduledClipEntry>();
  /** Transient bar-aligned live auditions for newly arriving remote FreeJam chunks. */
  private freeJamLiveEntries = new Map<string, ScheduledClipEntry>();
  /** Per-subtrack end beat cursor so consecutive remote FreeJam chunks stream gap-free. */
  private freeJamStreamCursorBySubtrack = new Map<string, number>();
  /** Decoded remote FreeJam stream chunks waiting for earlier still-loading predecessors. */
  private freeJamPendingByStream = new Map<string, Map<number, Clip>>();
  /** Safety timers so a lost/stalled predecessor never blocks later chunks indefinitely. */
  private freeJamStreamStallTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  /** Predecessor sequence numbers skipped after decode failure or stall timeout. */
  private freeJamSkippedSeqsByStream = new Map<string, Set<number>>();
  /** Highest sequence number already scheduled for live audition per stream (prevents out-of-order replay). */
  private freeJamMaxScheduledSeqByStream = new Map<string, number>();
  /** Subscribers notified when active FreeJam live-audition clip IDs change. */
  private freeJamLiveListeners = new Set<() => void>();
  /** Clips already known (while stopped or previously auditioned) so only fresh live chunks stream. */
  private seenFreeJamClipIds = new Set<string>();
  private retiringClips = new Set<RetiringClipEntry>();
  private pendingSwaps = new Map<string, PendingSwap>();
  /** Clips muted mid-pass whose removal waits for the same boundary as their replacement. */
  private deferredMutes = new Map<string, () => void>();
  private latestClips = new Map<string, Clip>();
  private lastMixerTracks: ContributorTrack[] = [];
  private lastMixerOverrides: Record<string, Partial<MixerState>> = {};
  private allClips: Clip[] = [];
  /** Decoded audio by content hash (or URL fallback); null while loading. */
  private buffers = new Map<string, AudioBuffer | null>();
  /** In-flight decode promises by buffer key so play()/preparePlayback() can await audible clips. */
  private bufferLoadPromises = new Map<string, Promise<void>>();
  /** URL currently being decoded for each in-flight buffer key (lets faster blob: URLs supersede HTTP). */
  private bufferLoadUrls = new Map<string, string>();
  /** AbortControllers for in-flight fetches so superseded or removed clips stop cleanly. */
  private bufferLoadControllers = new Map<string, AbortController>();
  /** Live audio load/decode state per buffer key for real-time clip header indicators. */
  private decodeStates = new Map<string, AudioDecodeState>();
  private decodeListeners = new Set<() => void>();
  private pendingListener: PendingChangeListener | null = null;
  private partnerMute: {
    mode: PartnerMuteMode;
    currentUserId: string | null;
    baselineClipIds: Record<string, boolean>;
  } = {
    mode: "off",
    currentUserId: null,
    baselineClipIds: {},
  };
  private mutedSubtrackIds = new Set<string>();
  private soloedSubtrackIds = new Set<string>();
  private mutedClipIds = new Set<string>();
  private localUserId: string | null = null;
  /**
   * True while the local musician is armed or actively recording. Suppresses
   * time-shifted FreeJam live-feed auditions so linear overdubs never drift
   * out-of-phase against shifted past bars.
   */
  private localRecordingActive = false;

  setLocalUserId(userId: string | null): void {
    this.localUserId = userId;
  }

  setLocalRecordingActive(active: boolean): void {
    if (this.localRecordingActive === active) return;
    this.localRecordingActive = active;
    if (active) {
      this.clearFreeJamLiveAuditions();
      // Restore full canonical schedules only for clips explicitly suppressed by
      // the trailing live-audition branch (never touching split/merge guards),
      // and resume any restored clips that currently span the live playhead.
      const isPlaying = this.transportPlaying;
      const currentBeat = isPlaying ? this.getCurrentBeat() : 0;
      const startWhen = isPlaying ? Tone.now() + 0.005 : 0;
      const mutedOwners = isPlaying ? this.getEffectivelyMutedOwners() : null;
      for (const [clipId, entry] of Array.from(this.scheduledClips.entries())) {
        if (!entry.suppressedForLiveAudition) continue;
        this.disposeScheduledClip(clipId);
        const latest = this.latestClips.get(clipId) ?? entry.clip;
        if (latest && this.ensureLoaded(latest)) {
          const restored = this.scheduleClipNow(latest);
          if (isPlaying && restored) {
            if (restored.type === "audio") {
              this.startSpanningAudioClipEntry(restored, currentBeat, startWhen);
            } else if (mutedOwners) {
              this.startSpanningMidiClipEntry(
                restored,
                currentBeat,
                startWhen,
                mutedOwners
              );
            }
          }
        }
      }
    }
  }

  isLocalRecordingActive(): boolean {
    return this.localRecordingActive;
  }

  setPendingChangeListener(listener: PendingChangeListener | null): void {
    this.pendingListener = listener;
  }

  setOnMaxDurationReached(listener: (() => void) | null): void {
    this.onMaxDurationReached = listener;
  }

  getSessionMode(): SessionMode {
    return this.sessionMode;
  }

  getMaxTimelineBars(): number {
    return this.sessionMode === "freejam"
      ? maxFreeJamBars(this.bpm)
      : this.loopBars;
  }

  setSessionMode(nextMode: SessionMode): void {
    const safeMode = parseSessionMode(nextMode);
    if (this.sessionMode === safeMode) return;
    this.sessionMode = safeMode;
    this.maxDurationTriggered = false;
    if (!this.started) return;

    const transport = Tone.getTransport();
    const rawBeat = secondsToBeats(transport.seconds, this.bpm);
    this.clearFreeJamLiveAuditions();
    this.configureTransport();

    if (safeMode === "syncloop") {
      if (rawBeat >= totalLoopBeats(this.loopBars)) {
        transport.seconds = 0;
        this.stopActivePlayback();
        this.flushPendingSwapsImmediately();
      }
    } else {
      // Linear FreeJam mode does not emit "loopStart"; flush any queued swaps now.
      this.flushPendingSwapsImmediately();
    }

    if (this.allClips.length > 0) {
      this.syncClips(this.allClips);
    }
  }

  /** Subscribe to active FreeJam live-audition clip updates (`useSyncExternalStore`). */
  subscribeLiveAuditions = (listener: () => void): (() => void) => {
    this.freeJamLiveListeners.add(listener);
    return () => {
      this.freeJamLiveListeners.delete(listener);
    };
  };

  /** True while a remote FreeJam clip is queued or playing in the trailing live feed. */
  isClipLiveAuditioning(clipId: string): boolean {
    return this.freeJamLiveEntries.has(clipId);
  }

  private emitLiveAuditions(): void {
    for (const listener of this.freeJamLiveListeners) {
      listener();
    }
  }

  /** Subscribe to real-time audio clip fetch/decode state updates (`useSyncExternalStore`). */
  subscribeDecodeState = (listener: () => void): (() => void) => {
    this.decodeListeners.add(listener);
    return () => {
      this.decodeListeners.delete(listener);
    };
  };

  /** Cached decode state snapshot for a clip (`null` for MIDI or before first load). */
  getClipDecodeState(
    clip: Pick<Clip, "type" | "audioHash" | "audioUrl">
  ): AudioDecodeState | null {
    if (clip.type !== "audio") return null;
    const key = audioBufferKey(clip);
    if (!key) return null;
    return this.decodeStates.get(key) ?? null;
  }

  private emitDecodeState(): void {
    for (const listener of this.decodeListeners) {
      listener();
    }
  }

  private setDecodeState(key: string, next: AudioDecodeState): void {
    const prev = this.decodeStates.get(key);
    if (prev && prev.phase === next.phase && prev.progress === next.progress) {
      return;
    }
    this.decodeStates.set(key, next);
    this.emitDecodeState();
  }

  private deleteDecodeState(key: string): void {
    if (this.decodeStates.delete(key)) {
      this.emitDecodeState();
    }
  }

  /**
   * Update local-only per-subtrack mute overrides and smoothly silence or
   * restore any currently playing clips on those lanes (Invariant 1).
   */
  setMutedSubtracks(mutedSubtrackIds: Record<string, boolean>): void {
    const next = new Set<string>();
    for (const [id, muted] of Object.entries(mutedSubtrackIds)) {
      if (muted) next.add(id);
    }
    this.mutedSubtrackIds = next;
    this.recomputeMutedClips();
  }

  /**
   * Update local-only per-subtrack solo overrides and smoothly silence or
   * restore clips on non-soloed lanes (Invariant 1).
   */
  setSoloedSubtracks(soloedSubtrackIds: Record<string, boolean>): void {
    const next = new Set<string>();
    for (const [id, soloed] of Object.entries(soloedSubtrackIds)) {
      if (soloed) next.add(id);
    }
    this.soloedSubtrackIds = next;
    this.recomputeMutedClips();
  }

  /**
   * Update local-only 3-tiered partner mute rules and immediately silence any
   * currently playing sibling clips that become muted or audible.
   */
  setPartnerMute(
    mode: PartnerMuteMode,
    currentUserId: string | null,
    baselineClipIds: Record<string, boolean>
  ): void {
    if (currentUserId) {
      this.localUserId = currentUserId;
    }
    this.partnerMute = { mode, currentUserId, baselineClipIds };
    this.recomputeMutedClips();
    if (this.started && this.allClips.length > 0) {
      // Refresh tied MIDI schedules so partner-muted clips never extend or
      // suppress audible tied neighbors across `future` / `past` cutoffs.
      this.syncClips(this.allClips);
    }
  }

  /**
   * Filter active clips to those effectively audible under local partner-mute
   * rules when resolving cross-clip MIDI ties.
   */
  private getEffectiveTieClips(clips: readonly Clip[]): Clip[] {
    const { mode, currentUserId, baselineClipIds } = this.partnerMute;
    if (mode === "off" || !currentUserId) {
      return clips as Clip[];
    }
    return clips.filter(
      (c) => !isClipMutedByPartnerMode(c, currentUserId, mode, baselineClipIds)
    );
  }

  private isClipMuted(clipId: string): boolean {
    return this.mutedClipIds.has(clipId);
  }

  private recomputeMutedClips(): void {
    const nextMuted = new Set<string>();
    const { mode, currentUserId, baselineClipIds } = this.partnerMute;
    const hasPartnerMute = mode !== "off" && Boolean(currentUserId);
    const hasSubtrackSolo = this.soloedSubtrackIds.size > 0;

    if (hasPartnerMute || this.mutedSubtrackIds.size > 0 || hasSubtrackSolo) {
      // Include outgoing takes still playing while their replacement loads.
      const audible = new Map(
        Array.from(this.scheduledClips.values(), (e) => [e.clipId, e.clip])
      );
      for (const [id, clip] of this.latestClips) audible.set(id, clip);
      for (const clip of audible.values()) {
        const mutedBySubtrack =
          this.mutedSubtrackIds.has(clip.subtrackId) ||
          (hasSubtrackSolo && !this.soloedSubtrackIds.has(clip.subtrackId));
        const mutedByPartner =
          hasPartnerMute &&
          isClipMutedByPartnerMode(clip, currentUserId, mode, baselineClipIds);
        if (mutedBySubtrack || mutedByPartner) {
          nextMuted.add(clip.id);
        }
      }
    }

    if (this.started) {
      const now = Tone.now();
      for (const [clipId, entry] of this.scheduledClips) {
        if (this.mutedClipIds.has(clipId) !== nextMuted.has(clipId)) {
          entry.muteGain?.gain.rampTo(nextMuted.has(clipId) ? 0 : 1, 0.01, now);
        }
      }
      for (const [clipId, entry] of this.freeJamLiveEntries) {
        if (this.mutedClipIds.has(clipId) !== nextMuted.has(clipId)) {
          entry.muteGain?.gain.rampTo(nextMuted.has(clipId) ? 0 : 1, 0.01, now);
        }
      }
      for (const retiring of this.retiringClips) {
        const clipId = retiring.entry.clipId;
        if (this.mutedClipIds.has(clipId) !== nextMuted.has(clipId)) {
          retiring.entry.muteGain?.gain.rampTo(
            nextMuted.has(clipId) ? 0 : 1,
            0.01,
            now
          );
        }
      }
    }

    this.mutedClipIds = nextMuted;
    this.cancelMutedExternalClipNotes();
  }

  private cancelMutedExternalClipNotes(): void {
    const mutedOwners = this.getEffectivelyMutedOwners();
    externalBridge.cancelClipNotesForPredicate((clipId) => {
      if (this.mutedClipIds.has(clipId)) return true;
      let ownerId =
        this.scheduledClips.get(clipId)?.ownerId ??
        this.freeJamLiveEntries.get(clipId)?.ownerId ??
        this.latestClips.get(clipId)?.ownerId;
      if (!ownerId) {
        for (const r of this.retiringClips) {
          if (r.entry.clipId === clipId) {
            ownerId = r.entry.ownerId;
            break;
          }
        }
      }
      return Boolean(ownerId && mutedOwners.has(ownerId));
    });
  }

  private ensureMasterBus(): Tone.Limiter {
    if (!this.masterLimiter) {
      this.masterLimiter = new Tone.Limiter(-1).toDestination();
    }
    return this.masterLimiter;
  }

  private ensureMetronome(): void {
    if (this.metronomeSynth) return;
    const master = this.ensureMasterBus();
    this.metronomeGain = new Tone.Gain(
      this.metronomeEnabled ? METRONOME_GAIN : 0
    ).connect(master);
    this.metronomeSynth = new Tone.MembraneSynth({
      pitchDecay: 0.012,
      octaves: 3,
      oscillator: { type: "triangle" },
      envelope: {
        attack: 0.001,
        decay: 0.06,
        sustain: 0,
        release: 0.04,
      },
    }).connect(this.metronomeGain);
  }

  private getOrCreateTrackChannel(ownerId: string): Tone.Channel {
    let channel = this.trackChannels.get(ownerId);
    if (!channel) {
      channel = new Tone.Channel({ volume: 0, mute: false }).connect(
        this.ensureMasterBus()
      );
      this.trackChannels.set(ownerId, channel);
    }
    return channel;
  }

  async ensureStarted(): Promise<void> {
    if (!this.started) {
      if (!this.startPromise) {
        this.startPromise = (async () => {
          await Tone.start();
          this.started = true;
          this.configureTransport();
          this.setupMetronomeSchedule();
          this.applyMixer();
          if (this.allClips.length > 0) {
            this.syncClips(this.allClips);
          }
          if (this.pendingSeekBeat !== null) {
            const seekBeat = this.pendingSeekBeat;
            this.pendingSeekBeat = null;
            this.applySeekBeat(seekBeat);
          }
        })().finally(() => {
          this.startPromise = null;
        });
      }
      await this.startPromise;
    } else if (Tone.getContext().state !== "running") {
      await Tone.start();
    }
  }

  private configureTransport(): void {
    const transport = Tone.getTransport();
    transport.bpm.value = this.bpm;
    transport.timeSignature = [BEATS_PER_BAR, 4];
    transport.loop = this.sessionMode === "syncloop";
    transport.loopStart = 0;
    transport.loopEnd = `${this.loopBars}:0:0`;
  }

  private setupMetronomeSchedule(): void {
    const transport = Tone.getTransport();
    if (this.metronomeEventId !== null) {
      transport.clear(this.metronomeEventId);
      this.metronomeEventId = null;
    }
    this.ensureMetronome();
    this.metronomeEventId = transport.scheduleRepeat((time) => {
      if (this.sessionMode === "freejam") {
        const capSec = beatsToSeconds(
          totalLoopBeats(maxFreeJamBars(this.bpm)),
          this.bpm
        );
        const effectiveCap = Math.min(MAX_FREEJAM_SECONDS, capSec);
        if (transport.seconds >= effectiveCap - 0.05) {
          if (!this.maxDurationTriggered) {
            this.maxDurationTriggered = true;
            setTimeout(() => {
              if (
                this.sessionMode === "freejam" &&
                this.isPlaying() &&
                Tone.getTransport().seconds >= effectiveCap - 0.2
              ) {
                this.pause();
                this.onMaxDurationReached?.();
              }
            }, 0);
          }
          return;
        }
      }
      if (!this.metronomeEnabled || !this.metronomeSynth) return;
      const currentBeat = Math.round(this.getBeatAtTransportTime());
      const isDownbeat = currentBeat % BEATS_PER_BAR === 0;
      this.metronomeSynth.triggerAttackRelease(
        isDownbeat ? "C5" : "G4",
        "32n",
        time,
        isDownbeat ? 0.9 : 0.45
      );
      this.metronomeBeatCounter += 1;
    }, "4n");
  }

  /**
   * Play an audible count-in click (used during the 1-bar pre-record count-in).
   * Respects the local metronome toggle so disabling the metronome silences clicks at any time.
   */
  playCountInClick(isDownbeat: boolean, time?: number): void {
    if (!this.metronomeEnabled) return;
    this.ensureMetronome();
    if (!this.metronomeSynth) return;
    const when = time ?? Tone.now();
    this.metronomeSynth.triggerAttackRelease(
      isDownbeat ? "E5" : "A4",
      "32n",
      when,
      isDownbeat ? 0.95 : 0.6
    );
  }

  setBpm(nextBpm: number): void {
    const safeBpm = clampBpm(nextBpm);
    if (this.bpm === safeBpm) return;
    this.bpm = safeBpm;
    if (!this.started) return;
    Tone.getTransport().bpm.value = safeBpm;
    if (this.sessionMode === "freejam" && this.allClips.length > 0) {
      this.syncClips(this.allClips);
    }
  }

  getBpm(): number {
    return this.bpm;
  }

  setLoopBars(nextLoopBars: number): void {
    const safeBars = Math.max(1, Math.round(nextLoopBars));
    if (this.loopBars === safeBars) return;
    if (!this.started) {
      this.loopBars = safeBars;
      return;
    }
    const transport = Tone.getTransport();
    // Read unwrapped transport position before updating loopBars/loopEnd so
    // shortening the loop past the playhead is not masked by modulo wrapping.
    const rawBeat = secondsToBeats(transport.seconds, this.bpm);
    this.loopBars = safeBars;
    transport.loop = this.sessionMode === "syncloop";
    transport.loopStart = 0;
    transport.loopEnd = `${safeBars}:0:0`;

    // If transport is past the shortened loop boundary in SyncLoop mode, wrap cleanly
    if (this.sessionMode === "syncloop" && rawBeat >= totalLoopBeats(safeBars)) {
      transport.seconds = 0;
      this.stopActivePlayback();
      this.flushPendingSwapsImmediately();
    }

    // Rebuild expanded audio/MIDI schedules for the new session loop length
    // while preserving boundary-safe swaps during active playback.
    if (this.allClips.length > 0) {
      this.syncClips(this.allClips);
    }
  }

  getLoopBars(): number {
    return this.loopBars;
  }

  setMetronomeEnabled(enabled: boolean): void {
    if (this.metronomeEnabled === enabled) return;
    this.metronomeEnabled = enabled;
    if (this.metronomeGain) {
      const target = enabled ? METRONOME_GAIN : 0;
      try {
        // Use Tone.immediate() (raw currentTime without scheduling lookahead)
        // so clicks already queued in the lookahead buffer are silenced right away.
        const now = Tone.immediate();
        this.metronomeGain.gain.cancelScheduledValues(now);
        this.metronomeGain.gain.rampTo(target, 0.01, now);
      } catch {
        this.metronomeGain.gain.value = target;
      }
    }
  }

  isMetronomeEnabled(): boolean {
    return this.metronomeEnabled;
  }

  private getEffectivelyMutedOwners(): Set<string> {
    const resolved = this.lastMixerTracks.map((t) => {
      const ov = this.lastMixerOverrides[t.id];
      return {
        id: t.id,
        muted: ov?.muted ?? t.muted,
        solo: ov?.solo ?? t.solo,
      };
    });
    const anySolo = resolved.some((r) => r.solo);
    const mutedOwners = new Set<string>();
    for (const item of resolved) {
      if (item.muted || (anySolo && !item.solo)) {
        mutedOwners.add(item.id);
      }
    }
    return mutedOwners;
  }

  private async waitForAudioBuffers(
    requestId: number,
    maxWaitMs = AUDIO_BUFFER_WAIT_TIMEOUT_MS
  ): Promise<boolean> {
    const deadline = Date.now() + maxWaitMs;
    const attemptedKeys = new Set<string>();
    while (true) {
      if (requestId !== this.playRequestId) return false;
      const mutedOwners = this.getEffectivelyMutedOwners();
      const pendingSet = new Set<Promise<void>>();
      for (const clip of this.latestClips.values()) {
        const key = audioBufferKey(clip);
        if (
          clip.type !== "audio" ||
          !clip.audioUrl ||
          !key ||
          attemptedKeys.has(key) ||
          this.isClipMuted(clip.id) ||
          mutedOwners.has(clip.ownerId)
        ) {
          continue;
        }
        if (!this.ensureLoaded(clip)) {
          attemptedKeys.add(key);
          const loadPromise = this.bufferLoadPromises.get(key);
          if (loadPromise) pendingSet.add(loadPromise);
        }
      }
      const pending = Array.from(pendingSet);
      if (pending.length === 0) return true;

      const remaining = deadline - Date.now();
      if (remaining <= 0) return true;

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timeoutId = setTimeout(() => resolve("timeout"), remaining);
      });
      const result = await Promise.race([
        Promise.all(pending).then(() => "loaded" as const),
        timeoutPromise,
      ]);
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (requestId !== this.playRequestId) return false;
      if (result === "timeout") return true;
    }
  }

  async preparePlayback(): Promise<boolean> {
    const requestId = ++this.playRequestId;
    await this.ensureStarted();
    if (requestId !== this.playRequestId) return false;
    return this.waitForAudioBuffers(requestId);
  }

  async play(options?: { waitForBuffers?: boolean }): Promise<boolean> {
    const playRequestId = ++this.playRequestId;
    await this.ensureStarted();
    if (playRequestId !== this.playRequestId) return false;
    if (options?.waitForBuffers !== false) {
      const ready = await this.waitForAudioBuffers(playRequestId);
      if (!ready) return false;
    }
    if (playRequestId !== this.playRequestId) return false;
    const transport = Tone.getTransport();
    if (this.sessionMode === "freejam") {
      const capSec = Math.min(
        MAX_FREEJAM_SECONDS,
        beatsToSeconds(totalLoopBeats(maxFreeJamBars(this.bpm)), this.bpm)
      );
      if (transport.seconds >= capSec - 0.1) {
        transport.seconds = 0;
        this.restorePartiallyScheduledClips();
      }
      this.maxDurationTriggered = false;
    }
    if (transport.state !== "started") {
      const resumeBeat = this.getBeatAtTransportTime();
      const startWhen = Tone.now();
      this.transportPlaying = true;
      transport.start(startWhen);
      if (resumeBeat > 0.005) {
        this.startSpanningAudioClipsAtBeat(resumeBeat, startWhen);
        this.startSpanningMidiClipsAtBeat(resumeBeat, startWhen);
      }
    } else {
      this.transportPlaying = true;
    }
    return true;
  }

  pause(): void {
    this.playRequestId += 1;
    this.transportPlaying = false;
    if (!this.started) return;
    const transport = Tone.getTransport();
    if (transport.state === "started") {
      transport.pause();
    }
    this.stopActivePlayback();
    this.flushPendingSwapsImmediately();
  }

  stop(): void {
    this.playRequestId += 1;
    this.transportPlaying = false;
    this.pendingSeekBeat = null;
    if (!this.started) return;
    const transport = Tone.getTransport();
    transport.stop();
    transport.seconds = 0;
    this.maxDurationTriggered = false;
    this.metronomeBeatCounter = 0;
    this.stopActivePlayback();
    this.restorePartiallyScheduledClips();
    this.flushPendingSwapsImmediately();
  }

  /**
   * Start the transport from `beat` `leadSec` from now (used when recording is
   * armed while stopped, so events scheduled at `beat` are not missed).
   */
  startFromBeat(beat: number, leadSec: number): void | Promise<void> {
    this.pendingSeekBeat = null;
    // Starts synchronously once audio is up, so a caller that already awaited
    // ensureStarted() has no gap in which its state could change.
    const go = () => {
      this.stopActivePlayback();
      this.restorePartiallyScheduledClips();
      this.maxDurationTriggered = false;
      this.transportPlaying = true;
      const transport = Tone.getTransport();
      const safeBeat = Math.max(0, beat);
      const startWhen = Tone.now() + leadSec;
      transport.seconds = beatsToSeconds(safeBeat, this.bpm);
      transport.start(startWhen);
      if (safeBeat > 0.005) {
        this.startSpanningAudioClipsAtBeat(safeBeat, startWhen);
        this.startSpanningMidiClipsAtBeat(safeBeat, startWhen);
      }
    };
    if (!this.started || Tone.getContext().state !== "running") {
      return this.ensureStarted().then(go);
    }
    go();
  }

  /**
   * Start the transport from beat 0 `leadSec` from now (used when recording is
   * armed while stopped, so events scheduled at beat 0 are not missed).
   */
  startFromBeginning(leadSec: number): void | Promise<void> {
    return this.startFromBeat(0, leadSec);
  }

  /**
   * Next bar line (wrapping to 0 in SyncLoop, or linear unwrapped in FreeJam)
   * at least `minLeadSec` ahead of the playhead, so scheduling it is never late.
   */
  getNextBarBeat(minLeadSec = 0.12): number {
    const beat = this.getCurrentBeat();
    let next = Math.ceil(beat / BEATS_PER_BAR) * BEATS_PER_BAR;
    if (beatsToSeconds(next - beat, this.bpm) < minLeadSec) next += BEATS_PER_BAR;
    if (this.sessionMode === "freejam") {
      const maxBeats = totalLoopBeats(maxFreeJamBars(this.bpm));
      return Math.min(Math.max(0, maxBeats - BEATS_PER_BAR), next);
    }
    const loopLen = totalLoopBeats(this.loopBars);
    return next % loopLen;
  }

  /** Run `cb(time)` once when the transport reaches `beat`; returns an id for `clearEvent`. */
  scheduleOnceAtBeat(beat: number, cb: (time: number) => void): number {
    return Tone.getTransport().scheduleOnce(cb, beatsToToneTime(beat));
  }

  clearEvent(id: number): void {
    Tone.getTransport().clear(id);
  }

  /** Subscribe to every loop wrap; `time` is the AudioContext time of beat 0. Returns an unsubscribe. */
  onLoopStart(cb: (time: number) => void): () => void {
    const transport = Tone.getTransport();
    transport.on("loopStart", cb);
    return () => {
      transport.off("loopStart", cb);
    };
  }

  private applySeekBeat(beat: number): void {
    const transport = Tone.getTransport();
    const wasPlaying = transport.state === "started" || this.transportPlaying;
    this.stopActivePlayback();
    this.restorePartiallyScheduledClips();
    this.maxDurationTriggered = false;

    let targetBeat: number;
    if (this.sessionMode === "freejam") {
      const maxBeats = totalLoopBeats(maxFreeJamBars(this.bpm));
      targetBeat = Math.max(0, Math.min(Math.max(0, maxBeats - 0.25), beat));
    } else {
      const loopLen = totalLoopBeats(this.loopBars);
      targetBeat = ((beat % loopLen) + loopLen) % loopLen;
    }

    transport.seconds = beatsToSeconds(targetBeat, this.bpm);
    if (wasPlaying) {
      // Immediately start any audio/MIDI clips spanning targetBeat at their exact
      // offset so seeking mid-clip or mid-tied-sustain plays without silence.
      const startWhen = Tone.now() + 0.005;
      this.startSpanningAudioClipsAtBeat(targetBeat, startWhen);
      this.startSpanningMidiClipsAtBeat(targetBeat, startWhen);
    }
  }

  /**
   * Spawn a fresh, stateless `ToneBufferSource` for one audio segment playback.
   * Avoids `Tone.Player`'s stateful `StateTimeline` (`increasing = true`), which
   * could silently drop future triggers after seeks, pauses, or restarts.
   */
  private startBufferSegment(
    entry: ScheduledClipEntry,
    buffer: AudioBuffer,
    time: number,
    offsetSec: number,
    safeDur: number
  ): void {
    if (!entry.muteGain) return;
    if (!entry.activeSources) {
      entry.activeSources = new Set();
    }
    const sources = entry.activeSources;
    const source = new Tone.ToneBufferSource({
      url: buffer,
      fadeIn: AUDIO_FADE_IN_SEC,
      fadeOut: AUDIO_FADE_OUT_SEC,
      onended: () => {
        sources.delete(source);
        try {
          source.dispose();
        } catch {
          // Ignore already-disposed source
        }
      },
    }).connect(entry.muteGain);
    sources.add(source);
    const playDur = Math.max(0.005, safeDur - AUDIO_FADE_OUT_SEC);
    try {
      source.start(time, offsetSec, playDur);
    } catch (err) {
      sources.delete(source);
      try {
        source.dispose();
      } catch {
        // Ignore already-disposed source
      }
      console.warn("JamSync: failed to start audio clip segment", err);
    }
  }

  /**
   * Start a single scheduled audio clip entry if one of its segments spans
   * `targetBeat` at the exact mid-clip sample offset.
   */
  private startSpanningAudioClipEntry(
    entry: ScheduledClipEntry,
    targetBeat: number,
    when: number
  ): void {
    if (entry.type !== "audio" || !entry.muteGain) return;
    const key = audioBufferKey(entry.clip);
    const buffer = key ? this.buffers.get(key) : null;
    if (!buffer) return;

    const effectiveBars = this.getMaxTimelineBars();
    const spanning = findSpanningAudioSegment(
      entry.clip,
      targetBeat,
      effectiveBars
    );
    if (!spanning) return;
    if (
      entry.partialMinStartBeat !== undefined &&
      spanning.segment.timelineStartBeat < entry.partialMinStartBeat - 1e-4
    ) {
      return;
    }

    const sourceDurationBeats = getClipSourceDurationBeats(entry.clip);
    const bufDur = buffer.duration;
    const offsetSec = mapClipSourceOffsetToSeconds(
      spanning.sourceBeatAtTarget,
      sourceDurationBeats,
      bufDur
    );
    if (offsetSec >= bufDur - 0.005) return;

    const remainSec = beatsToSeconds(spanning.remainingBeats, this.bpm);
    const safeDur = Math.max(0.01, Math.min(remainSec, bufDur - offsetSec));

    // Guard against Tone.Transport also firing the exact boundary callback a few ms later.
    if (Math.abs(targetBeat - spanning.segment.timelineStartBeat) < 0.05) {
      entry.skipScheduledBeat = spanning.segment.timelineStartBeat;
      entry.skipScheduledUntilMs = performance.now() + 250;
    }

    this.startBufferSegment(entry, buffer, when, offsetSec, safeDur);
  }

  /**
   * Start any scheduled audio clip whose segment spans `targetBeat` at the
   * exact mid-clip sample offset (fixes silence after seeking or resuming
   * playback anywhere after beat 1 of an audio/VST recording).
   */
  private startSpanningAudioClipsAtBeat(
    targetBeat: number,
    startTime?: number
  ): void {
    const when = startTime ?? Tone.now() + 0.005;
    for (const entry of this.scheduledClips.values()) {
      this.startSpanningAudioClipEntry(entry, targetBeat, when);
    }
  }

  /**
   * Restart any resolved MIDI notes on a single scheduled clip entry that
   * started before `targetBeat` and still sustain past `targetBeat`.
   */
  private startSpanningMidiClipEntry(
    entry: ScheduledClipEntry,
    targetBeat: number,
    when: number,
    mutedOwners: ReadonlySet<string>
  ): void {
    if (
      entry.type !== "midi" ||
      !entry.synth ||
      !entry.muteGain ||
      !entry.resolvedMidiEvents ||
      entry.resolvedMidiEvents.length === 0
    ) {
      return;
    }
    for (const ev of entry.resolvedMidiEvents) {
      if (
        entry.partialMinStartBeat !== undefined &&
        ev.timelineBeat < entry.partialMinStartBeat - 1e-4
      ) {
        continue;
      }
      const noteDurBeats = Math.min(
        ev.remainingBeats,
        Math.max(0.01, ev.note.durationBeats)
      );
      const noteEnd = ev.timelineBeat + noteDurBeats;
      if (ev.timelineBeat < targetBeat - 0.005 && noteEnd > targetBeat + 0.02) {
        const remainBeats = noteEnd - targetBeat;
        const durSec = Math.max(0.04, beatsToSeconds(remainBeats, this.bpm));
        const velocity = Math.min(1, Math.max(0.05, ev.note.velocity));
        const routedExternally =
          !this.isClipMuted(entry.clipId) &&
          !mutedOwners.has(entry.ownerId) &&
          externalBridge.shouldRouteClipToMidiOut(
            entry.ownerId,
            this.localUserId
          );
        if (routedExternally) {
          externalBridge.scheduleClipNote(
            entry.clipId,
            ev.note.note,
            velocity,
            when,
            durSec
          );
          if (externalBridge.shouldMuteLocalSynth()) {
            continue;
          }
        }
        try {
          entry.synth.triggerAttackRelease(ev.note.note, durSec, when, velocity);
        } catch {
          // Guard against rapid seek edge cases
        }
      }
    }
  }

  /**
   * Restart any resolved MIDI notes (including multi-clip tied sustains) that
   * started before `targetBeat` and still sustain past `targetBeat`, for their
   * remaining duration when seeking or resuming mid-note.
   */
  private startSpanningMidiClipsAtBeat(
    targetBeat: number,
    startTime?: number
  ): void {
    const when = startTime ?? Tone.now() + 0.005;
    const mutedOwners = this.getEffectivelyMutedOwners();

    for (const entry of this.scheduledClips.values()) {
      this.startSpanningMidiClipEntry(entry, targetBeat, when, mutedOwners);
    }
  }

  seekToBeat(beat: number): void {
    if (!this.started) {
      this.pendingSeekBeat = beat;
      void this.ensureStarted().catch(() => undefined);
      return;
    }
    this.applySeekBeat(beat);
  }

  /**
   * Immediately silence all currently playing audio players and sustaining MIDI
   * voices so Stop/Pause/Seek never leave unsynced audio clips ringing out.
   */
  private stopActivePlayback(): void {
    this.clearFreeJamLiveAuditions();
    // Use Tone.immediate() (without scheduling lookahead) so Stop/Pause/Seek
    // silences active players and synth voices immediately with zero tail lag.
    const now = Tone.immediate();
    for (const entry of this.scheduledClips.values()) {
      if (entry.activeSources) {
        for (const source of Array.from(entry.activeSources)) {
          entry.activeSources.delete(source);
          try {
            source.stop(now);
            source.dispose();
          } catch {
            // Ignore already-stopped or disposed source
          }
        }
      }
      if (entry.synth) {
        try {
          entry.synth.releaseAll(now);
        } catch {
          // Ignore already-released synth
        }
      }
    }
    externalBridge.allNotesOff();
    this.disposeRetiringClipsImmediately();
  }

  /**
   * Any FreeJam clip edited while actively sounding had its earlier triggers
   * skipped to avoid double-triggering; restore full schedules once stopped/seeked.
   */
  private restorePartiallyScheduledClips(): void {
    for (const [clipId, entry] of Array.from(this.scheduledClips.entries())) {
      if (entry.partialMinStartBeat !== undefined) {
        this.disposeScheduledClip(clipId);
        const latest = this.latestClips.get(clipId) ?? entry.clip;
        if (latest && this.ensureLoaded(latest)) {
          this.scheduleClipNow(latest);
        }
      }
    }
  }

  private clearFreeJamLiveAuditions(): void {
    const hadEntries = this.freeJamLiveEntries.size > 0;
    for (const entry of this.freeJamLiveEntries.values()) {
      this.disposeClipResources(entry);
    }
    this.freeJamLiveEntries.clear();
    this.freeJamStreamCursorBySubtrack.clear();
    this.freeJamPendingByStream.clear();
    for (const timer of this.freeJamStreamStallTimers.values()) {
      clearTimeout(timer);
    }
    this.freeJamStreamStallTimers.clear();
    this.freeJamSkippedSeqsByStream.clear();
    this.freeJamMaxScheduledSeqByStream.clear();
    if (hadEntries) {
      this.emitLiveAuditions();
    }
  }

  isPlaying(): boolean {
    if (!this.started) return false;
    return Tone.getTransport().state === "started";
  }

  private getBeatAtTransportTime(): number {
    const rawBeats = secondsToBeats(Tone.getTransport().seconds, this.bpm);
    if (this.sessionMode === "freejam") {
      const maxBeats = totalLoopBeats(maxFreeJamBars(this.bpm));
      return Math.max(0, Math.min(maxBeats, rawBeats));
    }
    const loopLen = totalLoopBeats(this.loopBars);
    return ((rawBeats % loopLen) + loopLen) % loopLen;
  }

  /**
   * Returns smooth floating-point beat in [0, effectiveBars * 4) for 60fps UI playhead.
   */
  getCurrentBeat(): number {
    if (!this.started) {
      if (this.pendingSeekBeat === null) return 0;
      if (this.sessionMode === "freejam") {
        const maxBeats = totalLoopBeats(maxFreeJamBars(this.bpm));
        return Math.max(0, Math.min(maxBeats, this.pendingSeekBeat));
      }
      const loopLen = totalLoopBeats(this.loopBars);
      return ((this.pendingSeekBeat % loopLen) + loopLen) % loopLen;
    }
    return this.getBeatAtTransportTime();
  }

  getMetronomeTickCount(): number {
    return this.metronomeBeatCounter;
  }

  /**
   * Apply local-first mixer state (volume, mute, solo) to each contributor's Tone.Channel.
   * Defers AudioNode creation until Tone.start() has unlocked the AudioContext.
   */
  syncMixer(
    tracks: ContributorTrack[],
    overrides: Record<string, Partial<MixerState>>
  ): void {
    this.lastMixerTracks = tracks;
    this.lastMixerOverrides = overrides;
    if (!this.started) return;
    this.applyMixer();
  }

  private applyMixer(): void {
    const resolved = this.lastMixerTracks.map((t) => {
      const ov = this.lastMixerOverrides[t.id];
      return {
        id: t.id,
        volume: ov?.volume ?? t.volume,
        muted: ov?.muted ?? t.muted,
        solo: ov?.solo ?? t.solo,
      };
    });

    const anySolo = resolved.some((r) => r.solo);

    for (const item of resolved) {
      const channel = this.getOrCreateTrackChannel(item.id);
      const effectiveMute = item.muted || (anySolo && !item.solo);
      // Set volume BEFORE mute: Tone.Volume's volume setter clears mute=false!
      if (!effectiveMute) {
        if (item.volume <= 0.001) {
          channel.volume.value = -Infinity;
        } else {
          channel.volume.value = Tone.gainToDb(Math.min(1.25, item.volume));
        }
      }
      channel.mute = effectiveMute;
    }
    this.cancelMutedExternalClipNotes();
  }

  /**
   * Synchronize committed clips from Y.Doc into Tone.Transport with
   * Boundary-Safe Rescheduling (Invariant 3).
   */
  syncClips(allClips: Clip[]): void {
    this.allClips = allClips;
    const keys = new Set(
      allClips
        .map((c) => audioBufferKey(c))
        .filter((k): k is string => Boolean(k))
    );
    for (const key of Array.from(this.buffers.keys())) {
      if (!keys.has(key)) {
        this.buffers.delete(key);
        this.bufferLoadPromises.delete(key);
        this.bufferLoadUrls.delete(key);
        this.bufferLoadControllers.get(key)?.abort();
        this.bufferLoadControllers.delete(key);
        this.deleteDecodeState(key);
      }
    }
    for (const key of Array.from(this.decodeStates.keys())) {
      if (!keys.has(key)) {
        this.deleteDecodeState(key);
      }
    }
    // Muted clips (older passes of a continuous recording) are simply not scheduled.
    const clips = allClips.filter((c) => !c.muted);
    const incomingMap = new Map<string, Clip>();
    for (const clip of clips) {
      incomingMap.set(clip.id, clip);
    }
    this.latestClips = incomingMap;
    this.recomputeMutedClips();

    // Defer Tone node creation and AudioBuffer decoding until first user gesture.
    if (!this.started) return;

    const mutedIds = new Set(
      allClips.filter((c) => c.muted).map((c) => c.id)
    );
    // A clip that is active again must not be removed at the boundary.
    for (const clipId of Array.from(this.deferredMutes.keys())) {
      if (incomingMap.has(clipId)) this.cancelDeferredMute(clipId);
    }

    const playing = this.isPlaying();
    const currentBeat = this.getCurrentBeat();
    const effectiveBars = this.getMaxTimelineBars();
    const isFreeJam = this.sessionMode === "freejam";
    const tieClips = this.getEffectiveTieClips(clips);
    const clipsOverlap = (a: Clip, b: Clip) =>
      a.ownerId === b.ownerId &&
      a.subtrackId === b.subtrackId &&
      a.startBeat < b.startBeat + b.durationBeats - 1e-4 &&
      b.startBeat < a.startBeat + a.durationBeats - 1e-4;
    const clipsTiedAdjacent = (a: Clip, b: Clip) =>
      a.type === "midi" &&
      b.type === "midi" &&
      a.ownerId === b.ownerId &&
      a.subtrackId === b.subtrackId &&
      (Math.abs(a.startBeat + a.durationBeats - b.startBeat) <= 0.05 ||
        Math.abs(b.startBeat + b.durationBeats - a.startBeat) <= 0.05);

    // 1. Dispose removed clips (and cancel any pending swaps for them).
    // Clips that were muted OR replaced by overlapping split/merge clips on the
    // same lane during playback are coordinated with step 2 so outgoing playback
    // is never cut off mid-pass or doubled.
    const outgoingCoordinated: string[] = [];
    for (const clipId of Array.from(this.scheduledClips.keys())) {
      if (!incomingMap.has(clipId)) {
        this.cancelPendingSwap(clipId);
        const old = this.scheduledClips.get(clipId)?.clip;
        const hasOverlappingReplacement =
          playing &&
          Boolean(old) &&
          clips.some((c) => clipsOverlap(old!, c));
        if (mutedIds.has(clipId) || hasOverlappingReplacement) {
          outgoingCoordinated.push(clipId);
        } else {
          this.cancelDeferredMute(clipId);
          this.disposeScheduledClip(clipId);
        }
      }
    }
    for (const clipId of Array.from(this.pendingSwaps.keys())) {
      if (!incomingMap.has(clipId)) {
        this.cancelPendingSwap(clipId);
      }
    }
    let removedLiveEntry = false;
    for (const [clipId, entry] of Array.from(this.freeJamLiveEntries.entries())) {
      if (!incomingMap.has(clipId)) {
        this.freeJamLiveEntries.delete(clipId);
        this.disposeClipResources(entry);
        removedLiveEntry = true;
      }
    }
    if (removedLiveEntry) {
      this.emitLiveAuditions();
    }
    for (const [streamKey, pendingMap] of Array.from(
      this.freeJamPendingByStream.entries()
    )) {
      for (const [seq, pendingClip] of Array.from(pendingMap.entries())) {
        if (!incomingMap.has(pendingClip.id)) {
          pendingMap.delete(seq);
        }
      }
      if (pendingMap.size === 0) {
        this.freeJamPendingByStream.delete(streamKey);
        const timer = this.freeJamStreamStallTimers.get(streamKey);
        if (timer !== undefined) {
          clearTimeout(timer);
          this.freeJamStreamStallTimers.delete(streamKey);
        }
      }
    }
    for (const clipId of Array.from(this.seenFreeJamClipIds)) {
      if (!incomingMap.has(clipId)) {
        this.seenFreeJamClipIds.delete(clipId);
      }
    }

    // Pre-compute coordinated boundary-safe replacement groups when playing.
    // In SyncLoop, any split/merge replacement touching an actively playing or
    // deferred outgoing clip defers ALL incoming replacements in that group to
    // the exact same loopStart boundary (preventing both mid-pass cutoffs on
    // merge and double-playback after a split cut).
    const syncLoopDeferredClipIds = new Set<string>();
    const syncLoopDeferredOutgoingIds = new Set<string>();
    const syncLoopWaitingOutgoingIds = new Set<string>();

    if (playing && !isFreeJam) {
      const deferredRanges: Clip[] = [];
      for (const clip of clips) {
        const sig = clipSignature(clip, effectiveBars, this.sessionMode, tieClips);
        const existing = this.scheduledClips.get(clip.id);
        const pending = this.pendingSwaps.get(clip.id);
        const unchanged =
          (existing && existing.signature === sig && !pending) ||
          (pending && pending.signature === sig);
        if (unchanged) {
          if (pending && existing) {
            deferredRanges.push(existing.clip);
          }
          continue;
        }
        const aheadOfPlayhead = clip.startBeat > currentBeat + 0.08;
        const existingActivelyPlaying =
          Boolean(existing) &&
          existing!.startBeat <= currentBeat + 0.02 &&
          currentBeat < existing!.soundingEndBeat;
        if (!(aheadOfPlayhead && !existingActivelyPlaying)) {
          syncLoopDeferredClipIds.add(clip.id);
          deferredRanges.push(clip);
          if (existing) {
            deferredRanges.push(existing.clip);
          }
        }
      }

      // Fixed-point expansion across overlapping outgoing <-> incoming clips and
      // adjacent tied MIDI segments so splits, merges, and tied unmutes swap
      // atomically at the exact same loopStart boundary.
      let changed = true;
      for (let pass = 0; changed && pass < 6; pass++) {
        changed = false;
        for (const outId of outgoingCoordinated) {
          const entry = this.scheduledClips.get(outId);
          const old = entry?.clip;
          if (!entry || !old) continue;
          const replacements = clips.filter((c) => clipsOverlap(old, c));
          if (replacements.some((c) => !this.ensureLoaded(c))) {
            if (!syncLoopWaitingOutgoingIds.has(outId)) {
              syncLoopWaitingOutgoingIds.add(outId);
              deferredRanges.push(old);
              changed = true;
            }
            continue;
          }
          const oldActivelyPlaying =
            old.startBeat <= currentBeat + 0.02 &&
            currentBeat < entry.soundingEndBeat;
          const shouldDeferOutgoing =
            oldActivelyPlaying ||
            this.deferredMutes.has(outId) ||
            replacements.some(
              (c) =>
                syncLoopDeferredClipIds.has(c.id) ||
                this.pendingSwaps.has(c.id) ||
                deferredRanges.some((r) => clipsOverlap(r, c))
            ) ||
            deferredRanges.some((r) => clipsTiedAdjacent(r, old));
          if (shouldDeferOutgoing && !syncLoopDeferredOutgoingIds.has(outId)) {
            syncLoopDeferredOutgoingIds.add(outId);
            deferredRanges.push(old);
            changed = true;
          }
        }
        for (const clip of clips) {
          if (syncLoopDeferredClipIds.has(clip.id)) continue;
          const sig = clipSignature(clip, effectiveBars, this.sessionMode, tieClips);
          const existing = this.scheduledClips.get(clip.id);
          if (existing && existing.signature === sig && !this.pendingSwaps.has(clip.id)) {
            continue;
          }
          if (
            deferredRanges.some(
              (r) => clipsOverlap(r, clip) || clipsTiedAdjacent(r, clip)
            )
          ) {
            syncLoopDeferredClipIds.add(clip.id);
            deferredRanges.push(clip);
            if (existing) deferredRanges.push(existing.clip);
            changed = true;
          }
        }
      }
    }

    // In FreeJam while playing, retire any sounding outgoing/replaced clip at its
    // resolved sounding end and record the covered beat per lane so newly inserted
    // split halves, merged clips, or tied neighbors never cut off or double-play.
    const freeJamCoveredEndByLane = new Map<string, number>();
    const laneKeyOf = (c: Pick<Clip, "ownerId" | "subtrackId">) =>
      `${c.ownerId}:${c.subtrackId}`;

    if (playing && isFreeJam) {
      for (const outId of outgoingCoordinated) {
        const entry = this.scheduledClips.get(outId);
        if (!entry) continue;
        const old = entry.clip;
        const replacements = clips.filter((c) => clipsOverlap(old, c));
        if (replacements.some((c) => !this.ensureLoaded(c))) {
          // Wait for replacement audio to finish decoding before retiring outgoing.
          continue;
        }
        const oldEnd = entry.soundingEndBeat;
        const oldActivelyPlaying =
          old.startBeat <= currentBeat + 0.02 && currentBeat < oldEnd;
        if (oldActivelyPlaying) {
          const remainSec = Math.max(0, beatsToSeconds(oldEnd - currentBeat, this.bpm));
          this.retireScheduledClipAt(outId, Tone.now() + remainSec);
          const lk = laneKeyOf(old);
          freeJamCoveredEndByLane.set(
            lk,
            Math.max(freeJamCoveredEndByLane.get(lk) ?? 0, oldEnd)
          );
        } else {
          this.cancelDeferredMute(outId);
          this.disposeScheduledClip(outId);
        }
      }
      // First pass over modified-in-place sounding clips (e.g. left half of split
      // or a tied origin whose future continuation moved) so newly added clips in
      // step 2 see the lane's coveredEnd immediately.
      for (const clip of clips) {
        const sig = clipSignature(clip, effectiveBars, this.sessionMode, tieClips);
        const existing = this.scheduledClips.get(clip.id);
        if (!existing || existing.signature === sig) continue;
        if (!this.ensureLoaded(clip)) continue;
        const existingEndBeat = existing.soundingEndBeat;
        const existingActivelyPlaying =
          existing.startBeat <= currentBeat + 0.02 && currentBeat < existingEndBeat;
        if (existingActivelyPlaying) {
          const lk = laneKeyOf(existing.clip);
          freeJamCoveredEndByLane.set(
            lk,
            Math.max(freeJamCoveredEndByLane.get(lk) ?? 0, existingEndBeat)
          );
        }
      }
    }

    // 2. Schedule new or changed clips with boundary safety
    for (const clip of clips) {
      const sig = clipSignature(clip, effectiveBars, this.sessionMode, tieClips);
      const existing = this.scheduledClips.get(clip.id);
      const pending = this.pendingSwaps.get(clip.id);

      if (!playing || !isFreeJam) {
        this.seenFreeJamClipIds.add(clip.id);
      }

      if (existing && existing.signature === sig && !pending) {
        continue; // Unchanged
      }
      if (pending && pending.signature === sig) {
        continue; // Already queued identically for next loop
      }

      // Not playable yet (still fetching / decoding): whatever is scheduled
      // for this clip stays; loading re-runs this sync.
      if (!this.ensureLoaded(clip)) continue;

      const liveCatchupLeadBeats = secondsToBeats(0.04, this.bpm);
      const isFreshRemoteLiveFreeJamChunk =
        isFreeJam &&
        playing &&
        !this.localRecordingActive &&
        !existing &&
        !this.seenFreeJamClipIds.has(clip.id) &&
        Boolean(this.localUserId) &&
        clip.ownerId !== this.localUserId &&
        Boolean(clip.freeJamStreamId) &&
        clip.startBeat <= currentBeat + liveCatchupLeadBeats;

      this.seenFreeJamClipIds.add(clip.id);

      const aheadOfPlayhead = clip.startBeat > currentBeat + 0.08;
      const existingActivelyPlaying =
        Boolean(existing) &&
        existing!.startBeat <= currentBeat + 0.02 &&
        currentBeat < existing!.soundingEndBeat;

      if (isFreeJam) {
        this.cancelPendingSwap(clip.id);
        const laneCoveredEnd = playing
          ? freeJamCoveredEndByLane.get(laneKeyOf(clip))
          : undefined;
        const willLiveAudition =
          isFreshRemoteLiveFreeJamChunk && laneCoveredEnd === undefined;
        if (playing && existing && existingActivelyPlaying) {
          // Preserve active audio/MIDI until its resolved sounding end while
          // replacing future triggers cleanly so edits never cut off sounding notes.
          const existingEndBeat = existing.soundingEndBeat;
          const minBeat = Math.max(existingEndBeat, laneCoveredEnd ?? 0);
          const remainSec = Math.max(
            0,
            beatsToSeconds(existingEndBeat - currentBeat, this.bpm)
          );
          this.retireScheduledClipAt(clip.id, Tone.now() + remainSec);
          this.scheduleClipNow(clip, { minStartBeat: minBeat });
        } else if (
          playing &&
          laneCoveredEnd !== undefined &&
          clip.startBeat < laneCoveredEnd - 1e-4
        ) {
          // Outgoing sounding clip on this lane is finishing until `laneCoveredEnd`;
          // defer this replacement/split-right clip's triggers until `laneCoveredEnd`.
          this.disposeScheduledClip(clip.id);
          this.scheduleClipNow(clip, { minStartBeat: laneCoveredEnd });
        } else if (willLiveAudition) {
          // Suppress all canonical triggers for this auditioned chunk until a
          // stop/seek or recording-guardrail restore re-enables its full schedule
          // so no notes or audio double-play.
          this.disposeScheduledClip(clip.id);
          this.scheduleClipNow(clip, {
            minStartBeat: clip.startBeat + clip.durationBeats + 1,
            suppressedForLiveAudition: true,
          });
        } else {
          this.disposeScheduledClip(clip.id);
          const scheduled = this.scheduleClipNow(clip);
          // If a brand-new remote clip arrives in FreeJam while playing (for
          // example, when the local-recording guardrail suppresses shifted live
          // auditions) and already canonically spans the live playhead without
          // any active split/merge handoff guard, immediately resume its exact
          // canonical audio offset or remaining MIDI sustain.
          if (
            playing &&
            !existing &&
            scheduled &&
            Boolean(this.localUserId) &&
            clip.ownerId !== this.localUserId &&
            clip.startBeat < currentBeat - 0.005 &&
            scheduled.soundingEndBeat > currentBeat + 0.02
          ) {
            const startWhen = Tone.now() + 0.005;
            if (scheduled.type === "audio") {
              this.startSpanningAudioClipEntry(scheduled, currentBeat, startWhen);
            } else {
              this.startSpanningMidiClipEntry(
                scheduled,
                currentBeat,
                startWhen,
                this.getEffectivelyMutedOwners()
              );
            }
          }
        }

        if (willLiveAudition) {
          // A remote peer's FreeJam chunk arrived after its recorded beat window
          // already passed our live playhead: audition it bar-aligned without
          // altering its canonical timeline position.
          this.enqueueFreeJamLiveAudition(clip);
        }
      } else if (
        !playing ||
        (aheadOfPlayhead &&
          !existingActivelyPlaying &&
          !syncLoopDeferredClipIds.has(clip.id))
      ) {
        // Safe to apply immediately on the current pass
        this.cancelPendingSwap(clip.id);
        this.disposeScheduledClip(clip.id);
        this.scheduleClipNow(clip);
      } else {
        // Invariant 3: newStartBeat <= currentPlayheadBeat, the clip's current
        // schedule is actively playing, or it belongs to a coordinated split/merge
        // replacement group. Swap cleanly together at loop wrap.
        this.queueClipForNextLoop(clip, sig);
      }
    }

    if (playing && isFreeJam && this.freeJamPendingByStream.size > 0) {
      for (const streamKey of Array.from(this.freeJamPendingByStream.keys())) {
        this.flushFreeJamLiveStream(streamKey);
      }
    }

    if (!isFreeJam) {
      for (const clipId of outgoingCoordinated) {
        if (syncLoopWaitingOutgoingIds.has(clipId)) {
          // Keep playing the outgoing take until all replacements finish decoding.
          continue;
        }
        const old = this.scheduledClips.get(clipId)?.clip;
        if (!old) continue;
        const next = clips.filter((c) => clipsOverlap(old, c));
        if (next.some((c) => !this.ensureLoaded(c))) continue;
        if (
          playing &&
          (syncLoopDeferredOutgoingIds.has(clipId) ||
            this.deferredMutes.has(clipId) ||
            next.some((c) => this.pendingSwaps.has(c.id)))
        ) {
          this.deferMute(clipId);
        } else {
          this.cancelDeferredMute(clipId);
          this.disposeScheduledClip(clipId);
        }
      }
    }
  }

  /** True once the clip can be played; otherwise starts loading its audio. */
  private ensureLoaded(clip: Clip): boolean {
    if (clip.type !== "audio") return true;
    const url = clip.audioUrl;
    const key = audioBufferKey(clip);
    if (!url || !key) return false;
    if (this.buffers.get(key)) {
      this.setDecodeState(key, { phase: "ready", progress: 100 });
      return true;
    }
    // If the audio bytes are already in Web Audio `decodeAudioData`, let that
    // decode finish instead of aborting and decoding a second time when OPFS
    // swaps `/api/audio/...` to a `blob:` URL.
    if (this.buffers.has(key) && this.decodeStates.get(key)?.phase === "decoding") {
      return false;
    }
    if (!this.buffers.has(key) || this.bufferLoadUrls.get(key) !== url) {
      this.bufferLoadControllers.get(key)?.abort();
      const controller = new AbortController();
      this.bufferLoadControllers.set(key, controller);
      this.buffers.set(key, null);
      this.bufferLoadUrls.set(key, url);
      this.setDecodeState(key, { phase: "loading", progress: 5 });

      const loadPromise: Promise<void> = (async () => {
        const isCurrent = () =>
          this.bufferLoadPromises.get(key) === loadPromise &&
          this.buffers.has(key) &&
          !this.buffers.get(key);

        const resolvedUrl = resolveAudioUrl(url);
        const res = await fetch(resolvedUrl, { signal: controller.signal });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} loading audio take`);
        }

        let arrayBuffer: ArrayBuffer;
        const totalBytes = Number(res.headers.get("content-length") ?? "0");
        if (res.body && Number.isFinite(totalBytes) && totalBytes > 0) {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let received = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              chunks.push(value);
              received += value.byteLength;
              if (isCurrent()) {
                const loadPct = Math.min(
                  50,
                  Math.max(5, Math.round((received / totalBytes) * 50))
                );
                this.setDecodeState(key, { phase: "loading", progress: loadPct });
              }
            }
          } finally {
            reader.releaseLock();
          }
          const merged = new Uint8Array(received);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          arrayBuffer = merged.buffer;
        } else {
          arrayBuffer = await res.arrayBuffer();
        }

        if (!isCurrent()) return;

        const byteLen = arrayBuffer.byteLength;
        const decodeStartMs = performance.now();
        this.setDecodeState(key, { phase: "decoding", progress: 52 });
        const progressTimer = setInterval(() => {
          if (!isCurrent()) {
            clearInterval(progressTimer);
            return;
          }
          this.setDecodeState(key, {
            phase: "decoding",
            progress: computeDecodeProgress(
              performance.now() - decodeStartMs,
              byteLen
            ),
          });
        }, 75);

        let buffer: AudioBuffer;
        try {
          buffer = await Tone.getContext().rawContext.decodeAudioData(
            arrayBuffer
          );
        } finally {
          clearInterval(progressTimer);
        }

        if (!isCurrent()) return;
        this.buffers.set(key, buffer);
        this.setDecodeState(key, { phase: "ready", progress: 100 });
        this.syncClips(this.allClips);
        if (this.isPlaying()) {
          const beatNow = this.getCurrentBeat();
          const when = Tone.now() + 0.005;
          for (const entry of this.scheduledClips.values()) {
            if (
              entry.type === "audio" &&
              audioBufferKey(entry.clip) === key &&
              (!entry.activeSources || entry.activeSources.size === 0)
            ) {
              this.startSpanningAudioClipEntry(entry, beatNow, when);
            }
          }
        }
      })()
        .catch((err) => {
          if (controller.signal.aborted) return;
          if (this.bufferLoadPromises.get(key) === loadPromise) {
            this.buffers.delete(key); // retried on the next sync
            this.setDecodeState(key, { phase: "error", progress: 0 });
            if (this.sessionMode === "freejam" && this.isPlaying()) {
              for (const streamKey of Array.from(
                this.freeJamPendingByStream.keys()
              )) {
                this.flushFreeJamLiveStream(streamKey);
              }
            }
          }
          console.warn("JamSync: could not load take audio", err);
        })
        .finally(() => {
          if (this.bufferLoadPromises.get(key) === loadPromise) {
            this.bufferLoadPromises.delete(key);
            this.bufferLoadUrls.delete(key);
            this.bufferLoadControllers.delete(key);
          }
        });
      this.bufferLoadPromises.set(key, loadPromise);
    }
    return false;
  }

  /**
   * Run `cb(boundaryTime)` at the exact loop wrap. Tone.Transport emits
   * "loopStart" AFTER every tick in the outgoing pass has fired and BEFORE
   * beat-0 events of the incoming pass are invoked, passing the exact future
   * AudioContext `boundaryTime` of beat 0.
   */
  private scheduleAtLoopBoundary(
    cb: (boundaryTime: number) => void
  ): () => void {
    let active = true;
    const off = this.onLoopStart((boundaryTime) => {
      if (!active) return;
      active = false;
      off();
      cb(boundaryTime);
    });
    return () => {
      if (!active) return;
      active = false;
      off();
    };
  }

  private deferMute(clipId: string): void {
    if (this.deferredMutes.has(clipId)) return;
    const cancel = this.scheduleAtLoopBoundary((boundaryTime) => {
      this.deferredMutes.delete(clipId);
      if (!this.latestClips.has(clipId)) {
        this.retireScheduledClipAt(clipId, boundaryTime);
      }
    });
    this.deferredMutes.set(clipId, cancel);
  }

  private cancelDeferredMute(clipId: string): void {
    const cancel = this.deferredMutes.get(clipId);
    if (cancel) {
      cancel();
      this.deferredMutes.delete(clipId);
    }
  }

  /** Test/debug snapshot of what is scheduled. */
  debugState(): {
    scheduled: string[];
    pending: string[];
    deferredMutes: string[];
    mutedClips: string[];
    mutedOwners: string[];
    soloedSubtracks: string[];
    liveAuditions: string[];
  } {
    return {
      scheduled: Array.from(this.scheduledClips.keys()),
      pending: Array.from(this.pendingSwaps.keys()),
      deferredMutes: Array.from(this.deferredMutes.keys()),
      mutedClips: Array.from(this.mutedClipIds),
      mutedOwners: Array.from(this.getEffectivelyMutedOwners()),
      soloedSubtracks: Array.from(this.soloedSubtrackIds),
      liveAuditions: Array.from(this.freeJamLiveEntries.keys()),
    };
  }

  private queueClipForNextLoop(clip: Clip, signature: string): void {
    const existingPending = this.pendingSwaps.get(clip.id);
    if (existingPending) {
      existingPending.cancel();
    }

    this.pendingListener?.(clip.id, true);

    const cancel = this.scheduleAtLoopBoundary((boundaryTime) => {
      const currentPending = this.pendingSwaps.get(clip.id);
      this.pendingSwaps.delete(clip.id);
      this.pendingListener?.(clip.id, false);

      const latest = this.latestClips.get(clip.id) ?? currentPending?.clip;
      if (latest && this.ensureLoaded(latest)) {
        // Retire the outgoing clip at the actual audio boundary so held notes
        // and late events finish cleanly while the replacement starts at beat 0.
        this.retireScheduledClipAt(clip.id, boundaryTime);
        this.scheduleClipNow(latest);
      }
    });

    this.pendingSwaps.set(clip.id, { clip, signature, cancel });
  }

  private cancelPendingSwap(clipId: string): void {
    const pending = this.pendingSwaps.get(clipId);
    if (pending) {
      pending.cancel();
      this.pendingSwaps.delete(clipId);
      this.pendingListener?.(clipId, false);
    }
  }

  private flushPendingSwapsImmediately(): void {
    for (const clipId of Array.from(this.deferredMutes.keys())) {
      this.cancelDeferredMute(clipId);
      if (!this.latestClips.has(clipId)) this.disposeScheduledClip(clipId);
    }
    for (const [clipId, pending] of Array.from(this.pendingSwaps.entries())) {
      pending.cancel();
      this.pendingSwaps.delete(clipId);
      this.pendingListener?.(clipId, false);

      const latest = this.latestClips.get(clipId) ?? pending.clip;
      if (latest && this.ensureLoaded(latest)) {
        this.disposeScheduledClip(clipId);
        this.scheduleClipNow(latest);
      }
    }
  }

  private buildScheduledClipEntry(
    clip: Clip,
    effectiveBars: number,
    options?: {
      minStartBeat?: number;
      suppressedForLiveAudition?: boolean;
      oneShot?: boolean;
      allActiveClips?: readonly Clip[];
    }
  ): ScheduledClipEntry | null {
    const channel = this.getOrCreateTrackChannel(clip.ownerId);
    const activeClips =
      options?.allActiveClips ??
      this.getEffectiveTieClips(Array.from(this.latestClips.values()));
    const sig = clipSignature(clip, effectiveBars, this.sessionMode, activeClips);
    const minStartBeat = options?.minStartBeat;
    const suppressedForLiveAudition = options?.suppressedForLiveAudition === true;
    const baseEndBeat = clip.startBeat + clip.durationBeats;

    if (clip.type === "midi") {
      const expanded = expandMidiClipNotesWithTies(
        clip,
        activeClips,
        effectiveBars
      ).filter(
        (ev) => minStartBeat === undefined || ev.timelineBeat >= minStartBeat - 1e-4
      );
      let soundingEndBeat = baseEndBeat;
      for (const ev of expanded) {
        const evEnd =
          ev.timelineBeat +
          Math.min(ev.remainingBeats, Math.max(0.01, ev.note.durationBeats));
        if (evEnd > soundingEndBeat) soundingEndBeat = evEnd;
      }
      if (expanded.length === 0) {
        // Keep entry registered with its resolved signature (e.g. when every note
        // in this segment is tied seamlessly from a preceding FreeJam segment, or
        // suppressed for a live trailing audition) so syncClips does not churn,
        // and restores automatically on stop/seek or neighbor edits.
        return {
          clipId: clip.id,
          signature: sig,
          ownerId: clip.ownerId,
          startBeat: clip.startBeat,
          soundingEndBeat: baseEndBeat,
          type: "midi",
          ...(minStartBeat !== undefined
            ? { partialMinStartBeat: minStartBeat }
            : {}),
          ...(suppressedForLiveAudition ? { suppressedForLiveAudition: true } : {}),
          clip,
        };
      }

      const muteGain = new Tone.Gain(this.isClipMuted(clip.id) ? 0 : 1).connect(
        channel
      );
      const synth = new Tone.PolySynth(Tone.Synth, {
        oscillator: { type: "triangle" },
        envelope: {
          attack: 0.015,
          decay: 0.15,
          sustain: 0.55,
          release: 0.35,
        },
      }).connect(muteGain);
      synth.volume.value = -6;

      const events: ScheduledMidiEvent[] = expanded.map((ev) => ({
        time: beatsToToneTime(ev.timelineBeat),
        midi: ev.note,
        remainingBeats: ev.remainingBeats,
      }));

      const part = new Tone.Part<ScheduledMidiEvent>((time, value) => {
        const maxSec = beatsToSeconds(value.remainingBeats, this.bpm);
        const durSec = Math.min(
          maxSec,
          Math.max(0.04, beatsToSeconds(value.midi.durationBeats, this.bpm))
        );
        const velocity = Math.min(1, Math.max(0.05, value.midi.velocity));
        const routedExternally =
          !this.isClipMuted(clip.id) &&
          !this.getEffectivelyMutedOwners().has(clip.ownerId) &&
          externalBridge.shouldRouteClipToMidiOut(clip.ownerId, this.localUserId);

        if (routedExternally) {
          externalBridge.scheduleClipNote(
            clip.id,
            value.midi.note,
            velocity,
            time,
            durSec
          );
          if (externalBridge.shouldMuteLocalSynth()) {
            return;
          }
        }
        synth.triggerAttackRelease(value.midi.note, durSec, time, velocity);
      }, events);

      part.loop = false;
      part.start(0);

      return {
        clipId: clip.id,
        signature: sig,
        ownerId: clip.ownerId,
        startBeat: clip.startBeat,
        soundingEndBeat,
        type: "midi",
        part,
        synth,
        muteGain,
        resolvedMidiEvents: expanded,
        ...(minStartBeat !== undefined ? { partialMinStartBeat: minStartBeat } : {}),
        ...(suppressedForLiveAudition ? { suppressedForLiveAudition: true } : {}),
        clip,
      };
    }

    // Audio clip scheduling (supports non-destructive left/right trim & self-looping)
    const key = audioBufferKey(clip);
    const buffer = key ? this.buffers.get(key) : null;
    if (clip.type === "audio" && buffer) {
      const rawSegments = expandAudioClipSegments(clip, effectiveBars);
      const segments =
        minStartBeat === undefined
          ? rawSegments
          : rawSegments.flatMap((seg) => {
              const segEnd = seg.timelineStartBeat + seg.durationBeats;
              if (segEnd <= minStartBeat + 0.01) return [];
              if (seg.timelineStartBeat >= minStartBeat - 1e-4) return [seg];
              // Slice a segment spanning minStartBeat so FreeJam merges take over
              // seamlessly right where the retired outgoing clip finishes.
              const skipBeats = minStartBeat - seg.timelineStartBeat;
              return [
                {
                  ...seg,
                  timelineStartBeat: Number(minStartBeat.toFixed(4)),
                  sourceStartBeat: Number((seg.sourceStartBeat + skipBeats).toFixed(4)),
                  durationBeats: Number(Math.max(0.01, segEnd - minStartBeat).toFixed(4)),
                },
              ];
            });
      if (segments.length === 0) {
        if (minStartBeat !== undefined) {
          // Keep entry registered with its new signature so syncClips does not
          // re-churn; full triggers restore on stop/seek.
          return {
            clipId: clip.id,
            signature: sig,
            ownerId: clip.ownerId,
            startBeat: clip.startBeat,
            soundingEndBeat: baseEndBeat,
            type: "audio",
            partialMinStartBeat: minStartBeat,
            ...(suppressedForLiveAudition ? { suppressedForLiveAudition: true } : {}),
            clip,
          };
        }
        return null;
      }
      const muteGain = new Tone.Gain(this.isClipMuted(clip.id) ? 0 : 1).connect(channel);
      const activeSources = new Set<Tone.ToneBufferSource>();

      const sourceDurationBeats = getClipSourceDurationBeats(clip);
      const transportEventIds: number[] = [];
      const entryRef: { current: ScheduledClipEntry | null } = { current: null };
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]!;
        const startPos = beatsToToneTime(seg.timelineStartBeat);
        const scheduleFn = options?.oneShot
          ? Tone.getTransport().scheduleOnce.bind(Tone.getTransport())
          : Tone.getTransport().schedule.bind(Tone.getTransport());
        const eventId = scheduleFn((time) => {
          if (Tone.getTransport().state !== "started") return;
          const activeEntry = entryRef.current;
          if (!activeEntry) return;
          if (
            activeEntry.skipScheduledBeat !== undefined &&
            activeEntry.skipScheduledUntilMs !== undefined &&
            Math.abs(activeEntry.skipScheduledBeat - seg.timelineStartBeat) < 1e-3 &&
            performance.now() <= activeEntry.skipScheduledUntilMs
          ) {
            activeEntry.skipScheduledBeat = undefined;
            activeEntry.skipScheduledUntilMs = undefined;
            return;
          }
          const bufDur = buffer.duration;
          // Map source offset proportionally to original buffer duration (tempo-independent)
          // and compute segment duration live from current BPM so tempo changes never overlap.
          const offsetSec = mapClipSourceOffsetToSeconds(
            seg.sourceStartBeat,
            sourceDurationBeats,
            bufDur
          );
          if (offsetSec >= bufDur - 0.005) return;
          const segDurSec = beatsToSeconds(seg.durationBeats, this.bpm);
          const safeDur = Math.max(0.01, Math.min(segDurSec, bufDur - offsetSec));
          this.startBufferSegment(activeEntry, buffer, time, offsetSec, safeDur);
        }, startPos);
        transportEventIds.push(eventId);
      }

      const entry: ScheduledClipEntry = {
        clipId: clip.id,
        signature: sig,
        ownerId: clip.ownerId,
        startBeat: clip.startBeat,
        soundingEndBeat: baseEndBeat,
        type: "audio",
        activeSources,
        muteGain,
        transportEventIds,
        ...(minStartBeat !== undefined ? { partialMinStartBeat: minStartBeat } : {}),
        ...(suppressedForLiveAudition ? { suppressedForLiveAudition: true } : {}),
        clip,
      };
      entryRef.current = entry;
      return entry;
    }

    return null;
  }

  private scheduleClipNow(
    clip: Clip,
    options?: { minStartBeat?: number; suppressedForLiveAudition?: boolean }
  ): ScheduledClipEntry | null {
    const effectiveBars = this.getMaxTimelineBars();
    const entry = this.buildScheduledClipEntry(clip, effectiveBars, options);
    if (entry) {
      this.scheduledClips.set(clip.id, entry);
    }
    return entry;
  }

  private freeJamStreamKey(clip: Pick<Clip, "subtrackId" | "freeJamStreamId">): string {
    return `${clip.subtrackId}:${clip.freeJamStreamId ?? ""}`;
  }

  /**
   * Enqueue a freshly decoded remote FreeJam chunk into the ordered trailing
   * live-feed pipeline so concurrent async audio decodes always audition in
   * strict `freeJamStreamSeq` order (never playing a later chunk before an
   * earlier still-decoding predecessor).
   */
  private enqueueFreeJamLiveAudition(clip: Clip): void {
    if (this.localRecordingActive) return;
    if (!clip.freeJamStreamId || clip.freeJamStreamSeq === undefined) {
      this.scheduleFreeJamLiveAuditionNow(clip);
      return;
    }
    const streamKey = this.freeJamStreamKey(clip);
    const maxScheduled = this.freeJamMaxScheduledSeqByStream.get(streamKey) ?? -1;
    if (clip.freeJamStreamSeq <= maxScheduled) {
      // An older chunk arrived after later chunks already began auditioning;
      // keep it at its canonical timeline beat rather than playing it out of order.
      return;
    }
    let pendingMap = this.freeJamPendingByStream.get(streamKey);
    if (!pendingMap) {
      pendingMap = new Map();
      this.freeJamPendingByStream.set(streamKey, pendingMap);
    }
    pendingMap.set(clip.freeJamStreamSeq, clip);
    this.flushFreeJamLiveStream(streamKey);
  }

  private getEarliestBlockingPredecessorSeq(
    streamKey: string,
    subtrackId: string,
    streamId: string,
    targetSeq: number
  ): number | null {
    const pendingMap = this.freeJamPendingByStream.get(streamKey);
    const skipped = this.freeJamSkippedSeqsByStream.get(streamKey);
    const maxScheduled = this.freeJamMaxScheduledSeqByStream.get(streamKey) ?? -1;
    let earliest: number | null = null;

    for (const other of this.allClips) {
      if (
        other.muted ||
        other.subtrackId !== subtrackId ||
        other.freeJamStreamId !== streamId ||
        other.freeJamStreamSeq === undefined
      ) {
        continue;
      }
      const seq = other.freeJamStreamSeq;
      if (seq >= targetSeq || seq <= maxScheduled) continue;
      if (skipped?.has(seq) || pendingMap?.has(seq)) continue;
      if (this.seenFreeJamClipIds.has(other.id)) continue;
      if (other.type === "audio") {
        const key = audioBufferKey(other);
        if (key && this.decodeStates.get(key)?.phase === "error") continue;
      }
      if (earliest === null || seq < earliest) {
        earliest = seq;
      }
    }
    return earliest;
  }

  private flushFreeJamLiveStream(streamKey: string): void {
    const pendingMap = this.freeJamPendingByStream.get(streamKey);
    if (!pendingMap || pendingMap.size === 0) {
      this.freeJamPendingByStream.delete(streamKey);
      const timer = this.freeJamStreamStallTimers.get(streamKey);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.freeJamStreamStallTimers.delete(streamKey);
      }
      return;
    }

    const sortedSeqs = Array.from(pendingMap.keys()).sort((a, b) => a - b);
    let blockedOnSeq: number | null = null;

    for (const seq of sortedSeqs) {
      const clip = pendingMap.get(seq);
      if (!clip || !clip.freeJamStreamId) {
        pendingMap.delete(seq);
        continue;
      }
      const blockingSeq = this.getEarliestBlockingPredecessorSeq(
        streamKey,
        clip.subtrackId,
        clip.freeJamStreamId,
        seq
      );
      if (blockingSeq !== null) {
        blockedOnSeq = blockingSeq;
        break;
      }
      pendingMap.delete(seq);
      const prevMax = this.freeJamMaxScheduledSeqByStream.get(streamKey) ?? -1;
      if (seq > prevMax) {
        this.freeJamMaxScheduledSeqByStream.set(streamKey, seq);
      }
      this.scheduleFreeJamLiveAuditionNow(clip);
    }

    const existingTimer = this.freeJamStreamStallTimers.get(streamKey);
    if (pendingMap.size === 0) {
      this.freeJamPendingByStream.delete(streamKey);
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        this.freeJamStreamStallTimers.delete(streamKey);
      }
    } else if (blockedOnSeq !== null && existingTimer === undefined) {
      const stalledSeq = blockedOnSeq;
      const timerId = setTimeout(() => {
        this.freeJamStreamStallTimers.delete(streamKey);
        if (
          !this.isPlaying() ||
          this.sessionMode !== "freejam" ||
          this.localRecordingActive
        ) {
          return;
        }
        let skipped = this.freeJamSkippedSeqsByStream.get(streamKey);
        if (!skipped) {
          skipped = new Set();
          this.freeJamSkippedSeqsByStream.set(streamKey, skipped);
        }
        skipped.add(stalledSeq);
        this.flushFreeJamLiveStream(streamKey);
      }, AUDIO_BUFFER_WAIT_TIMEOUT_MS);
      this.freeJamStreamStallTimers.set(streamKey, timerId);
    }
  }

  /**
   * Queue a one-shot, bar-aligned live audition of a remote peer's newly
   * arrived FreeJam chunk when its canonical beat window already passed the
   * local playhead, chaining consecutive chunks per subtrack gap-free.
   */
  private scheduleFreeJamLiveAuditionNow(clip: Clip): void {
    const effectiveBars = this.getMaxTimelineBars();
    const maxBeats = totalLoopBeats(effectiveBars);
    const nextBar = this.getNextBarBeat(0.04);
    const prevCursor =
      this.freeJamStreamCursorBySubtrack.get(clip.subtrackId) ?? 0;
    const liveStartBeat = Math.max(nextBar, prevCursor);
    if (liveStartBeat >= maxBeats - 0.25) return;

    const liveEndBeat = Math.min(maxBeats, liveStartBeat + clip.durationBeats);
    this.freeJamStreamCursorBySubtrack.set(clip.subtrackId, liveEndBeat);

    const existingLive = this.freeJamLiveEntries.get(clip.id);
    if (existingLive) {
      this.freeJamLiveEntries.delete(clip.id);
      this.disposeClipResources(existingLive);
    }

    const shiftedClip: Clip = { ...clip, startBeat: liveStartBeat };
    const entry = this.buildScheduledClipEntry(shiftedClip, effectiveBars, {
      oneShot: true,
      allActiveClips: [shiftedClip],
    });
    if (!entry) {
      if (existingLive) this.emitLiveAuditions();
      return;
    }

    // Auto-dispose the transient audition shortly after its shifted end beat passes.
    // Defer disposal off Tone's clock callback so player.stop()/releaseAll() never
    // trigger Tone.js's scheduled-callback timing warning.
    const cleanupBeat = Math.min(maxBeats, liveEndBeat + 0.5);
    const cleanupId = Tone.getTransport().scheduleOnce(() => {
      setTimeout(() => {
        if (this.freeJamLiveEntries.get(clip.id) === entry) {
          this.freeJamLiveEntries.delete(clip.id);
          this.disposeClipResources(entry);
          this.emitLiveAuditions();
        }
      }, 0);
    }, beatsToToneTime(cleanupBeat));
    entry.transportEventIds = [...(entry.transportEventIds ?? []), cleanupId];
    this.freeJamLiveEntries.set(clip.id, entry);
    this.emitLiveAuditions();
  }

  private disposeClipResources(entry: ScheduledClipEntry): void {
    externalBridge.cancelClipNotes(entry.clipId);
    if (entry.transportEventIds) {
      for (const id of entry.transportEventIds) {
        Tone.getTransport().clear(id);
      }
      entry.transportEventIds = undefined;
    }
    if (entry.activeSources) {
      for (const source of Array.from(entry.activeSources)) {
        entry.activeSources.delete(source);
        try {
          source.stop();
          source.dispose();
        } catch {
          // Ignore already-disposed source
        }
      }
      entry.activeSources = undefined;
    }
    if (entry.part) {
      try {
        entry.part.stop();
        entry.part.dispose();
      } catch {
        // Ignore already-disposed part
      }
      entry.part = undefined;
    }
    if (entry.synth) {
      try {
        entry.synth.releaseAll();
        entry.synth.dispose();
      } catch {
        // Ignore already-disposed synth
      }
      entry.synth = undefined;
    }
    entry.muteGain?.dispose();
    entry.muteGain = undefined;
  }

  /**
   * Unschedule future triggers immediately (so the old take cannot fire on the
   * new pass) while keeping its active synth/player audible until the exact
   * AudioContext `boundaryTime`, then disposing nodes after the release tail.
   */
  private retireScheduledClipAt(clipId: string, boundaryTime: number): void {
    const entry = this.scheduledClips.get(clipId);
    if (!entry) return;
    this.scheduledClips.delete(clipId);

    if (entry.transportEventIds) {
      for (const id of entry.transportEventIds) {
        Tone.getTransport().clear(id);
      }
      entry.transportEventIds = undefined;
    }
    if (entry.part) {
      try {
        entry.part.stop();
        entry.part.dispose();
      } catch {
        // Ignore already-disposed part
      }
      entry.part = undefined;
    }

    const now = Tone.now();
    const stopAt = Math.max(now, boundaryTime);
    let tailMs = 100;

    if (entry.activeSources) {
      for (const source of entry.activeSources) {
        try {
          source.stop(stopAt);
        } catch {
          // Ignore already-stopped source
        }
      }
    }
    if (entry.synth) {
      try {
        entry.synth.releaseAll(stopAt);
      } catch {
        // Ignore already-released synth
      }
      // PolySynth envelope release is 0.35s; allow release tail before disposal.
      tailMs = 450;
    }

    const delayMs = Math.max(0, Math.ceil((stopAt - now) * 1000)) + tailMs;
    const retiring: RetiringClipEntry = {
      entry,
      timerId: setTimeout(() => {
        this.retiringClips.delete(retiring);
        this.disposeClipResources(entry);
      }, delayMs),
    };
    this.retiringClips.add(retiring);
  }

  private disposeRetiringClipsImmediately(): void {
    for (const retiring of Array.from(this.retiringClips)) {
      clearTimeout(retiring.timerId);
      this.retiringClips.delete(retiring);
      this.disposeClipResources(retiring.entry);
    }
  }

  private disposeScheduledClip(clipId: string): void {
    const entry = this.scheduledClips.get(clipId);
    if (!entry) return;
    this.scheduledClips.delete(clipId);
    this.disposeClipResources(entry);
  }

  disposeAll(): void {
    this.allClips = [];
    for (const controller of this.bufferLoadControllers.values()) {
      controller.abort();
    }
    this.bufferLoadControllers.clear();
    this.buffers.clear();
    this.bufferLoadPromises.clear();
    this.bufferLoadUrls.clear();
    if (this.decodeStates.size > 0) {
      this.decodeStates.clear();
      this.emitDecodeState();
    }
    this.stop();
    this.restorePartiallyScheduledClips();
    this.clearFreeJamLiveAuditions();
    this.seenFreeJamClipIds.clear();
    this.disposeRetiringClipsImmediately();
    for (const clipId of Array.from(this.scheduledClips.keys())) {
      this.disposeScheduledClip(clipId);
    }
    for (const channel of this.trackChannels.values()) {
      channel.dispose();
    }
    this.trackChannels.clear();
    if (this.metronomeEventId !== null) {
      Tone.getTransport().clear(this.metronomeEventId);
      this.metronomeEventId = null;
    }
    Tone.getTransport().cancel(0);
    this.metronomeSynth?.dispose();
    this.metronomeSynth = null;
    this.metronomeGain?.dispose();
    this.metronomeGain = null;
    this.masterLimiter?.dispose();
    this.masterLimiter = null;
    this.localRecordingActive = false;
    this.started = false;
  }
}

const GLOBAL_ENGINE_KEY = "__jamsyncActiveEngine";
const globalScope = globalThis as Record<string, unknown>;
if (
  globalScope[GLOBAL_ENGINE_KEY] &&
  typeof (globalScope[GLOBAL_ENGINE_KEY] as AudioEngine).disposeAll ===
    "function"
) {
  (globalScope[GLOBAL_ENGINE_KEY] as AudioEngine).disposeAll();
}

export const audioEngine = new AudioEngine();
globalScope[GLOBAL_ENGINE_KEY] = audioEngine;

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    audioEngine.disposeAll();
  });
}

if (typeof window !== "undefined" && /[?&]debug\b/.test(window.location.search)) {
  (window as unknown as { __jamsyncEngine?: AudioEngine }).__jamsyncEngine = audioEngine;
}
