import * as Tone from "tone";
import { secondsToBeats, totalLoopBeats, type MidiNote } from "@jamsync/shared";
import { audioEngine } from "./engine";
import {
  midiNumberToNoteName,
  resolveQwertyKeyToNote,
} from "./keyboardLayout";
import { externalBridge } from "./midiBridge";
import { useLocalStore } from "../store/useLocalStore";

export {
  DEFAULT_KEYBOARD_VIEW_SIZE,
  KEYBOARD_LAYOUTS,
  KEYBOARD_MAP,
  KEYBOARD_VIEW_SIZES,
  MAX_KEYBOARD_OCTAVE_SHIFT,
  MIN_KEYBOARD_OCTAVE_SHIFT,
  QWERTY_BINDINGS,
  getKeyboardKeys,
  type KeyboardKeySpec,
  type KeyboardViewSize,
} from "./keyboardLayout";

const QUICK_TAP_PLUCK_SEC = 0.18;

interface ActiveCaptureNote {
  note: string;
  startBeat: number;
  velocity: number;
  tiedFromPrev?: boolean;
}

export interface RecordedMidiResult {
  startBeat: number;
  durationBeats: number;
  midiNotes: MidiNote[];
}

class SynthManager {
  private synth: Tone.PolySynth | null = null;
  /** Maps held keyboard identifier (`e.code || key`) -> triggered note name so octave shifts never leave stuck notes. */
  private heldKeys = new Map<string, string>();
  private keyboardAttached = false;
  private midiInitialized = false;

  // MIDI recording state
  private capturing = false;
  private captureStartBeat = 0;
  /** AudioContext time the pass becomes audible (callbacks run slightly early). */
  private captureStartTime = 0;
  /** Every note currently down (note -> velocity), capturing or not. */
  private heldNotes = new Map<string, number>();
  /** Monotonic per-press token used to cancel/resolve async audio-unlock races. */
  private noteSeq = 0;
  private noteTokens = new Map<string, number>();
  private startedTokens = new Set<number>();
  private releasedBeforeStart = new Set<number>();
  private releaseAllEpoch = 0;
  private activeCaptureNotes = new Map<string, ActiveCaptureNote>();
  private capturedNotes: MidiNote[] = [];
  private onLevelChange: ((level: number) => void) | null = null;

  private ensureSynth(): Tone.PolySynth {
    if (!this.synth) {
      this.synth = new Tone.PolySynth(Tone.Synth, {
        oscillator: { type: "triangle" },
        envelope: {
          attack: 0.012,
          decay: 0.16,
          sustain: 0.55,
          release: 0.35,
        },
      }).toDestination();
      this.synth.volume.value = -5;
    }
    return this.synth;
  }

  setInputLevelCallback(cb: ((level: number) => void) | null): void {
    this.onLevelChange = cb;
  }

  async noteOn(note: string, velocity = 0.82): Promise<void> {
    const token = ++this.noteSeq;
    const epoch = this.releaseAllEpoch;
    const prevToken = this.noteTokens.get(note);
    if (prevToken !== undefined) {
      this.startedTokens.delete(prevToken);
    }
    this.heldNotes.set(note, velocity);
    this.noteTokens.set(note, token);
    useLocalStore.getState().addActiveMidiNote(note);

    // Stay synchronous when AudioContext is already unlocked to avoid microtask
    // races with quick taps and minimize touch-to-sound latency.
    if (Tone.getContext().state !== "running") {
      try {
        await audioEngine.ensureStarted();
      } catch {
        this.releasedBeforeStart.delete(token);
        if (this.noteTokens.get(note) === token) {
          this.noteTokens.delete(note);
          this.heldNotes.delete(note);
          useLocalStore.getState().removeActiveMidiNote(note);
        }
        return;
      }
    }
    useLocalStore.getState().setAudioUnlocked(true);

    // Aborted by blur, visibility change, or dispose while unlocking audio.
    if (epoch !== this.releaseAllEpoch) {
      this.releasedBeforeStart.delete(token);
      return;
    }

    // Released while awaiting initial AudioContext unlock (common on first quick
    // mobile tap): play a short finite note instead of leaving a stuck sustain.
    if (this.releasedBeforeStart.delete(token)) {
      if (!this.noteTokens.has(note)) {
        if (externalBridge.hasActiveMidiOutput()) {
          externalBridge.sendTestNote(
            note,
            Math.round(QUICK_TAP_PLUCK_SEC * 1000),
            velocity
          );
        }
        if (!externalBridge.shouldMuteLiveLocalSynth()) {
          const synth = this.ensureSynth();
          synth.triggerAttackRelease(note, QUICK_TAP_PLUCK_SEC, Tone.now(), velocity);
        }
        if (this.capturing && Tone.immediate() >= this.captureStartTime) {
          const startBeat = Math.max(
            0,
            audioEngine.getCurrentBeat() - this.captureStartBeat
          );
          const durationBeats = Number(
            Math.max(
              0.125,
              secondsToBeats(QUICK_TAP_PLUCK_SEC, audioEngine.getBpm())
            ).toFixed(4)
          );
          this.capturedNotes.push({
            note,
            timeBeat: Number(startBeat.toFixed(4)),
            durationBeats,
            velocity: Number(velocity.toFixed(2)),
          });
        }
      }
      return;
    }

    // Superseded by a newer press or already released.
    if (this.noteTokens.get(note) !== token) {
      return;
    }

    this.startedTokens.add(token);
    if (externalBridge.hasActiveMidiOutput()) {
      externalBridge.sendLiveNoteOn(note, velocity);
    }
    if (!externalBridge.shouldMuteLiveLocalSynth()) {
      const synth = this.ensureSynth();
      synth.triggerAttack(note, Tone.now(), velocity);
    }

    if (this.capturing) {
      const currentBeat = audioEngine.getCurrentBeat();
      const relativeBeat =
        Tone.immediate() < this.captureStartTime
          ? 0
          : Math.max(0, currentBeat - this.captureStartBeat);
      this.activeCaptureNotes.set(note, {
        note,
        startBeat: relativeBeat,
        velocity,
      });
      this.onLevelChange?.(Math.min(1, velocity));
    }
  }

  noteOff(note: string): void {
    const pendingToken = this.noteTokens.get(note);
    if (pendingToken !== undefined) {
      if (!this.startedTokens.has(pendingToken)) {
        // Released before async AudioContext unlock finished.
        this.releasedBeforeStart.add(pendingToken);
      } else {
        this.startedTokens.delete(pendingToken);
      }
      this.noteTokens.delete(note);
    }
    this.heldNotes.delete(note);
    externalBridge.sendLiveNoteOff(note);
    if (this.synth) {
      this.synth.triggerRelease(note, Tone.now());
    }
    useLocalStore.getState().removeActiveMidiNote(note);

    if (this.capturing) {
      const active = this.activeCaptureNotes.get(note);
      if (active && Tone.immediate() < this.captureStartTime) {
        // Released before the pass began: it is not part of it.
        this.activeCaptureNotes.delete(note);
      } else if (active) {
        this.activeCaptureNotes.delete(note);
        const currentBeat = audioEngine.getCurrentBeat();
        const relativeEnd = Math.max(
          active.startBeat + 0.125,
          currentBeat - this.captureStartBeat
        );
        this.capturedNotes.push({
          note: active.note,
          timeBeat: Number(active.startBeat.toFixed(4)),
          durationBeats: Number(
            Math.max(0.125, relativeEnd - active.startBeat).toFixed(4)
          ),
          velocity: Number(active.velocity.toFixed(2)),
          ...(active.tiedFromPrev ? { tiedFromPrev: true } : {}),
        });
      }
      if (this.activeCaptureNotes.size === 0) {
        this.onLevelChange?.(0.08);
      }
    }
  }

  /** Release every active note across QWERTY, touch/pointer, and Web MIDI. */
  releaseAllNotes(): void {
    const notesToRelease = new Set<string>([
      ...this.heldNotes.keys(),
      ...this.noteTokens.keys(),
      ...this.activeCaptureNotes.keys(),
    ]);
    for (const note of notesToRelease) {
      this.noteOff(note);
    }
    this.releaseAllEpoch += 1;
    this.heldKeys.clear();
    this.heldNotes.clear();
    this.noteTokens.clear();
    this.startedTokens.clear();
    this.releasedBeforeStart.clear();
    externalBridge.releaseAllLiveNotes();
    this.synth?.releaseAll(Tone.now());
    useLocalStore.getState().clearActiveMidiNotes();
  }

  /** Notes already held are included from the start of the capture. */
  startCapture(startBeat = 0, startTime = Tone.immediate()): void {
    this.capturing = true;
    this.captureStartBeat = startBeat;
    this.captureStartTime = startTime;
    this.activeCaptureNotes.clear();
    for (const [note, velocity] of this.heldNotes) {
      this.activeCaptureNotes.set(note, { note, startBeat: 0, velocity });
    }
    this.capturedNotes = [];
  }

  stopCapture(loopBars: number, endBeat?: number): RecordedMidiResult {
    const loopLen = totalLoopBeats(loopBars);
    const effectiveEnd =
      endBeat !== undefined ? endBeat : Math.max(0.5, loopLen);

    // Flush any notes still held at stop time
    for (const active of this.activeCaptureNotes.values()) {
      const relEnd = Math.max(
        active.startBeat + 0.25,
        Math.min(loopLen, effectiveEnd) - this.captureStartBeat
      );
      this.capturedNotes.push({
        note: active.note,
        timeBeat: Number(active.startBeat.toFixed(4)),
        durationBeats: Number(
          Math.max(0.125, relEnd - active.startBeat).toFixed(4)
        ),
        velocity: Number(active.velocity.toFixed(2)),
      });
    }

    this.activeCaptureNotes.clear();
    this.capturing = false;
    this.onLevelChange?.(0);

    const sortedNotes = [...this.capturedNotes].sort(
      (a, b) => a.timeBeat - b.timeBeat
    );

    const maxSpan = Math.max(1, loopLen - this.captureStartBeat);
    let durationBeats = maxSpan;

    if (endBeat !== undefined) {
      const lastNoteEnd = sortedNotes.reduce(
        (max, n) => Math.max(max, n.timeBeat + n.durationBeats),
        0
      );
      const rawSpan = Math.max(lastNoteEnd, effectiveEnd - this.captureStartBeat);
      const snappedSpan = Math.ceil(rawSpan * 2) / 2;
      durationBeats = Math.min(maxSpan, Math.max(1, snappedSpan));
    }

    return {
      startBeat: this.captureStartBeat,
      durationBeats,
      midiNotes: sortedNotes,
    };
  }

  /**
   * Close the current capture pass after `durationBeats`. Notes still held are
   * cut cleanly at the boundary and, if `nextStartBeat` is given, re-opened at
   * the start of the next pass (capture keeps running); when `tieHeldNotes` is
   * true (FreeJam sequential segments), the re-opened continuation is marked
   * `tiedFromPrev` so playback sustains smoothly across the bar line without
   * an audible gap or re-attack.
   */
  rollCapture(
    durationBeats: number,
    nextStartBeat: number | null,
    nextStartTime = 0,
    options?: { tieHeldNotes?: boolean }
  ): RecordedMidiResult {
    const startBeat = this.captureStartBeat;
    const tieNext = Boolean(options?.tieHeldNotes);
    for (const active of this.activeCaptureNotes.values()) {
      const remainingToEdge = Math.max(0.01, durationBeats - active.startBeat);
      this.capturedNotes.push({
        note: active.note,
        timeBeat: Number(active.startBeat.toFixed(4)),
        durationBeats: Number(remainingToEdge.toFixed(4)),
        velocity: Number(active.velocity.toFixed(2)),
        ...(active.tiedFromPrev ? { tiedFromPrev: true } : {}),
      });
      if (nextStartBeat !== null) {
        active.startBeat = 0;
        active.tiedFromPrev = tieNext;
      }
    }
    if (nextStartBeat === null) {
      this.activeCaptureNotes.clear();
      this.capturing = false;
      this.onLevelChange?.(0);
    } else {
      this.captureStartBeat = nextStartBeat;
      this.captureStartTime = nextStartTime;
    }
    // Clamp every emitted duration to what is left of this pass.
    const midiNotes = this.capturedNotes
      .filter((n) => n.timeBeat < durationBeats)
      .map((n) => ({
        ...n,
        durationBeats: Number(
          Math.max(0.01, Math.min(n.durationBeats, durationBeats - n.timeBeat)).toFixed(4)
        ),
      }))
      .sort((a, b) => a.timeBeat - b.timeBeat);
    this.capturedNotes = [];
    return { startBeat, durationBeats, midiNotes };
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }

    const key = e.key.toLowerCase();

    // Octave shift hotkeys (- / =, or _ / +) slide the 34-key QWERTY zone across all 65 keys.
    if (key === "-" || key === "_" || key === "=" || key === "+") {
      const store = useLocalStore.getState();
      const delta = key === "=" || key === "+" ? 1 : -1;
      store.setKeyboardOctaveShift(store.keyboardOctaveShift + delta);
      return;
    }

    const octaveShift = useLocalStore.getState().keyboardOctaveShift;
    const note = resolveQwertyKeyToNote(key, octaveShift);
    if (!note) return;

    const holdId = e.code || key;
    if (this.heldKeys.has(holdId)) return;
    let alreadyHeld = false;
    for (const activeNote of this.heldKeys.values()) {
      if (activeNote === note) {
        alreadyHeld = true;
        break;
      }
    }
    this.heldKeys.set(holdId, note);
    if (!alreadyHeld) {
      void this.noteOn(note, 0.85);
    }
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    const key = e.key.toLowerCase();
    const holdId = e.code || key;
    const heldNote = this.heldKeys.get(holdId) ?? this.heldKeys.get(key);
    if (!heldNote) return;
    this.heldKeys.delete(holdId);
    this.heldKeys.delete(key);
    // Keep note sounding if another held key currently maps to the same pitch.
    for (const remainingNote of this.heldKeys.values()) {
      if (remainingNote === heldNote) return;
    }
    this.noteOff(heldNote);
  };

  private handleWindowBlur = (): void => {
    this.releaseAllNotes();
  };

  private handleVisibilityChange = (): void => {
    if (document.hidden) {
      this.releaseAllNotes();
    }
  };

  attachKeyboardListeners(): () => void {
    if (this.keyboardAttached) {
      return () => undefined;
    }
    this.keyboardAttached = true;
    window.addEventListener("keydown", this.handleKeyDown);
    window.addEventListener("keyup", this.handleKeyUp);
    window.addEventListener("blur", this.handleWindowBlur);
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    // Immediately silence any sustaining local PolySynth voices if the user
    // enables the VST Bridge or turns on PolySynth muting mid-chord.
    const unsubscribeBridge = externalBridge.subscribe(() => {
      if (externalBridge.shouldMuteLiveLocalSynth() && this.synth) {
        this.synth.releaseAll(Tone.immediate());
      }
    });

    return () => {
      this.keyboardAttached = false;
      unsubscribeBridge();
      window.removeEventListener("keydown", this.handleKeyDown);
      window.removeEventListener("keyup", this.handleKeyUp);
      window.removeEventListener("blur", this.handleWindowBlur);
      document.removeEventListener(
        "visibilitychange",
        this.handleVisibilityChange
      );
      this.releaseAllNotes();
    };
  }

  async initWebMidi(): Promise<void> {
    if (this.midiInitialized) return;
    if (typeof navigator === "undefined" || !("requestMIDIAccess" in navigator)) {
      return;
    }
    this.midiInitialized = true;

    try {
      const midiAccess = await externalBridge.ensureMidiAccess();
      if (!midiAccess) return;
      const bindInputs = () => {
        let firstDeviceName: string | null = null;
        midiAccess.inputs.forEach((input) => {
          // Skip virtual loopback input matching the active MIDI Output port
          // (e.g. loopMIDI / IAC Driver) to prevent infinite MIDI echo loops.
          if (externalBridge.isLoopbackInput(input)) {
            input.onmidimessage = null;
            return;
          }
          if (!firstDeviceName && input.name) {
            firstDeviceName = input.name;
          }
          input.onmidimessage = (event: MIDIMessageEvent) => {
            const data = event.data;
            if (!data || data.length < 3) return;
            const status = data[0] ?? 0;
            const noteNumber = data[1] ?? 60;
            const velocityByte = data[2] ?? 0;
            const command = status & 0xf0;
            const noteName = midiNumberToNoteName(noteNumber);

            if (command === 0x90 && velocityByte > 0) {
              void this.noteOn(noteName, velocityByte / 127);
            } else if (
              command === 0x80 ||
              (command === 0x90 && velocityByte === 0)
            ) {
              this.noteOff(noteName);
            }
          };
        });
        useLocalStore.getState().setMidiDeviceName(firstDeviceName);
      };

      bindInputs();
      externalBridge.onMidiPortsChanged(bindInputs);
    } catch {
      // Web MIDI permission denied or unavailable; computer keyboard remains active
    }
  }

  dispose(): void {
    this.releaseAllNotes();
    this.synth?.dispose();
    this.synth = null;
  }
}

export const synthManager = new SynthManager();
