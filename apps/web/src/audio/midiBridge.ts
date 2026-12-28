import * as Tone from "tone";
import { readPref, writePref } from "../prefs";
import { noteNameToMidiNumber } from "./keyboardLayout";

export type MidiClipRouteScope = "off" | "mine" | "all";

export interface MidiOutputPortInfo {
  id: string;
  name: string;
  manufacturer: string;
  state: string;
}

export interface ExternalBridgeSnapshot {
  midiSupported: boolean;
  midiAccessGranted: boolean;
  midiError: string | null;
  midiOutputs: MidiOutputPortInfo[];
  midiOutputId: string;
  midiOutputName: string | null;
  midiChannel: number; // 1..16
  clipRouteScope: MidiClipRouteScope;
  muteLocalSynth: boolean;
  excludedLoopbackInputNames: string[];
  audioInputDeviceId: string;
  stereoCapture: boolean;
  extraLatencyOffsetMs: number; // 0..200
}

const PREF_MIDI_OUTPUT_ID = "jamsync_bridge_midi_output_id";
const PREF_MIDI_OUTPUT_NAME = "jamsync_bridge_midi_output_name";
const PREF_MIDI_CHANNEL = "jamsync_bridge_midi_channel";
const PREF_CLIP_ROUTE_SCOPE = "jamsync_bridge_clip_route_scope";
const PREF_MUTE_LOCAL_SYNTH = "jamsync_bridge_mute_local_synth";
const PREF_AUDIO_INPUT_ID = "jamsync_bridge_audio_input_id";
const PREF_STEREO_CAPTURE = "jamsync_bridge_stereo_capture";
const PREF_EXTRA_LATENCY_MS = "jamsync_bridge_extra_latency_ms";

export const MIN_MIDI_CHANNEL = 1;
export const MAX_MIDI_CHANNEL = 16;
export const MAX_BRIDGE_EXTRA_LATENCY_MS = 200;

export function clampMidiChannel(ch: number): number {
  if (!Number.isFinite(ch)) return 1;
  return Math.min(MAX_MIDI_CHANNEL, Math.max(MIN_MIDI_CHANNEL, Math.round(ch)));
}

export function clampBridgeExtraLatencyMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.min(MAX_BRIDGE_EXTRA_LATENCY_MS, Math.max(0, Math.round(ms)));
}

export function parseClipRouteScope(raw: string | null | undefined): MidiClipRouteScope {
  if (raw === "off" || raw === "mine" || raw === "all") return raw;
  return "mine";
}

function normalizePortName(name: string | null | undefined): string {
  return (name ?? "").trim().toLowerCase();
}

/**
 * Local-only External VST / MIDI & Audio Loopback Bridge (e.g. REAPER + Keyscape
 * over loopMIDI/IAC + PreSonus 1810c Loopback / VB-Cable / BlackHole).
 *
 * Strictly machine-local (never written to Yjs — preserves Invariant 1).
 */
class ExternalBridgeManager {
  private midiAccess: MIDIAccess | null = null;
  private midiAccessPromise: Promise<MIDIAccess | null> | null = null;
  private midiError: string | null = null;
  private outputs = new Map<string, MIDIOutput>();
  private excludedLoopbackInputNames: string[] = [];

  // Persisted machine-local preferences
  private midiOutputId: string;
  private preferredMidiOutputName: string;
  private midiChannel: number;
  private clipRouteScope: MidiClipRouteScope;
  private muteLocalSynth: boolean;
  private audioInputDeviceId: string;
  private stereoCapture: boolean;
  private extraLatencyOffsetMs: number;

  /** Tracks currently sounding live MIDI notes (`midiNum -> channel 0..15`) for clean note-off. */
  private activeLiveNotes = new Map<number, number>();
  /** Tracks active test-note timeout & pitch so rapid clicks cleanly replace it. */
  private testNoteTimer: ReturnType<typeof setTimeout> | null = null;
  private testNotePitch: string | null = null;

  private listeners = new Set<() => void>();
  private midiStateChangeCallbacks = new Set<() => void>();
  private cachedSnapshot: ExternalBridgeSnapshot | null = null;

  constructor() {
    this.midiOutputId = readPref(PREF_MIDI_OUTPUT_ID) ?? "";
    this.preferredMidiOutputName = readPref(PREF_MIDI_OUTPUT_NAME) ?? "";
    this.midiChannel = clampMidiChannel(Number(readPref(PREF_MIDI_CHANNEL) ?? 1));
    this.clipRouteScope = parseClipRouteScope(readPref(PREF_CLIP_ROUTE_SCOPE));
    this.muteLocalSynth = readPref(PREF_MUTE_LOCAL_SYNTH) !== "false";
    this.audioInputDeviceId = readPref(PREF_AUDIO_INPUT_ID) ?? "";
    this.stereoCapture = readPref(PREF_STEREO_CAPTURE) !== "false";
    this.extraLatencyOffsetMs = clampBridgeExtraLatencyMs(
      Number(readPref(PREF_EXTRA_LATENCY_MS) ?? 0)
    );
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  onMidiPortsChanged(cb: () => void): () => void {
    this.midiStateChangeCallbacks.add(cb);
    return () => {
      this.midiStateChangeCallbacks.delete(cb);
    };
  }

  private emit(): void {
    this.cachedSnapshot = null;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private emitMidiPortsChanged(): void {
    for (const cb of this.midiStateChangeCallbacks) {
      cb();
    }
  }

  isMidiSupported(): boolean {
    return typeof navigator !== "undefined" && "requestMIDIAccess" in navigator;
  }

  /**
   * Request/reuse the single browser `MIDIAccess` object so both `synthManager`
   * (inputs) and `externalBridge` (outputs) share one permission prompt.
   */
  async ensureMidiAccess(): Promise<MIDIAccess | null> {
    if (this.midiAccess) return this.midiAccess;
    if (!this.isMidiSupported()) {
      this.midiError =
        "Web MIDI is unavailable in this browser (use Chrome, Edge, or Brave for MIDI Out).";
      this.emit();
      return null;
    }
    if (!this.midiAccessPromise) {
      this.midiAccessPromise = navigator
        .requestMIDIAccess()
        .then((access) => {
          this.midiAccess = access;
          this.midiError = null;
          this.refreshOutputs();
          access.addEventListener("statechange", () => {
            this.refreshOutputs();
            this.emitMidiPortsChanged();
          });
          return access;
        })
        .catch((err) => {
          this.midiError =
            err instanceof Error
              ? err.message
              : "Web MIDI permission was denied.";
          this.emit();
          return null;
        })
        .finally(() => {
          this.midiAccessPromise = null;
        });
    }
    return this.midiAccessPromise;
  }

  refreshOutputs(): void {
    const access = this.midiAccess;
    this.outputs.clear();
    if (access) {
      access.outputs.forEach((output) => {
        if (output.state === "connected") {
          this.outputs.set(output.id, output);
        }
      });
    }

    // If a saved output ID changed across browser restarts (common on Windows/macOS),
    // automatically re-match by saved port name so loopMIDI / IAC reconnects seamlessly.
    if (
      this.midiOutputId &&
      !this.outputs.has(this.midiOutputId) &&
      this.preferredMidiOutputName
    ) {
      const targetName = normalizePortName(this.preferredMidiOutputName);
      for (const output of this.outputs.values()) {
        if (normalizePortName(output.name) === targetName) {
          this.midiOutputId = output.id;
          writePref(PREF_MIDI_OUTPUT_ID, output.id);
          break;
        }
      }
    }

    this.recomputeExcludedLoopbackInputs();
    this.emit();
  }

  private recomputeExcludedLoopbackInputs(): void {
    const activeOut = this.getActiveMidiOutput();
    const outName = normalizePortName(activeOut?.name);
    if (!activeOut || !outName || !this.midiAccess) {
      this.excludedLoopbackInputNames = [];
      return;
    }
    const excluded: string[] = [];
    this.midiAccess.inputs.forEach((input) => {
      if (normalizePortName(input.name) === outName && input.name) {
        excluded.push(input.name);
      }
    });
    this.excludedLoopbackInputNames = excluded;
  }

  /**
   * Returns true if `input` is the loopback half of the currently selected
   * virtual MIDI Output (e.g. `loopMIDI Port 1` or `IAC Driver Bus 1`), so
   * `synthManager` skips binding it and prevents infinite MIDI feedback storms.
   */
  isLoopbackInput(input: Pick<MIDIInput, "name">): boolean {
    const activeOut = this.getActiveMidiOutput();
    if (!activeOut) return false;
    const outName = normalizePortName(activeOut.name);
    const inName = normalizePortName(input.name);
    return Boolean(outName && inName && outName === inName);
  }

  getActiveMidiOutput(): MIDIOutput | null {
    if (!this.midiOutputId) return null;
    const output = this.outputs.get(this.midiOutputId);
    if (!output || output.state !== "connected") return null;
    return output;
  }

  hasActiveMidiOutput(): boolean {
    return this.getActiveMidiOutput() !== null;
  }

  shouldMuteLocalSynth(): boolean {
    return this.hasActiveMidiOutput() && this.muteLocalSynth;
  }

  shouldRouteClipToMidiOut(
    clipOwnerId: string,
    localUserId: string | null
  ): boolean {
    if (!this.hasActiveMidiOutput()) return false;
    if (this.clipRouteScope === "off") return false;
    if (this.clipRouteScope === "all") return true;
    return Boolean(localUserId && clipOwnerId === localUserId);
  }

  getAudioInputDeviceId(): string {
    return this.audioInputDeviceId;
  }

  shouldCaptureStereo(): boolean {
    return this.stereoCapture;
  }

  /** Extra latency offset (seconds) applied to audio capture when External Bridge is active. */
  getExtraLatencySec(): number {
    if (!this.isBridgeConfigured()) return 0;
    return this.extraLatencyOffsetMs / 1000;
  }

  isBridgeConfigured(): boolean {
    return Boolean(this.midiOutputId || this.audioInputDeviceId);
  }

  setMidiOutputId(id: string): void {
    if (this.midiOutputId === id) return;
    // Silence the outgoing port before switching so no note hangs in REAPER/Keyscape.
    this.allNotesOff();
    this.midiOutputId = id;
    writePref(PREF_MIDI_OUTPUT_ID, id);
    const matched = id ? this.outputs.get(id) : undefined;
    this.preferredMidiOutputName = matched?.name ?? "";
    writePref(PREF_MIDI_OUTPUT_NAME, this.preferredMidiOutputName);
    this.recomputeExcludedLoopbackInputs();
    this.emit();
    this.emitMidiPortsChanged();
  }

  setMidiChannel(channel: number): void {
    const next = clampMidiChannel(channel);
    if (this.midiChannel === next) return;
    this.allNotesOff();
    this.midiChannel = next;
    writePref(PREF_MIDI_CHANNEL, String(next));
    this.emit();
  }

  setClipRouteScope(scope: MidiClipRouteScope): void {
    if (this.clipRouteScope === scope) return;
    if (scope === "off") this.allNotesOff();
    this.clipRouteScope = scope;
    writePref(PREF_CLIP_ROUTE_SCOPE, scope);
    this.emit();
  }

  setMuteLocalSynth(mute: boolean): void {
    if (this.muteLocalSynth === mute) return;
    this.muteLocalSynth = mute;
    writePref(PREF_MUTE_LOCAL_SYNTH, mute ? "true" : "false");
    this.emit();
  }

  setAudioInputDeviceId(deviceId: string): void {
    if (this.audioInputDeviceId === deviceId) return;
    this.audioInputDeviceId = deviceId;
    writePref(PREF_AUDIO_INPUT_ID, deviceId);
    this.emit();
  }

  setStereoCapture(stereo: boolean): void {
    if (this.stereoCapture === stereo) return;
    this.stereoCapture = stereo;
    writePref(PREF_STEREO_CAPTURE, stereo ? "true" : "false");
    this.emit();
  }

  setExtraLatencyOffsetMs(ms: number): number {
    const next = clampBridgeExtraLatencyMs(ms);
    this.extraLatencyOffsetMs = next;
    writePref(PREF_EXTRA_LATENCY_MS, String(next));
    this.emit();
    return next;
  }

  /** Send an immediate live Note On to the active external MIDI output. */
  sendLiveNoteOn(note: string, velocity = 0.85): boolean {
    const output = this.getActiveMidiOutput();
    if (!output) return false;
    const midi = noteNameToMidiNumber(note);
    if (midi === null) return false;
    const ch = this.midiChannel - 1;
    const velByte = Math.min(127, Math.max(1, Math.round(velocity * 127)));
    try {
      output.send([0x90 | ch, midi, velByte]);
      this.activeLiveNotes.set(midi, ch);
      return true;
    } catch {
      return false;
    }
  }

  /** Send an immediate live Note Off for a note previously sent externally. */
  sendLiveNoteOff(note: string): void {
    const midi = noteNameToMidiNumber(note);
    if (midi === null) return;
    const ch = this.activeLiveNotes.get(midi);
    if (ch === undefined) return;
    this.activeLiveNotes.delete(midi);
    const output = this.getActiveMidiOutput();
    if (!output) return;
    try {
      output.send([0x80 | ch, midi, 0]);
    } catch {
      // ignore disconnected port
    }
  }

  /**
   * Schedule a recorded MIDI clip note (with Tone.Transport's exact AudioContext
   * `audioTime` and `durationSec`) onto the Web MIDI output clock.
   */
  scheduleClipNote(
    note: string,
    velocity: number,
    audioTime: number,
    durationSec: number
  ): boolean {
    const output = this.getActiveMidiOutput();
    if (!output) return false;
    const midi = noteNameToMidiNumber(note);
    if (midi === null) return false;
    const ch = this.midiChannel - 1;
    const velByte = Math.min(127, Math.max(1, Math.round(velocity * 127)));
    const delayMs = Math.max(0, (audioTime - Tone.immediate()) * 1000);
    const sendOnAt = performance.now() + delayMs;
    const sendOffAt = sendOnAt + Math.max(20, durationSec * 1000);
    try {
      output.send([0x90 | ch, midi, velByte], sendOnAt);
      output.send([0x80 | ch, midi, 0], sendOffAt);
      return true;
    } catch {
      return false;
    }
  }

  /** Trigger a short test note on the selected MIDI output to verify REAPER/Keyscape routing. */
  sendTestNote(note = "C4", durationMs = 450, velocity = 0.85): boolean {
    if (this.testNoteTimer !== null) {
      clearTimeout(this.testNoteTimer);
      this.testNoteTimer = null;
      if (this.testNotePitch) {
        this.sendLiveNoteOff(this.testNotePitch);
        this.testNotePitch = null;
      }
    }
    const ok = this.sendLiveNoteOn(note, velocity);
    if (!ok) return false;
    this.testNotePitch = note;
    this.testNoteTimer = setTimeout(() => {
      this.testNoteTimer = null;
      const pitch = this.testNotePitch;
      this.testNotePitch = null;
      if (pitch) this.sendLiveNoteOff(pitch);
    }, durationMs);
    return true;
  }

  /**
   * Cancel any queued Web MIDI messages (`output.clear()`) and send explicit
   * Note Off + CC 123 (All Notes Off) so external VSTs never sustain stuck notes.
   */
  allNotesOff(): void {
    if (this.testNoteTimer !== null) {
      clearTimeout(this.testNoteTimer);
      this.testNoteTimer = null;
    }
    this.testNotePitch = null;
    const output = this.getActiveMidiOutput();
    if (output) {
      try {
        // Cancel queued lookahead notes/note-offs before silencing the synth.
        (output as MIDIOutput & { clear?: () => void }).clear?.();
      } catch {
        // ignore unsupported clear()
      }
      for (const [midi, ch] of this.activeLiveNotes) {
        try {
          output.send([0x80 | ch, midi, 0]);
        } catch {
          // ignore
        }
      }
      const ch = this.midiChannel - 1;
      try {
        // CC 64 Sustain Pedal Off + CC 123 All Notes Off
        output.send([0xb0 | ch, 64, 0]);
        output.send([0xb0 | ch, 123, 0]);
      } catch {
        // ignore
      }
    }
    this.activeLiveNotes.clear();
  }

  getSnapshot = (): ExternalBridgeSnapshot => {
    if (this.cachedSnapshot) return this.cachedSnapshot;
    const midiOutputs: MidiOutputPortInfo[] = Array.from(this.outputs.values())
      .map((o) => ({
        id: o.id,
        name: o.name || "Unnamed MIDI Output",
        manufacturer: o.manufacturer || "",
        state: o.state,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const active = this.getActiveMidiOutput();
    this.cachedSnapshot = {
      midiSupported: this.isMidiSupported(),
      midiAccessGranted: this.midiAccess !== null,
      midiError: this.midiError,
      midiOutputs,
      midiOutputId: active ? active.id : "",
      midiOutputName: active?.name ?? null,
      midiChannel: this.midiChannel,
      clipRouteScope: this.clipRouteScope,
      muteLocalSynth: this.muteLocalSynth,
      excludedLoopbackInputNames: [...this.excludedLoopbackInputNames],
      audioInputDeviceId: this.audioInputDeviceId,
      stereoCapture: this.stereoCapture,
      extraLatencyOffsetMs: this.extraLatencyOffsetMs,
    };
    return this.cachedSnapshot;
  };
}

export const externalBridge = new ExternalBridgeManager();
