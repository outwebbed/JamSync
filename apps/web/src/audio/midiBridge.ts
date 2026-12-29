import * as Tone from "tone";
import { readPref, writePref } from "../prefs";
import { noteNameToMidiNumber } from "./keyboardLayout";

export type MidiClipRouteScope = "off" | "mine" | "all";
export type LoopbackGuardMode = "auto" | "always" | "off";

export interface MidiOutputPortInfo {
  id: string;
  name: string;
  manufacturer: string;
  state: string;
}

export interface ExternalBridgeSnapshot {
  bridgeActive: boolean;
  localLiveSynthMuted: boolean;
  midiSupported: boolean;
  midiAccessGranted: boolean;
  midiError: string | null;
  midiOutputs: MidiOutputPortInfo[];
  midiOutputId: string;
  midiOutputName: string | null;
  midiChannel: number; // 1..16
  clipRouteScope: MidiClipRouteScope;
  muteLocalSynth: boolean;
  loopbackGuardMode: LoopbackGuardMode;
  excludedLoopbackInputNames: string[];
  audioInputDeviceId: string;
  stereoCapture: boolean;
  extraLatencyOffsetMs: number; // 0..200
}

const PREF_BRIDGE_ENABLED = "jamsync_bridge_enabled";
const PREF_MIDI_OUTPUT_ID = "jamsync_bridge_midi_output_id";
const PREF_MIDI_OUTPUT_NAME = "jamsync_bridge_midi_output_name";
const PREF_MIDI_CHANNEL = "jamsync_bridge_midi_channel";
const PREF_CLIP_ROUTE_SCOPE = "jamsync_bridge_clip_route_scope";
const PREF_MUTE_LOCAL_SYNTH = "jamsync_bridge_mute_local_synth";
const PREF_LOOPBACK_GUARD = "jamsync_bridge_loopback_guard";
const PREF_AUDIO_INPUT_ID = "jamsync_bridge_audio_input_id";
const PREF_STEREO_CAPTURE = "jamsync_bridge_stereo_capture";
const PREF_EXTRA_LATENCY_MS = "jamsync_bridge_extra_latency_ms";

const VIRTUAL_LOOPBACK_PORT_RE =
  /\b(loopmidi|iac(?:\s+driver|\s+bus)?|loopbe\d*|virtual\s+midi|midi\s+yoke|midi\s+through|virmidi|copperlan|rtp\s*midi|springbeats)\b/i;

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

export function parseLoopbackGuardMode(
  raw: string | null | undefined
): LoopbackGuardMode {
  if (raw === "auto" || raw === "always" || raw === "off") return raw;
  return "auto";
}

export function isVirtualLoopbackPortName(
  name: string | null | undefined,
  manufacturer?: string | null
): boolean {
  const combined = `${name ?? ""} ${manufacturer ?? ""}`.trim();
  return combined.length > 0 && VIRTUAL_LOOPBACK_PORT_RE.test(combined);
}

interface ScheduledClipNoteRecord {
  clipId: string;
  midi: number;
  ch: number;
  output: MIDIOutput;
  started: boolean;
  cancelled: boolean;
  onTimer: ReturnType<typeof setTimeout> | null;
  offTimer: ReturnType<typeof setTimeout> | null;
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
  private bridgeEnabled: boolean;
  private midiOutputId: string;
  private preferredMidiOutputName: string;
  private midiChannel: number;
  private clipRouteScope: MidiClipRouteScope;
  private muteLocalSynth: boolean;
  private loopbackGuardMode: LoopbackGuardMode;
  private audioInputDeviceId: string;
  private stereoCapture: boolean;
  private extraLatencyOffsetMs: number;

  /** Tracks currently sounding live MIDI notes (`midiNum -> channel 0..15`) for clean note-off. */
  private activeLiveNotes = new Map<number, number>();
  /** Tracks pending/sounding external clip notes grouped by `clipId` for per-clip mute/solo cancellation. */
  private clipNotes = new Map<string, Set<ScheduledClipNoteRecord>>();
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
    this.loopbackGuardMode = parseLoopbackGuardMode(readPref(PREF_LOOPBACK_GUARD));
    this.audioInputDeviceId = readPref(PREF_AUDIO_INPUT_ID) ?? "";
    const savedEnabled = readPref(PREF_BRIDGE_ENABLED);
    this.bridgeEnabled =
      savedEnabled === "true"
        ? true
        : savedEnabled === "false"
          ? false
          : Boolean(this.midiOutputId || this.audioInputDeviceId);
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
    if (!activeOut || !this.midiAccess) {
      this.excludedLoopbackInputNames = [];
      return;
    }
    const excluded: string[] = [];
    this.midiAccess.inputs.forEach((input) => {
      if (this.isLoopbackInput(input) && input.name) {
        excluded.push(input.name);
      }
    });
    this.excludedLoopbackInputNames = excluded;
  }

  /**
   * Returns true if `input` should be excluded as a loopback half of the
   * selected MIDI Output so `synthManager` prevents MIDI feedback storms.
   *
   * - `"auto"` (default): only auto-excludes same-named ports recognized as
   *   virtual loopback drivers (`loopMIDI`, `IAC Driver`, `LoopBe`, etc.),
   *   preserving duplex physical MIDI keyboards/interfaces.
   * - `"always"`: excludes any input sharing the selected output's name
   *   (useful for custom-named virtual ports).
   * - `"off"`: never excludes MIDI inputs.
   */
  isLoopbackInput(
    input: Pick<MIDIInput, "name"> & { manufacturer?: string | null }
  ): boolean {
    if (this.loopbackGuardMode === "off") return false;
    const activeOut = this.getActiveMidiOutput();
    if (!activeOut) return false;
    const outName = normalizePortName(activeOut.name);
    const inName = normalizePortName(input.name);
    if (!outName || !inName || outName !== inName) return false;
    if (this.loopbackGuardMode === "always") return true;
    return (
      isVirtualLoopbackPortName(activeOut.name, activeOut.manufacturer) ||
      isVirtualLoopbackPortName(input.name, input.manufacturer)
    );
  }

  getActiveMidiOutput(): MIDIOutput | null {
    if (!this.bridgeEnabled || !this.midiOutputId) return null;
    const output = this.outputs.get(this.midiOutputId);
    if (!output || output.state !== "connected") return null;
    return output;
  }

  hasActiveMidiOutput(): boolean {
    return this.getActiveMidiOutput() !== null;
  }

  /**
   * Whether the local External VST Bridge mode is currently enabled (auto-enabled
   * when selecting any MIDI Output or Audio Loopback device, or toggled on manually
   * for System Default loopback setups such as Windows "Listen to this device").
   */
  isBridgeActive(): boolean {
    return this.bridgeEnabled;
  }

  /** Whether recorded MIDI clips routed to MIDI Out should mute Tone's built-in PolySynth. */
  shouldMuteLocalSynth(): boolean {
    return this.hasActiveMidiOutput() && this.muteLocalSynth;
  }

  /**
   * Whether live keyboard / physical MIDI controller input should mute Tone's
   * built-in PolySynth. Enabled by default whenever the External VST Bridge is
   * active (MIDI Out, selected Audio Loopback device, or System Default loopback
   * with OS "Listen to this device") so Tone's triangle synth never stacks
   * underneath the live VST instrument.
   */
  shouldMuteLiveLocalSynth(): boolean {
    return this.bridgeEnabled && this.muteLocalSynth;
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
    return this.bridgeEnabled ? this.audioInputDeviceId : "";
  }

  shouldCaptureStereo(): boolean {
    return this.stereoCapture;
  }

  /** Extra latency offset (seconds) applied to audio capture when External Bridge is active. */
  getExtraLatencySec(): number {
    if (!this.isBridgeActive()) return 0;
    return this.extraLatencyOffsetMs / 1000;
  }

  isBridgeConfigured(): boolean {
    return this.bridgeEnabled;
  }

  setBridgeEnabled(enabled: boolean): void {
    if (this.bridgeEnabled === enabled) return;
    if (!enabled) {
      this.allNotesOff();
    }
    this.bridgeEnabled = enabled;
    writePref(PREF_BRIDGE_ENABLED, enabled ? "true" : "false");
    this.recomputeExcludedLoopbackInputs();
    this.emit();
    this.emitMidiPortsChanged();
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
    if (id && !this.bridgeEnabled) {
      this.bridgeEnabled = true;
      writePref(PREF_BRIDGE_ENABLED, "true");
    }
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

  setLoopbackGuardMode(mode: LoopbackGuardMode): void {
    if (this.loopbackGuardMode === mode) return;
    this.loopbackGuardMode = mode;
    writePref(PREF_LOOPBACK_GUARD, mode);
    this.recomputeExcludedLoopbackInputs();
    this.emit();
    this.emitMidiPortsChanged();
  }

  setAudioInputDeviceId(deviceId: string): void {
    if (this.audioInputDeviceId === deviceId) return;
    this.audioInputDeviceId = deviceId;
    writePref(PREF_AUDIO_INPUT_ID, deviceId);
    if (deviceId && !this.bridgeEnabled) {
      this.bridgeEnabled = true;
      writePref(PREF_BRIDGE_ENABLED, "true");
    }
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

  private hasOtherSoundingNote(
    ch: number,
    midi: number,
    ignoreRecord?: ScheduledClipNoteRecord
  ): boolean {
    if (this.activeLiveNotes.get(midi) === ch) return true;
    for (const set of this.clipNotes.values()) {
      for (const rec of set) {
        if (rec !== ignoreRecord && rec.started && rec.ch === ch && rec.midi === midi) {
          return true;
        }
      }
    }
    return false;
  }

  private removeClipRecord(record: ScheduledClipNoteRecord): void {
    const set = this.clipNotes.get(record.clipId);
    if (!set) return;
    set.delete(record);
    if (set.size === 0) {
      this.clipNotes.delete(record.clipId);
    }
  }

  private finishClipNote(record: ScheduledClipNoteRecord): void {
    if (record.onTimer !== null) {
      clearTimeout(record.onTimer);
      record.onTimer = null;
    }
    if (record.offTimer !== null) {
      clearTimeout(record.offTimer);
      record.offTimer = null;
    }
    const wasStarted = record.started;
    record.started = false;
    record.cancelled = true;
    this.removeClipRecord(record);
    if (wasStarted && !this.hasOtherSoundingNote(record.ch, record.midi, record)) {
      try {
        record.output.send([0x80 | record.ch, record.midi, 0]);
      } catch {
        // ignore disconnected port
      }
    }
  }

  /** Send an immediate live Note Off for a note previously sent externally. */
  sendLiveNoteOff(note: string): void {
    const midi = noteNameToMidiNumber(note);
    if (midi === null) return;
    const ch = this.activeLiveNotes.get(midi);
    if (ch === undefined) return;
    this.activeLiveNotes.delete(midi);
    if (this.hasOtherSoundingNote(ch, midi)) return;
    const output = this.getActiveMidiOutput();
    if (!output) return;
    try {
      output.send([0x80 | ch, midi, 0]);
    } catch {
      // ignore disconnected port
    }
  }

  /**
   * Release only currently held live keys (and any active test note) without
   * disturbing ongoing clip playback — safe to call on window blur / tab hide
   * when switching to REAPER/Keyscape while JamSync keeps looping.
   */
  releaseAllLiveNotes(): void {
    if (this.testNoteTimer !== null) {
      clearTimeout(this.testNoteTimer);
      this.testNoteTimer = null;
    }
    this.testNotePitch = null;
    const output = this.getActiveMidiOutput();
    const held = Array.from(this.activeLiveNotes.entries());
    this.activeLiveNotes.clear();
    if (!output) return;
    for (const [midi, ch] of held) {
      if (this.hasOtherSoundingNote(ch, midi)) continue;
      try {
        output.send([0x80 | ch, midi, 0]);
      } catch {
        // ignore disconnected port
      }
    }
  }

  /**
   * Schedule a recorded MIDI clip note tracked by `clipId`, preserving the
   * caller's loop-capped `durationSec` and allowing per-clip cancellation when
   * a track/subtrack is muted, soloed away, or disposed.
   */
  scheduleClipNote(
    clipId: string,
    note: string,
    velocity: number,
    audioTime: number,
    durationSec: number
  ): boolean {
    const output = this.getActiveMidiOutput();
    if (!output) return false;
    if (!Number.isFinite(durationSec) || durationSec <= 0) return false;
    const midi = noteNameToMidiNumber(note);
    if (midi === null) return false;
    const ch = this.midiChannel - 1;
    const velByte = Math.min(127, Math.max(1, Math.round(velocity * 127)));
    const delayMs = Math.max(0, (audioTime - Tone.immediate()) * 1000);
    const durationMs = durationSec * 1000;

    const record: ScheduledClipNoteRecord = {
      clipId,
      midi,
      ch,
      output,
      started: false,
      cancelled: false,
      onTimer: null,
      offTimer: null,
    };

    let set = this.clipNotes.get(clipId);
    if (!set) {
      set = new Set();
      this.clipNotes.set(clipId, set);
    }
    set.add(record);

    const startNote = () => {
      if (record.cancelled || this.getActiveMidiOutput() !== record.output) {
        this.removeClipRecord(record);
        return;
      }
      try {
        record.output.send([0x90 | record.ch, record.midi, velByte]);
      } catch {
        this.removeClipRecord(record);
        return;
      }
      record.started = true;
      record.offTimer = setTimeout(() => {
        record.offTimer = null;
        this.finishClipNote(record);
      }, durationMs);
    };

    if (delayMs <= 1) {
      startNote();
    } else {
      record.onTimer = setTimeout(() => {
        record.onTimer = null;
        startNote();
      }, delayMs);
    }
    return true;
  }

  /** Cancel queued and release sounding external MIDI notes belonging to a single clip. */
  cancelClipNotes(clipId: string): void {
    const set = this.clipNotes.get(clipId);
    if (!set) return;
    for (const record of Array.from(set)) {
      this.finishClipNote(record);
    }
  }

  /** Cancel queued/sounding external MIDI notes for every tracked clip matching `predicate`. */
  cancelClipNotesForPredicate(predicate: (clipId: string) => boolean): void {
    for (const clipId of Array.from(this.clipNotes.keys())) {
      if (predicate(clipId)) {
        this.cancelClipNotes(clipId);
      }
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
   * Cancel all queued/sounding clip and live MIDI notes (`output.clear()`),
   * and send explicit Note Off + CC 64 + CC 123 (All Notes Off) so external
   * VSTs never sustain stuck notes on Stop/Pause/Panic.
   */
  allNotesOff(): void {
    if (this.testNoteTimer !== null) {
      clearTimeout(this.testNoteTimer);
      this.testNoteTimer = null;
    }
    this.testNotePitch = null;
    for (const clipId of Array.from(this.clipNotes.keys())) {
      this.cancelClipNotes(clipId);
    }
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
    const selectedOut = this.midiOutputId
      ? this.outputs.get(this.midiOutputId)
      : undefined;
    this.cachedSnapshot = {
      bridgeActive: this.bridgeEnabled,
      localLiveSynthMuted: this.shouldMuteLiveLocalSynth(),
      midiSupported: this.isMidiSupported(),
      midiAccessGranted: this.midiAccess !== null,
      midiError: this.midiError,
      midiOutputs,
      midiOutputId:
        selectedOut && selectedOut.state === "connected" ? selectedOut.id : "",
      midiOutputName: active?.name ?? null,
      midiChannel: this.midiChannel,
      clipRouteScope: this.clipRouteScope,
      muteLocalSynth: this.muteLocalSynth,
      loopbackGuardMode: this.loopbackGuardMode,
      excludedLoopbackInputNames: [...this.excludedLoopbackInputNames],
      audioInputDeviceId: this.audioInputDeviceId,
      stereoCapture: this.stereoCapture,
      extraLatencyOffsetMs: this.extraLatencyOffsetMs,
    };
    return this.cachedSnapshot;
  };
}

export const externalBridge = new ExternalBridgeManager();
