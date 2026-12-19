import * as Tone from "tone";
import {
  beatsToSeconds,
  secondsToBeats,
  totalLoopBeats,
  type MidiNote,
} from "@jamsync/shared";
import { audioEngine } from "./engine";
import { getCompensationSec } from "./latency";
import { PcmCapture } from "./pcmCapture";
import { audioRecorder } from "./recorder";
import { synthManager } from "./synth";

export type ContinuousTake =
  | {
      kind: "audio";
      startBeat: number;
      durationBeats: number;
      pcm: Float32Array<ArrayBuffer>;
      sampleRate: number;
    }
  | {
      kind: "midi";
      startBeat: number;
      durationBeats: number;
      midiNotes: MidiNote[];
    };

export interface ContinuousHooks {
  /** Armed; recording begins at `startBeat` (a bar line). */
  onArmed(startBeat: number): void;
  /** The scheduled bar line was reached; recording is live. */
  onStarted(): void;
  /** One finished pass. Awaited, so takes arrive in order. */
  onTake(take: ContinuousTake): void | Promise<void>;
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
    const session: Session = {
      kind,
      hooks,
      bpm: audioEngine.getBpm(),
      loopLen: totalLoopBeats(audioEngine.getLoopBars()),
      compSec: kind === "audio" ? getCompensationSec() : 0,
      capture: null,
      startEventId: null,
      offLoopStart: null,
      pass: null,
      chain: Promise.resolve(),
    };
    this.session = session;

    try {
      await audioEngine.ensureStarted();
      if (kind === "audio") {
        const stream = await audioRecorder.acquireStream();
        session.capture = await PcmCapture.create(stream);
      }
      if (this.session !== session) {
        // Cancelled while the mic / worklet was starting.
        this.teardown(session);
        return;
      }

      // Never restart a running transport; only start one that is not playing.
      let startBeat: number;
      if (audioEngine.isPlaying()) {
        startBeat = audioEngine.getNextBarBeat();
      } else {
        startBeat = 0;
      }
      session.startEventId = audioEngine.scheduleOnceAtBeat(startBeat, (time) =>
        this.begin(session, startBeat, time)
      );
      if (!audioEngine.isPlaying()) {
        await audioEngine.startFromBeginning(0.15);
      }
      session.hooks.onArmed(startBeat);
    } catch (err) {
      session.hooks.onError(
        err instanceof Error ? err.message : "Could not start recording"
      );
      this.teardown(session);
    }
  }

  /** Cancel while armed, or finish the partial pass while recording. */
  async stop(): Promise<void> {
    const session = this.session;
    if (!session) return;
    if (!session.pass) {
      this.teardown(session);
      return;
    }

    // Close the partial pass now (before any transport stop), rounded to the beat grid.
    session.offLoopStart?.();
    session.offLoopStart = null;
    const elapsed = Tone.now() - session.pass.time;
    const beats = Math.min(
      session.loopLen - session.pass.beat,
      Math.round(secondsToBeats(elapsed, session.bpm))
    );
    this.endPass(session, session.pass, beats, false);
    session.pass = null;
    await session.chain;
    this.teardown(session);
  }

  private begin(session: Session, startBeat: number, time: number): void {
    if (this.session !== session || session.pass) return;
    session.startEventId = null;
    session.pass = { time, beat: startBeat };
    if (session.kind === "midi") synthManager.startCapture(startBeat);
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
    this.endPass(session, pass, beats, true);
  }

  /** Turn one pass into a take (queued so takes are delivered in order). */
  private endPass(
    session: Session,
    pass: Pass,
    durationBeats: number,
    continuing: boolean
  ): void {
    if (session.kind === "midi") {
      // MIDI notes are only in memory: always roll the capture, then filter.
      const r = synthManager.rollCapture(durationBeats, continuing ? 0 : null);
      if (durationBeats < MIN_TAKE_BEATS || r.midiNotes.length === 0) return;
      const take: ContinuousTake = {
        kind: "midi",
        startBeat: pass.beat,
        durationBeats,
        midiNotes: r.midiNotes,
      };
      session.chain = session.chain.then(() => session.hooks.onTake(take));
      return;
    }

    const capture = session.capture;
    if (!capture || durationBeats < MIN_TAKE_BEATS) return;
    const sr = capture.sampleRate;
    // Mic frames lag the speakers: what belongs to this pass arrives later.
    const startFrame = Math.round((pass.time + session.compSec) * sr);
    const length = Math.round(beatsToSeconds(durationBeats, session.bpm) * sr);
    const take = async () => {
      await capture.waitForFrame(startFrame + length);
      const pcm = capture.slice(startFrame, length);
      capture.release(startFrame + length);
      await session.hooks.onTake({
        kind: "audio",
        startBeat: pass.beat,
        durationBeats,
        pcm,
        sampleRate: sr,
      });
    };
    session.chain = session.chain.then(take);
  }

  /** Drop everything without producing takes (unmount / room change). */
  abort(): void {
    const session = this.session;
    if (!session) return;
    session.chain = Promise.resolve();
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
    audioRecorder.releaseStream();
    if (this.session === session) {
      this.session = null;
      session.hooks.onFinished();
    }
  }
}

export const continuousRecorder = new ContinuousRecorder();
