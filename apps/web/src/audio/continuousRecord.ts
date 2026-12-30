import * as Tone from "tone";
import {
  BEATS_PER_BAR,
  DEFAULT_FREEJAM_SEGMENT_BARS,
  beatsToSeconds,
  maxFreeJamBars,
  secondsToBeats,
  totalLoopBeats,
  type FreeJamSegmentBars,
  type MidiNote,
  type SessionMode,
} from "@jamsync/shared";
import { useLocalStore } from "../store/useLocalStore";
import { P2P_LIMITS } from "../sync/p2pConfig";
import { audioEngine } from "./engine";
import { getCompensationSec } from "./latency";
import { externalBridge } from "./midiBridge";
import { PcmCapture } from "./pcmCapture";
import { audioRecorder } from "./recorder";
import { synthManager } from "./synth";

export type ContinuousTake =
  | {
      kind: "audio";
      startBeat: number;
      durationBeats: number;
      pcm: Float32Array<ArrayBuffer>;
      /** 1 (mono) or 2 (stereo) captured PCM channels. */
      channels: Float32Array<ArrayBuffer>[];
      sampleRate: number;
      /** True when emitted as a sequential non-muting chunk in FreeJam mode. */
      isFreeJamChunk?: boolean;
      /** Unique ID of the FreeJam recording stream that produced this chunk. */
      freeJamStreamId?: string;
      /** Strictly increasing 0-based chunk index within `freeJamStreamId`. */
      freeJamStreamSeq?: number;
    }
  | {
      kind: "midi";
      startBeat: number;
      durationBeats: number;
      midiNotes: MidiNote[];
      /** True when emitted as a sequential non-muting chunk in FreeJam mode. */
      isFreeJamChunk?: boolean;
      /** Unique ID of the FreeJam recording stream that produced this chunk. */
      freeJamStreamId?: string;
      /** Strictly increasing 0-based chunk index within `freeJamStreamId`. */
      freeJamStreamSeq?: number;
    };

export interface LiveSegmentInfo {
  startBeat: number;
  sessionStartBeat: number;
  segmentBars: FreeJamSegmentBars;
  mode: SessionMode;
  streamId?: string;
}

export interface ContinuousHooks {
  /** Accepted; waiting for audio / mic permission. `stop()` cancels. */
  onStarting(): void;
  /** Armed; recording begins at `startBeat` (a bar line). */
  onArmed(startBeat: number): void;
  /** The scheduled bar line was reached; recording is live. */
  onStarted(): void;
  /** Emitted when a recording segment starts, rolls onto a new bar boundary, or ends (`null`). */
  onSegmentChange?: (segment: LiveSegmentInfo | null) => void;
  /** One finished pass (or FreeJam segment). Awaited, so takes arrive in order. */
  onTake(take: ContinuousTake, signal: AbortSignal): void | Promise<void>;
  /** Session over (stopped, cancelled, or failed to start). */
  onFinished(): void;
  /** Optional callback when a FreeJam recording hits the 5-minute timeline cap. */
  onMaxDurationReached?: () => void;
  onError(message: string): void;
}

interface Pass {
  time: number; // AudioContext time the pass began
  beat: number; // timeline beat the pass began at
}

interface Session {
  kind: "audio" | "midi";
  mode: SessionMode;
  segmentBars: FreeJamSegmentBars;
  hooks: ContinuousHooks;
  bpm: number;
  loopLen: number;
  maxBeats: number;
  chunkBeats: number;
  compSec: number;
  sessionStartBeat: number;
  freeJamStreamId: string | null;
  freeJamStreamSeq: number;
  capture: PcmCapture | null;
  /** Releases this session's own mic lease (never anyone else's). */
  releaseMic: (() => void) | null;
  abortCtl: AbortController;
  /** Shared by repeated stop() calls while finalizing. */
  stopping: Promise<void> | null;
  startEventId: number | null;
  chunkEventId: number | null;
  offLoopStart: (() => void) | null;
  pass: Pass | null;
  chain: Promise<void>;
}

const MIN_TAKE_BEATS = 1;

/**
 * Continuous loop recording: the transport never stops. Recording starts on a
 * bar line (Tone.Transport.scheduleOnce) and every loop wrap closes one take.
 *
 * Audio: mic PCM is tapped continuously (PcmCapture) and each pass is sliced
 * out of that single stream by AudioContext frame, so takes are gap-free and
 * sample-aligned to the grid, shifted by the latency compensation.
 */
class ContinuousRecorder {
  private session: Session | null = null;

  get phase(): "idle" | "armed" | "recording" {
    if (!this.session) return "idle";
    return this.session.pass ? "recording" : "armed";
  }

  async start(kind: "audio" | "midi", hooks: ContinuousHooks): Promise<void> {
    if (this.session) return;
    if (!audioRecorder.beginContinuous()) {
      hooks.onError("Latency calibration is running. Try again when it finishes.");
      return;
    }
    const session: Session = {
      kind,
      mode: "syncloop",
      segmentBars: DEFAULT_FREEJAM_SEGMENT_BARS,
      hooks,
      // Set just before the start beat is scheduled.
      bpm: 0,
      loopLen: 0,
      maxBeats: 0,
      chunkBeats: BEATS_PER_BAR,
      compSec: 0,
      sessionStartBeat: 0,
      freeJamStreamId: null,
      freeJamStreamSeq: 0,
      capture: null,
      releaseMic: null,
      abortCtl: new AbortController(),
      stopping: null,
      startEventId: null,
      chunkEventId: null,
      offLoopStart: null,
      pass: null,
      chain: Promise.resolve(),
    };
    this.session = session;
    hooks.onStarting();

    try {
      await audioEngine.preparePlayback();
      // Cancelled while audio was starting: don't go on to prompt for the mic.
      if (this.session !== session) return;
      if (kind === "audio") {
        const lease = await audioRecorder.leaseStream();
        session.releaseMic = lease.release;
        if (this.session !== session) {
          // Cancelled while the mic was starting: drop only our own lease.
          this.teardown(session);
          return;
        }
        session.capture = await PcmCapture.create(lease.stream, {
          stereo: externalBridge.shouldCaptureStereo(),
        });
      }
      if (this.session !== session) {
        // Cancelled while the worklet was starting.
        this.teardown(session);
        return;
      }

      // Read these only now: the permission prompt can outlast a peer's tempo or
      // loop change, and a suspended context reports no output latency.
      session.mode = audioEngine.getSessionMode();
      session.segmentBars = useLocalStore.getState().freeJamSegmentBars;
      session.freeJamStreamId =
        session.mode === "freejam"
          ? `fj-${crypto.randomUUID().slice(0, 8)}`
          : null;
      session.freeJamStreamSeq = 0;
      session.bpm = audioEngine.getBpm();
      session.loopLen = totalLoopBeats(audioEngine.getLoopBars());
      session.maxBeats =
        session.mode === "freejam"
          ? totalLoopBeats(maxFreeJamBars(session.bpm))
          : session.loopLen;
      if (session.segmentBars === "unbounded") {
        if (kind === "audio" && session.capture) {
          // Keep unbounded audio captures under the 25 MiB P2P blob cap (~22 MiB target)
          // by automatically rolling cleanly onto a new bar-aligned clip only if needed.
          const channelCount = externalBridge.shouldCaptureStereo() ? 2 : 1;
          const bytesPerSec = session.capture.sampleRate * channelCount * 2;
          const safeBytes = Math.floor(P2P_LIMITS.MAX_AUDIO_BLOB_BYTES * 0.88);
          const safeSec = safeBytes / Math.max(1, bytesPerSec);
          const safeBars = Math.max(
            4,
            Math.floor(secondsToBeats(safeSec, session.bpm) / BEATS_PER_BAR)
          );
          session.chunkBeats = Math.min(
            session.maxBeats,
            safeBars * BEATS_PER_BAR
          );
        } else {
          session.chunkBeats = session.maxBeats;
        }
      } else {
        session.chunkBeats = session.segmentBars * BEATS_PER_BAR;
      }
      session.compSec =
        kind === "audio"
          ? getCompensationSec() + externalBridge.getExtraLatencySec()
          : 0;

      // Never restart a running transport; only start one that is not playing.
      const playing = audioEngine.isPlaying();
      const stoppedStartBeat =
        session.mode === "freejam"
          ? Math.floor(Math.max(0, audioEngine.getCurrentBeat()) / BEATS_PER_BAR) *
            BEATS_PER_BAR
          : 0;
      const checkBeat = playing ? audioEngine.getCurrentBeat() : stoppedStartBeat;
      if (
        session.mode === "freejam" &&
        checkBeat >= session.maxBeats - BEATS_PER_BAR
      ) {
        session.hooks.onError(
          "Near the 5:00 FreeJam ceiling — press Stop to rewind before starting a new take."
        );
        this.teardown(session);
        return;
      }

      const startBeat = playing ? audioEngine.getNextBarBeat() : stoppedStartBeat;
      session.sessionStartBeat = startBeat;
      session.startEventId = audioEngine.scheduleOnceAtBeat(startBeat, (time) =>
        this.begin(session, startBeat, time)
      );
      // Armed before the transport starts, so onArmed can never follow a
      // cancel or onStarted.
      session.hooks.onArmed(startBeat);
      // Synchronous here: ensureStarted() was already awaited above.
      if (!playing) void audioEngine.startFromBeat(startBeat, 0.15);
    } catch (err) {
      // A cancelled session (e.g. permission denied afterwards) stays quiet.
      if (this.session === session) {
        session.hooks.onError(
          err instanceof Error ? err.message : "Could not start recording"
        );
      }
      this.teardown(session);
    }
  }

  /** Cancel while armed, or finish the partial pass while recording. */
  stop(): Promise<void> {
    const session = this.session;
    if (!session) return Promise.resolve();
    if (session.stopping) return session.stopping; // repeated stop: same finalization
    if (!session.pass) {
      this.teardown(session);
      return Promise.resolve();
    }
    session.stopping = this.finalize(session, session.pass);
    return session.stopping;
  }

  private async finalize(session: Session, pass: Pass): Promise<void> {
    // Close the partial pass now (before any transport stop), rounded to the beat grid.
    if (session.chunkEventId !== null) {
      audioEngine.clearEvent(session.chunkEventId);
      session.chunkEventId = null;
    }
    session.offLoopStart?.();
    session.offLoopStart = null;
    // immediate(), not now(): now() is ahead by the scheduling look-ahead.
    const elapsed = secondsToBeats(Tone.immediate() - pass.time, session.bpm);
    const maxRemaining =
      session.mode === "freejam"
        ? session.maxBeats - pass.beat
        : session.loopLen - pass.beat;
    // Minimum length is judged before rounding: 0.6 beat is not a take.
    const beats =
      elapsed < MIN_TAKE_BEATS
        ? 0
        : Math.min(maxRemaining, Math.round(elapsed));
    this.endPass(session, pass, beats, false);
    session.pass = null;
    session.hooks.onSegmentChange?.(null);
    try {
      await session.chain;
    } finally {
      this.teardown(session);
    }
  }

  private begin(session: Session, startBeat: number, time: number): void {
    if (this.session !== session || session.pass) return;
    session.startEventId = null;
    session.pass = { time, beat: startBeat };
    if (session.kind === "midi") synthManager.startCapture(startBeat, time);
    if (session.mode === "freejam") {
      this.scheduleNextFreeJamChunk(session);
    } else {
      session.offLoopStart = audioEngine.onLoopStart((t) => this.wrap(session, t));
    }
    session.hooks.onStarted();
    session.hooks.onSegmentChange?.({
      startBeat,
      sessionStartBeat: session.sessionStartBeat,
      segmentBars: session.segmentBars,
      mode: session.mode,
      ...(session.freeJamStreamId ? { streamId: session.freeJamStreamId } : {}),
    });
  }

  private scheduleNextFreeJamChunk(session: Session): void {
    const pass = session.pass;
    if (this.session !== session || !pass) return;
    // In Unbounded mode, record one continuous clip until Stop (rolling only at
    // the 5-minute ceiling or before exceeding the 25 MiB P2P audio blob limit).
    // For fixed bar segments (1b/2b/4b/6b/8b), align boundaries to the global bar
    // grid so collaborators who jump in mid-jam stream cleanly aligned segments.
    const nextTarget =
      session.segmentBars === "unbounded"
        ? pass.beat + session.chunkBeats
        : (Math.floor(pass.beat / session.chunkBeats) + 1) * session.chunkBeats;
    const boundaryBeat = Math.min(session.maxBeats, nextTarget);
    if (boundaryBeat <= pass.beat) {
      void this.stop();
      return;
    }
    session.chunkEventId = audioEngine.scheduleOnceAtBeat(boundaryBeat, (time) =>
      this.handleFreeJamBoundary(session, boundaryBeat, time)
    );
  }

  private handleFreeJamBoundary(
    session: Session,
    boundaryBeat: number,
    time: number
  ): void {
    session.chunkEventId = null;
    const pass = session.pass;
    if (this.session !== session || !pass) return;
    const beats = boundaryBeat - pass.beat;
    const reachedCap = boundaryBeat >= session.maxBeats;

    if (reachedCap) {
      session.pass = null;
      session.hooks.onSegmentChange?.(null);
      this.endPass(session, pass, beats, false, time, boundaryBeat);
      session.stopping = (async () => {
        try {
          await session.chain;
        } finally {
          audioEngine.pause();
          session.hooks.onMaxDurationReached?.();
          this.teardown(session);
        }
      })();
      return;
    }

    session.pass = { time, beat: boundaryBeat };
    session.hooks.onSegmentChange?.({
      startBeat: boundaryBeat,
      sessionStartBeat: session.sessionStartBeat,
      segmentBars: session.segmentBars,
      mode: session.mode,
      ...(session.freeJamStreamId ? { streamId: session.freeJamStreamId } : {}),
    });
    this.endPass(session, pass, beats, true, time, boundaryBeat);
    this.scheduleNextFreeJamChunk(session);
  }

  private wrap(session: Session, time: number): void {
    const pass = session.pass;
    if (this.session !== session || !pass) return;
    // Recording began exactly on this wrap (bar 1): nothing to close yet.
    if (Math.abs(time - pass.time) < 0.01) return;
    const beats = session.loopLen - pass.beat;
    session.pass = { time, beat: 0 };
    this.endPass(session, pass, beats, true, time, 0);
  }

  /** Turn one pass (or FreeJam chunk) into a take (queued so takes arrive in order). */
  private endPass(
    session: Session,
    pass: Pass,
    durationBeats: number,
    continuing: boolean,
    nextPassTime = 0,
    nextStartBeat = 0
  ): void {
    const isFreeJamChunk = session.mode === "freejam";
    const freeJamStreamId = isFreeJamChunk ? session.freeJamStreamId : null;
    if (session.kind === "midi") {
      // MIDI notes are only in memory: always roll the capture, then filter.
      // In FreeJam mode, tag notes still held across sequential segment boundaries
      // so playback sustains seamlessly across bar lines with no gap or re-attack.
      const r = synthManager.rollCapture(
        durationBeats,
        continuing ? nextStartBeat : null,
        nextPassTime,
        { tieHeldNotes: isFreeJamChunk && continuing }
      );
      if (durationBeats < MIN_TAKE_BEATS || r.midiNotes.length === 0) return;
      const streamSeq = freeJamStreamId ? session.freeJamStreamSeq++ : undefined;
      const take: ContinuousTake = {
        kind: "midi",
        startBeat: pass.beat,
        durationBeats,
        midiNotes: r.midiNotes,
        ...(isFreeJamChunk ? { isFreeJamChunk: true } : {}),
        ...(freeJamStreamId
          ? { freeJamStreamId, freeJamStreamSeq: streamSeq }
          : {}),
      };
      session.chain = session.chain.then(() => {
        if (session.abortCtl.signal.aborted) return;
        return session.hooks.onTake(take, session.abortCtl.signal);
      });
      return;
    }

    const capture = session.capture;
    if (!capture || durationBeats < MIN_TAKE_BEATS) return;
    const streamSeq = freeJamStreamId ? session.freeJamStreamSeq++ : undefined;
    const sr = capture.sampleRate;
    // Mic frames lag the speakers: what belongs to this pass arrives later.
    const startFrame = Math.round((pass.time + session.compSec) * sr);
    const length = Math.round(beatsToSeconds(durationBeats, session.bpm) * sr);
    const signal = session.abortCtl.signal;
    const take = async () => {
      if (signal.aborted) return;
      await capture.waitForFrame(startFrame + length);
      if (signal.aborted) return;
      const channels = capture.sliceChannels(startFrame, length);
      const pcm = channels[0] ?? new Float32Array(length);
      capture.release(startFrame + length);
      await session.hooks.onTake(
        {
          kind: "audio",
          startBeat: pass.beat,
          durationBeats,
          pcm,
          channels,
          sampleRate: sr,
          ...(isFreeJamChunk ? { isFreeJamChunk: true } : {}),
          ...(freeJamStreamId
            ? { freeJamStreamId, freeJamStreamSeq: streamSeq }
            : {}),
        },
        signal
      );
    };
    session.chain = session.chain.then(take).catch((err) => {
      if (!signal.aborted) {
        session.hooks.onError(
          err instanceof Error ? err.message : "Failed to capture take"
        );
      }
    });
  }

  /** Drop everything without producing takes (unmount / room change). */
  abort(): void {
    const session = this.session;
    if (!session) return;
    session.abortCtl.abort();
    session.pass = null;
    if (session.kind === "midi") synthManager.rollCapture(0, null);
    this.teardown(session);
  }

  private teardown(session: Session): void {
    if (session.startEventId !== null) {
      audioEngine.clearEvent(session.startEventId);
      session.startEventId = null;
    }
    if (session.chunkEventId !== null) {
      audioEngine.clearEvent(session.chunkEventId);
      session.chunkEventId = null;
    }
    session.offLoopStart?.();
    session.offLoopStart = null;
    session.capture?.dispose();
    session.capture = null;
    session.releaseMic?.();
    session.releaseMic = null;
    if (this.session === session) {
      this.session = null;
      audioRecorder.endContinuous();
      session.hooks.onSegmentChange?.(null);
      session.hooks.onFinished();
    }
  }
}

export const continuousRecorder = new ContinuousRecorder();
