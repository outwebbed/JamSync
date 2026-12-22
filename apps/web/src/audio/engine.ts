import * as Tone from "tone";
import { resolveAudioUrl } from "../config";
import {
  BEATS_PER_BAR,
  DEFAULT_BPM,
  DEFAULT_LOOP_BARS,
  beatsToSeconds,
  beatsToToneTime,
  clampBpm,
  isClipMutedByPartnerMode,
  secondsToBeats,
  totalLoopBeats,
  type Clip,
  type ContributorTrack,
  type MidiNote,
  type PartnerMuteMode,
} from "@jamsync/shared";

const AUDIO_BUFFER_WAIT_TIMEOUT_MS = 2500;

interface ScheduledMidiEvent {
  time: string;
  midi: MidiNote;
}

interface ScheduledClipEntry {
  clipId: string;
  signature: string;
  ownerId: string;
  startBeat: number;
  type: "audio" | "midi";
  player?: Tone.Player;
  loadPromise?: Promise<void>;
  part?: Tone.Part<ScheduledMidiEvent>;
  synth?: Tone.PolySynth;
  muteGain?: Tone.Gain;
  transportEventId?: number;
}

interface PendingSwap {
  clip: Clip;
  scheduleOnceId: number;
}

export interface MixerState {
  volume: number;
  muted: boolean;
  solo: boolean;
}

type PendingChangeListener = (clipId: string, pending: boolean) => void;

function clipSignature(clip: Clip): string {
  const midiKey = clip.midiNotes
    ? clip.midiNotes
        .map(
          (n) =>
            `${n.note}@${n.timeBeat.toFixed(3)}:${n.durationBeats.toFixed(3)}:${n.velocity.toFixed(2)}`
        )
        .join("|")
    : "";
  return `${clip.type}|${clip.ownerId}|${clip.subtrackId}|${clip.startBeat.toFixed(4)}|${clip.durationBeats.toFixed(4)}|${clip.audioUrl ?? ""}|${midiKey}`;
}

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
  private startPromise: Promise<void> | null = null;
  private pendingSeekBeat: number | null = null;
  private playRequestId = 0;
  private bpm = DEFAULT_BPM;
  private loopBars: number = DEFAULT_LOOP_BARS;
  private metronomeEnabled = true;

  private metronomeSynth: Tone.MembraneSynth | null = null;
  private metronomeGain: Tone.Gain | null = null;
  private metronomeEventId: number | null = null;
  private metronomeBeatCounter = 0;

  private masterLimiter: Tone.Limiter | null = null;
  private trackChannels = new Map<string, Tone.Channel>();
  private scheduledClips = new Map<string, ScheduledClipEntry>();
  private pendingSwaps = new Map<string, PendingSwap>();
  private latestClips = new Map<string, Clip>();
  private lastMixerTracks: ContributorTrack[] = [];
  private lastMixerOverrides: Record<string, Partial<MixerState>> = {};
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
  private mutedClipIds = new Set<string>();

  setPendingChangeListener(listener: PendingChangeListener | null): void {
    this.pendingListener = listener;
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
    this.partnerMute = { mode, currentUserId, baselineClipIds };
    this.recomputeMutedClips();
  }

  private isClipMuted(clipId: string): boolean {
    return this.mutedClipIds.has(clipId);
  }

  private recomputeMutedClips(): void {
    const nextMuted = new Set<string>();
    const { mode, currentUserId, baselineClipIds } = this.partnerMute;

    if (mode !== "off" && currentUserId) {
      for (const clip of this.latestClips.values()) {
        if (isClipMutedByPartnerMode(clip, currentUserId, mode, baselineClipIds)) {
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
    }

    this.mutedClipIds = nextMuted;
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
    this.metronomeGain = new Tone.Gain(0.45).connect(master);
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
          if (this.latestClips.size > 0) {
            this.syncClips(Array.from(this.latestClips.values()));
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
    transport.loop = true;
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
   */
  playCountInClick(isDownbeat: boolean, time?: number): void {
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
  }

  getBpm(): number {
    return this.bpm;
  }

  setLoopBars(nextLoopBars: number): void {
    const safeBars = Math.max(1, Math.round(nextLoopBars));
    if (this.loopBars === safeBars) return;
    this.loopBars = safeBars;
    if (!this.started) return;
    const transport = Tone.getTransport();
    transport.loop = true;
    transport.loopStart = 0;
    transport.loopEnd = `${safeBars}:0:0`;

    // If transport is past the shortened loop boundary, wrap cleanly
    const currentBeat = this.getCurrentBeat();
    if (currentBeat >= totalLoopBeats(safeBars)) {
      transport.seconds = 0;
    }
  }

  getLoopBars(): number {
    return this.loopBars;
  }

  setMetronomeEnabled(enabled: boolean): void {
    this.metronomeEnabled = enabled;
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
    while (true) {
      if (requestId !== this.playRequestId) return false;
      const mutedOwners = this.getEffectivelyMutedOwners();
      const pending = Array.from(this.scheduledClips.values()).flatMap((entry) =>
        entry.loadPromise &&
        !this.isClipMuted(entry.clipId) &&
        !mutedOwners.has(entry.ownerId)
          ? [entry.loadPromise]
          : []
      );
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
    if (transport.state !== "started") {
      transport.start();
    }
    return true;
  }

  pause(): void {
    this.playRequestId += 1;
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
    this.pendingSeekBeat = null;
    if (!this.started) return;
    const transport = Tone.getTransport();
    transport.stop();
    transport.seconds = 0;
    this.metronomeBeatCounter = 0;
    this.stopActivePlayback();
    this.flushPendingSwapsImmediately();
  }

  private applySeekBeat(beat: number): void {
    const loopLen = totalLoopBeats(this.loopBars);
    const wrapped = ((beat % loopLen) + loopLen) % loopLen;
    this.stopActivePlayback();
    Tone.getTransport().seconds = beatsToSeconds(wrapped, this.bpm);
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
    const now = Tone.now();
    for (const entry of this.scheduledClips.values()) {
      if (entry.player) {
        try {
          entry.player.stop(now);
        } catch {
          // Ignore already-stopped or unloaded player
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
  }

  isPlaying(): boolean {
    if (!this.started) return false;
    return Tone.getTransport().state === "started";
  }

  private getBeatAtTransportTime(): number {
    const loopLen = totalLoopBeats(this.loopBars);
    const rawBeats = secondsToBeats(Tone.getTransport().seconds, this.bpm);
    return ((rawBeats % loopLen) + loopLen) % loopLen;
  }

  /**
   * Returns smooth floating-point beat in [0, loopBars * 4) for 60fps UI playhead.
   */
  getCurrentBeat(): number {
    if (!this.started) {
      if (this.pendingSeekBeat === null) return 0;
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
      channel.mute = effectiveMute;
      if (item.volume <= 0.001) {
        channel.volume.value = -Infinity;
      } else {
        channel.volume.value = Tone.gainToDb(Math.min(1.25, item.volume));
      }
    }
  }

  /**
   * Synchronize committed clips from Y.Doc into Tone.Transport with
   * Boundary-Safe Rescheduling (Invariant 3).
   */
  syncClips(clips: Clip[]): void {
    const incomingMap = new Map<string, Clip>();
    for (const clip of clips) {
      incomingMap.set(clip.id, clip);
    }
    this.latestClips = incomingMap;
    this.recomputeMutedClips();

    // Defer Tone node creation until the user's first gesture unlocks AudioContext.
    if (!this.started) return;

    // 1. Dispose removed clips (and cancel any pending swaps for them)
    for (const clipId of Array.from(this.scheduledClips.keys())) {
      if (!incomingMap.has(clipId)) {
        this.cancelPendingSwap(clipId);
        this.disposeScheduledClip(clipId);
      }
    }
    for (const clipId of Array.from(this.pendingSwaps.keys())) {
      if (!incomingMap.has(clipId)) {
        this.cancelPendingSwap(clipId);
      }
    }

    const playing = this.isPlaying();
    const currentBeat = this.getCurrentBeat();

    // 2. Schedule new or changed clips with boundary safety
    for (const clip of clips) {
      const sig = clipSignature(clip);
      const existing = this.scheduledClips.get(clip.id);
      const pending = this.pendingSwaps.get(clip.id);

      if (existing && existing.signature === sig && !pending) {
        continue; // Unchanged
      }
      if (pending && clipSignature(pending.clip) === sig) {
        continue; // Already queued identically for next loop
      }

      const aheadOfPlayhead = clip.startBeat > currentBeat + 0.08;

      if (!playing || aheadOfPlayhead) {
        // Safe to apply immediately on the current pass
        this.cancelPendingSwap(clip.id);
        this.disposeScheduledClip(clip.id);
        this.scheduleClipNow(clip);
      } else {
        // Invariant 3: newStartBeat <= currentPlayheadBeat during playback.
        // Do NOT glitch/jump mid-clip. Flag pendingNextLoop and swap cleanly
        // right before the loop wraps to beat 0.
        this.queueClipForNextLoop(clip);
      }
    }
  }

  private queueClipForNextLoop(clip: Clip): void {
    const transport = Tone.getTransport();
    const existingPending = this.pendingSwaps.get(clip.id);
    if (existingPending) {
      transport.clear(existingPending.scheduleOnceId);
    }

    this.pendingListener?.(clip.id, true);

    // Schedule the swap just before the loop boundary (1/16 beat ahead of wrap)
    // so even clips moved to beat 0 trigger cleanly at the top of the next pass.
    const loopLen = totalLoopBeats(this.loopBars);
    const swapBeat = Math.max(0, loopLen - 0.125);
    const swapTime = beatsToToneTime(swapBeat);

    const scheduleOnceId = transport.scheduleOnce(() => {
      const currentPending = this.pendingSwaps.get(clip.id);
      this.pendingSwaps.delete(clip.id);
      this.pendingListener?.(clip.id, false);

      const latest = this.latestClips.get(clip.id) ?? currentPending?.clip;
      if (latest) {
        this.disposeScheduledClip(clip.id);
        this.scheduleClipNow(latest);
      }
    }, swapTime);

    this.pendingSwaps.set(clip.id, { clip, scheduleOnceId });
  }

  private cancelPendingSwap(clipId: string): void {
    const pending = this.pendingSwaps.get(clipId);
    if (pending) {
      Tone.getTransport().clear(pending.scheduleOnceId);
      this.pendingSwaps.delete(clipId);
      this.pendingListener?.(clipId, false);
    }
  }

  private flushPendingSwapsImmediately(): void {
    for (const [clipId, pending] of Array.from(this.pendingSwaps.entries())) {
      Tone.getTransport().clear(pending.scheduleOnceId);
      this.pendingSwaps.delete(clipId);
      this.pendingListener?.(clipId, false);

      const latest = this.latestClips.get(clipId) ?? pending.clip;
      this.disposeScheduledClip(clipId);
      if (latest) {
        this.scheduleClipNow(latest);
      }
    }
  }

  private scheduleClipNow(clip: Clip): void {
    const channel = this.getOrCreateTrackChannel(clip.ownerId);
    const sig = clipSignature(clip);

    if (clip.type === "midi") {
      const notes = clip.midiNotes ?? [];
      const muteGain = new Tone.Gain(this.isClipMuted(clip.id) ? 0 : 1).connect(channel);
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

      const loopLen = totalLoopBeats(this.loopBars);
      const events: ScheduledMidiEvent[] = [];
      for (const n of notes) {
        const absoluteBeat = clip.startBeat + n.timeBeat;
        if (absoluteBeat < 0 || absoluteBeat >= loopLen) continue;
        events.push({ time: beatsToToneTime(absoluteBeat), midi: n });
      }

      const part = new Tone.Part<ScheduledMidiEvent>((time, value) => {
        const durSec = Math.max(
          0.04,
          beatsToSeconds(value.midi.durationBeats, this.bpm)
        );
        synth.triggerAttackRelease(
          value.midi.note,
          durSec,
          time,
          Math.min(1, Math.max(0.05, value.midi.velocity))
        );
      }, events);

      part.loop = false;
      part.start(0);

      this.scheduledClips.set(clip.id, {
        clipId: clip.id,
        signature: sig,
        ownerId: clip.ownerId,
        startBeat: clip.startBeat,
        type: "midi",
        part,
        synth,
        muteGain,
      });
      return;
    }

    // Audio clip scheduling
    if (clip.type === "audio" && clip.audioUrl) {
      const muteGain = new Tone.Gain(this.isClipMuted(clip.id) ? 0 : 1).connect(channel);
      const player = new Tone.Player({
        autostart: false,
        fadeIn: 0.008,
        fadeOut: 0.01,
      }).connect(muteGain);
      const loadPromise: Promise<void> = player
        .load(resolveAudioUrl(clip.audioUrl))
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          const current = this.scheduledClips.get(clip.id);
          if (current?.loadPromise === loadPromise) {
            current.loadPromise = undefined;
          }
        });

      const startPos = beatsToToneTime(clip.startBeat);
      const maxDurationSec = beatsToSeconds(
        Math.max(
          0.25,
          Math.min(
            clip.durationBeats,
            totalLoopBeats(this.loopBars) - clip.startBeat
          )
        ),
        this.bpm
      );

      const transportEventId = Tone.getTransport().schedule((time) => {
        if (player.loaded && Tone.getTransport().state === "started") {
          try {
            player.start(time, 0, maxDurationSec);
          } catch {
            // Guard against rapid transport boundary edge cases
          }
        }
      }, startPos);

      this.scheduledClips.set(clip.id, {
        clipId: clip.id,
        signature: sig,
        ownerId: clip.ownerId,
        startBeat: clip.startBeat,
        type: "audio",
        player,
        loadPromise,
        muteGain,
        transportEventId,
      });
    }
  }

  private disposeScheduledClip(clipId: string): void {
    const entry = this.scheduledClips.get(clipId);
    if (!entry) return;
    this.scheduledClips.delete(clipId);

    if (entry.transportEventId !== undefined) {
      Tone.getTransport().clear(entry.transportEventId);
    }
    if (entry.player) {
      try {
        entry.player.stop();
        entry.player.dispose();
      } catch {
        // Ignore already-disposed player
      }
    }
    if (entry.part) {
      try {
        entry.part.stop();
        entry.part.dispose();
      } catch {
        // Ignore already-disposed part
      }
    }
    if (entry.synth) {
      try {
        entry.synth.releaseAll();
        entry.synth.dispose();
      } catch {
        // Ignore already-disposed synth
      }
    }
    entry.muteGain?.dispose();
  }

  disposeAll(): void {
    this.stop();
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
    this.metronomeSynth?.dispose();
    this.metronomeSynth = null;
    this.metronomeGain?.dispose();
    this.metronomeGain = null;
    this.masterLimiter?.dispose();
    this.masterLimiter = null;
    this.started = false;
  }
}

export const audioEngine = new AudioEngine();
