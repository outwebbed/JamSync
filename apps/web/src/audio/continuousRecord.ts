import * as Tone from "tone";
import {
  beatsToSeconds,
  secondsToBeats,
  totalLoopBeats,
  type MidiNote,
} from "@jamsync/shared";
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
    }
  | {
      kind: "midi";
      startBeat: number;
      durationBeats: number;
      midiNotes: MidiNote[];
    };

export interface ContinuousHooks {
  /** Accepted; waiting for audio / mic permission. `stop()` cancels. */
  onStarting(): void;
  /** Armed; recording begins at `startBeat` (a bar line). */
  onArmed(startBeat: number): void;
  /** The scheduled bar line was reached; recording is live. */
  onStarted(): void;
  /** One finished pass. Awaited, so takes arrive in order. */
  onTake(take: ContinuousTake, signal: AbortSignal): void | Promise<void>;
  /** Session over (stopped, cancelled, or failed to start). */
  onFinished(): void;
  onError(message: string): void;
}

interface Pass {
  time: number; // AudioContext time the pass began
  beat: number; // loop beat the pass began at
}

interface Session {
  kind: "audio" | "midi";
  hooks: ContinuousHooks;
  bpm: number;
  loopLen: number;
  compSec: number;
  capture: PcmCapture | null;
  /** Releases this session's own mic lease (never anyone else's). */
  releaseMic: (() => void) | null;
  abortCtl: AbortController;
  /** Shared by repeated stop() calls while finalizing. */
  stopping: Promise<void> | null;
  startEventId: number | null;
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
      hooks,
      // Set just before the start beat is scheduled.
      bpm: 0,
      loopLen: 0,
      compSec: 0,
      capture: null,
      releaseMic: null,
      abortCtl: new AbortController(),
      stopping: null,
      startEventId: null,
      offLoopStart: null,
      pass: null,
      chain: Promise.resolve(),
    };
    this.session = session;
    hooks.onStarting();

    try {
      await audioEngine.ensureStarted();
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
      session.bpm = audioEngine.getBpm();
      session.loopLen = totalLoopBeats(audioEngine.getLoopBars());
      session.compSec =
        kind === "audio"
          ? getCompensationSec() + externalBridge.getExtraLatencySec()
          : 0;

      // Never restart a running transport; only start one that is not playing.
      const playing = audioEngine.isPlaying();
      const startBeat = playing ? audioEngine.getNextBarBeat() : 0;
      session.startEventId = audioEngine.scheduleOnceAtBeat(startBeat, (time) =>
        this.begin(session, startBeat, time)
      );
      // Armed before the transport starts, so onArmed can never follow a
      // cancel or onStarted.
      session.hooks.onArmed(startBeat);
      // Synchronous here: ensureStarted() was already awaited above.
      if (!playing) void audioEngine.startFromBeginning(0.15);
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
    session.offLoopStart?.();
    session.offLoopStart = null;
    // immediate(), not now(): now() is ahead by the scheduling look-ahead.
    const elapsed = secondsToBeats(Tone.immediate() - pass.time, session.bpm);
    // Minimum length is judged before rounding: 0.6 beat is not a take.
    const beats =
      elapsed < MIN_TAKE_BEATS
        ? 0
        : Math.min(session.loopLen - pass.beat, Math.round(elapsed));
    this.endPass(session, pass, beats, false);
    session.pass = null;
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
    session.offLoopStart = audioEngine.onLoopStart((t) => this.wrap(session, t));
    session.hooks.onStarted();
  }

  private wrap(session: Session, time: number): void {
    const pass = session.pass;
    if (this.session !== session || !pass) return;
    // Recording began exactly on this wrap (bar 1): nothing to close yet.
    if (Math.abs(time - pass.time) < 0.01) return;
    const beats = session.loopLen - pass.beat;
    session.pass = { time, beat: 0 };
    this.endPass(session, pass, beats, true, time);
  }

  /** Turn one pass into a take (queued so takes are delivered in order). */
  private endPass(
    session: Session,
    pass: Pass,
    durationBeats: number,
    continuing: boolean,
    nextPassTime = 0
  ): void {
    if (session.kind === "midi") {
      // MIDI notes are only in memory: always roll the capture, then filter.
      const r = synthManager.rollCapture(
        durationBeats,
        continuing ? 0 : null,
        nextPassTime
      );
      if (durationBeats < MIN_TAKE_BEATS || r.midiNotes.length === 0) return;
      const take: ContinuousTake = {
        kind: "midi",
        startBeat: pass.beat,
        durationBeats,
        midiNotes: r.midiNotes,
      };
      session.chain = session.chain.then(() => {
        if (session.abortCtl.signal.aborted) return;
        return session.hooks.onTake(take, session.abortCtl.signal);
      });
      return;
    }

    const capture = session.capture;
    if (!capture || durationBeats < MIN_TAKE_BEATS) return;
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
    session.offLoopStart?.();
    session.offLoopStart = null;
    session.capture?.dispose();
    session.capture = null;
    session.releaseMic?.();
    session.releaseMic = null;
    if (this.session === session) {
      this.session = null;
      audioRecorder.endContinuous();
      session.hooks.onFinished();
    }
  }
}

export const continuousRecorder = new ContinuousRecorder();
