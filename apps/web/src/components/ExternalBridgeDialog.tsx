import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type DialogHTMLAttributes,
  type RefObject,
} from "react";
import {
  AlertTriangle,
  ArrowRight,
  Cable,
  ChevronDown,
  Headphones,
  Mic,
  Music,
  RefreshCw,
  ShieldCheck,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { getReportedLatencySec, getLatencyOffsetMs } from "../audio/latency";
import {
  MAX_MIDI_CHANNEL,
  MIN_MIDI_CHANNEL,
  externalBridge,
  type LoopbackGuardMode,
  type MidiClipRouteScope,
} from "../audio/midiBridge";
import {
  audioRecorder,
  type AudioInputDeviceInfo,
} from "../audio/recorder";
import { useLocalStore } from "../store/useLocalStore";

interface ExternalBridgeDialogProps {
  dialogRef: RefObject<HTMLDialogElement | null>;
}

const lightDismissAttr = {
  closedby: "any",
} as unknown as DialogHTMLAttributes<HTMLDialogElement>;

const CLIP_SCOPE_OPTIONS: Array<{
  scope: MidiClipRouteScope;
  label: string;
  title: string;
}> = [
  {
    scope: "off",
    label: "Live keys only",
    title: "Only send live Virtual Keyboard / QWERTY / controller notes to MIDI Out",
  },
  {
    scope: "mine",
    label: "My MIDI clips",
    title: "Send live notes and playback of your own recorded MIDI clips (including quantized/swung takes) to MIDI Out",
  },
  {
    scope: "all",
    label: "All MIDI clips",
    title: "Send live notes and all participants' MIDI clips to MIDI Out",
  },
];

const LOOPBACK_GUARD_OPTIONS: Array<{
  mode: LoopbackGuardMode;
  label: string;
  title: string;
}> = [
  {
    mode: "auto",
    label: "Auto (virtual)",
    title:
      "Auto-exclude same-named inputs only for known virtual loopback drivers (loopMIDI, IAC Driver, LoopBe), keeping physical duplex keyboards active",
  },
  {
    mode: "always",
    label: "Same name",
    title:
      "Exclude any MIDI input sharing the selected output port's name (useful for custom-named virtual ports)",
  },
  {
    mode: "off",
    label: "Off",
    title: "Never auto-exclude MIDI inputs",
  },
];

export function ExternalBridgeDialog({ dialogRef }: ExternalBridgeDialogProps) {
  const bridge = useSyncExternalStore(
    externalBridge.subscribe,
    externalBridge.getSnapshot
  );
  const recordingInputLevel = useLocalStore((s) => s.recordingInputLevel);
  const recordingInputClipped = useLocalStore((s) => s.recordingInputClipped);
  const recordingBusy = useLocalStore(
    (s) =>
      s.recordStarting ||
      s.isRecording ||
      s.armedStartBeat !== null ||
      s.countInBeat !== null
  );

  const [audioDevices, setAudioDevices] = useState<AudioInputDeviceInfo[]>([]);
  const [audioDeviceError, setAudioDeviceError] = useState<string | null>(null);
  const [testingInput, setTestingInput] = useState(false);
  const [activeChannels, setActiveChannels] = useState<number | null>(null);
  const [testNoteSent, setTestNoteSent] = useState(false);
  const [baseCompMs, setBaseCompMs] = useState(
    () => Math.round(getReportedLatencySec() * 1000) + getLatencyOffsetMs()
  );
  const testLeaseRef = useRef<(() => void) | null>(null);
  const meterRequestIdRef = useRef(0);
  const isMountedRef = useRef(true);
  const testNoteBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  const stopTestMeter = useCallback(() => {
    meterRequestIdRef.current += 1;
    testLeaseRef.current?.();
    testLeaseRef.current = null;
    if (isMountedRef.current) {
      setTestingInput(false);
      setActiveChannels(null);
    }
  }, []);

  const refreshAudioDevices = useCallback(async (requestPermission = false) => {
    setAudioDeviceError(null);
    if (requestPermission && !audioRecorder.isRecordingBusy) {
      try {
        const lease = await audioRecorder.leaseStream();
        lease.release();
      } catch (err) {
        setAudioDeviceError(
          err instanceof Error
            ? err.message
            : "Audio input permission was denied."
        );
      }
    }
    const list = await audioRecorder.listAudioInputDevices();
    setAudioDevices(list);
  }, []);

  const refreshMidiOutputs = useCallback(async () => {
    await externalBridge.ensureMidiAccess();
    externalBridge.refreshOutputs();
  }, []);

  // Keep Safari light-dismiss fallback + sync devices whenever the modal opens,
  // and always release any active test input stream when the dialog closes.
  useEffect(() => {
    isMountedRef.current = true;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const onClose = () => {
      stopTestMeter();
    };
    dialog.addEventListener("close", onClose);

    const observer = new MutationObserver(() => {
      if (dialog.open) {
        setBaseCompMs(
          Math.round(getReportedLatencySec() * 1000) + getLatencyOffsetMs()
        );
        void refreshMidiOutputs();
        void refreshAudioDevices(false);
      }
    });
    observer.observe(dialog, { attributes: true, attributeFilter: ["open"] });

    let cleanupLightDismiss: (() => void) | undefined;
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const isOutside = (e: PointerEvent) => {
        const rect = dialog.getBoundingClientRect();
        return (
          e.clientX < rect.left ||
          e.clientX > rect.right ||
          e.clientY < rect.top ||
          e.clientY > rect.bottom
        );
      };
      let pressedOutside = false;
      const onPointerDown = (e: PointerEvent) => {
        pressedOutside = isOutside(e);
      };
      const onPointerUp = (e: PointerEvent) => {
        if (pressedOutside && isOutside(e)) {
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener("pointerdown", onPointerDown);
      dialog.addEventListener("pointerup", onPointerUp);
      cleanupLightDismiss = () => {
        dialog.removeEventListener("pointerdown", onPointerDown);
        dialog.removeEventListener("pointerup", onPointerUp);
      };
    }

    return () => {
      isMountedRef.current = false;
      dialog.removeEventListener("close", onClose);
      observer.disconnect();
      cleanupLightDismiss?.();
      stopTestMeter();
      if (testNoteBadgeTimerRef.current !== null) {
        clearTimeout(testNoteBadgeTimerRef.current);
      }
    };
  }, [dialogRef, refreshAudioDevices, refreshMidiOutputs, stopTestMeter]);

  // Listen for USB audio interface hot-plugging while dialog is mounted.
  useEffect(() => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices) return;
    const onDeviceChange = () => {
      void refreshAudioDevices(false);
    };
    navigator.mediaDevices.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      navigator.mediaDevices.removeEventListener?.(
        "devicechange",
        onDeviceChange
      );
    };
  }, [refreshAudioDevices]);

  // Automatically stop test input metering if a recording session starts.
  useEffect(() => {
    if (recordingBusy && testingInput) {
      stopTestMeter();
    }
  }, [recordingBusy, stopTestMeter, testingInput]);

  const startTestMeter = useCallback(async () => {
    setAudioDeviceError(null);
    stopTestMeter();
    const requestId = ++meterRequestIdRef.current;
    try {
      const lease = await audioRecorder.leaseStream();
      if (
        !isMountedRef.current ||
        meterRequestIdRef.current !== requestId ||
        !dialogRef.current?.open
      ) {
        lease.release();
        return;
      }
      testLeaseRef.current = lease.release;
      setTestingInput(true);
      setActiveChannels(audioRecorder.getActiveChannelCount());
      // Permission is now granted, so device labels can be populated cleanly.
      const list = await audioRecorder.listAudioInputDevices();
      if (isMountedRef.current && meterRequestIdRef.current === requestId) {
        setAudioDevices(list);
      }
    } catch (err) {
      if (!isMountedRef.current || meterRequestIdRef.current !== requestId) {
        return;
      }
      setAudioDeviceError(
        err instanceof Error ? err.message : "Could not open selected audio input."
      );
      stopTestMeter();
    }
  }, [dialogRef, stopTestMeter]);

  const handleBridgeEnabledToggle = async () => {
    externalBridge.setBridgeEnabled(!bridge.bridgeActive);
    if (testingInput) {
      await startTestMeter();
    }
  };

  const handleAudioInputChange = async (deviceId: string) => {
    externalBridge.setAudioInputDeviceId(deviceId);
    if (testingInput) {
      await startTestMeter();
    }
  };

  const handleStereoToggle = async () => {
    externalBridge.setStereoCapture(!bridge.stereoCapture);
    if (testingInput) {
      await startTestMeter();
    }
  };

  const handleSendTestNote = () => {
    if (externalBridge.sendTestNote("C4", 450)) {
      setTestNoteSent(true);
      if (testNoteBadgeTimerRef.current !== null) {
        clearTimeout(testNoteBadgeTimerRef.current);
      }
      testNoteBadgeTimerRef.current = setTimeout(() => {
        setTestNoteSent(false);
      }, 650);
    }
  };

  const selectedAudioLabel =
    audioDevices.find((d) => d.deviceId === bridge.audioInputDeviceId)?.label ??
    (bridge.audioInputDeviceId ? "Saved device" : "System Default");

  const labelsHidden =
    audioDevices.length > 0 &&
    audioDevices.every((d) => /^Audio Input \d+$/.test(d.label));

  const totalCompMs =
    baseCompMs + (bridge.bridgeActive ? bridge.extraLatencyOffsetMs : 0);

  return (
    <dialog
      ref={dialogRef}
      {...lightDismissAttr}
      data-testid="external-bridge-dialog"
      aria-labelledby="external-bridge-title"
      onKeyDown={(event) => event.stopPropagation()}
      className="m-auto w-[min(94dvw,44rem)] max-h-[90dvh] rounded-2xl border border-zinc-800 bg-zinc-900 p-0 text-zinc-100 shadow-2xl shadow-black/70 overflow-hidden"
    >
      <div className="flex flex-col max-h-[90dvh]">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-zinc-800 px-5 py-4 bg-zinc-950/60">
          <div className="flex items-center gap-3">
            <span className="h-9 w-9 rounded-xl border border-emerald-500/35 bg-emerald-500/15 text-emerald-300 flex items-center justify-center shrink-0">
              <Cable className="h-5 w-5" aria-hidden="true" />
            </span>
            <div>
              <h1
                id="external-bridge-title"
                className="text-base font-bold tracking-tight text-zinc-100 leading-none"
              >
                External VST / MIDI &amp; Audio Bridge
              </h1>
              <p className="mt-1 text-xs text-zinc-400">
                Route MIDI out to REAPER / Keyscape and capture stereo loopback audio back into JamSync so collaborators hear the real instrument.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            aria-label="Close external bridge dialog"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 transition cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable body */}
        <div
          tabIndex={0}
          role="region"
          aria-label="External VST bridge configuration"
          className="flex-1 overflow-y-auto px-5 py-4 space-y-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-400"
        >
          {/* Master VST Bridge & Live PolySynth Mute Controls (always visible, even in audio-loopback-only setups) */}
          <section className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-zinc-100">
                  External VST Bridge
                </div>
                <p className="text-[11px] text-zinc-400">
                  Auto-enables when selecting a MIDI Out or Audio Loopback input—or turn on directly if your VST audio uses System Default input with OS &ldquo;Listen&rdquo; monitoring.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={bridge.bridgeActive}
                disabled={recordingBusy}
                data-testid="bridge-enabled-switch"
                onClick={() => void handleBridgeEnabledToggle()}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer shrink-0 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400 ${
                  bridge.bridgeActive
                    ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30"
                    : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 rounded-full ${
                    bridge.bridgeActive ? "bg-emerald-400" : "bg-zinc-500"
                  }`}
                />
                <span>{bridge.bridgeActive ? "Active" : "Off"}</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-2.5">
              <div className="min-w-0">
                <div className="text-xs font-medium text-zinc-100">
                  Mute built-in PolySynth while VST Bridge is active
                </div>
                <p className="text-[11px] text-zinc-400">
                  On by default: silences JamSync&apos;s built-in PolySynth tones during live playing (MIDI controller, Virtual Keyboard, QWERTY) and routed MIDI clip playback so they never stack underneath Keyscape or other VST audio monitored via &ldquo;Listen&rdquo; / loopback. Collaborators&apos; MIDI clips stay audible.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={bridge.muteLocalSynth}
                data-testid="bridge-mute-local-synth-switch"
                onClick={() =>
                  externalBridge.setMuteLocalSynth(!bridge.muteLocalSynth)
                }
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400 ${
                  bridge.muteLocalSynth
                    ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                    : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                }`}
              >
                {bridge.muteLocalSynth ? (
                  <VolumeX className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-3 w-3" aria-hidden="true" />
                )}
                <span>{bridge.muteLocalSynth ? "Muted" : "Audible"}</span>
              </button>
            </div>
          </section>

          {/* Round-Trip Signal Path Summary */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 px-3 py-2.5 text-[11px] flex flex-wrap items-center gap-1.5 text-zinc-300">
            <span className="rounded bg-violet-500/20 border border-violet-500/35 px-1.5 py-0.5 font-medium text-violet-200">
              JamSync MIDI
            </span>
            <ArrowRight className="h-3 w-3 text-zinc-400 shrink-0" aria-hidden="true" />
            <span
              className={`rounded border px-1.5 py-0.5 font-mono truncate max-w-[12rem] ${
                bridge.midiOutputName
                  ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-200"
                  : "bg-zinc-900 border-zinc-700 text-zinc-400"
              }`}
            >
              {bridge.midiOutputName
                ? `${bridge.midiOutputName} (Ch ${bridge.midiChannel})`
                : "MIDI Out: Off"}
            </span>
            <ArrowRight className="h-3 w-3 text-zinc-400 shrink-0" aria-hidden="true" />
            <span className="rounded bg-zinc-900 border border-zinc-700 px-1.5 py-0.5 text-zinc-200">
              DAW / Keyscape VST
            </span>
            <ArrowRight className="h-3 w-3 text-zinc-400 shrink-0" aria-hidden="true" />
            <span
              className={`rounded border px-1.5 py-0.5 font-mono truncate max-w-[12rem] ${
                bridge.bridgeActive
                  ? "bg-sky-500/15 border-sky-500/40 text-sky-200"
                  : "bg-zinc-900 border-zinc-700 text-zinc-400"
              }`}
            >
              {selectedAudioLabel} ({bridge.stereoCapture ? "Stereo" : "Mono"})
            </span>
          </div>

          {/* Section 1: Outgoing Web MIDI */}
          <section className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-violet-300">
                <Music className="h-3.5 w-3.5" aria-hidden="true" />
                <span>1. Outgoing Web MIDI (to REAPER / VST)</span>
              </div>
              <button
                type="button"
                onClick={() => void refreshMidiOutputs()}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 px-2 py-1 text-[11px] text-zinc-300 transition cursor-pointer"
              >
                <RefreshCw className="h-3 w-3" aria-hidden="true" />
                <span>Refresh MIDI</span>
              </button>
            </div>

            {!bridge.midiSupported || bridge.midiError ? (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200 flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-400" aria-hidden="true" />
                <span>
                  {bridge.midiError ??
                    "Web MIDI output is not supported in this browser. You can still select an Audio Loopback input below."}
                </span>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2.5">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-zinc-300">
                      MIDI Output Port (local-only, never synced to room)
                    </span>
                    <select
                      data-testid="bridge-midi-output-select"
                      value={bridge.midiOutputId}
                      onChange={(e) =>
                        externalBridge.setMidiOutputId(e.target.value)
                      }
                      className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:border-violet-400"
                    >
                      <option value="">
                        Disabled (Built-in PolySynth only)
                      </option>
                      {bridge.midiOutputs.map((out) => (
                        <option key={out.id} value={out.id}>
                          {out.name}
                          {out.manufacturer ? ` (${out.manufacturer})` : ""}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-zinc-300">
                      Channel
                    </span>
                    <select
                      data-testid="bridge-midi-channel-select"
                      value={bridge.midiChannel}
                      onChange={(e) =>
                        externalBridge.setMidiChannel(Number(e.target.value))
                      }
                      className="w-full sm:w-24 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-violet-400"
                    >
                      {Array.from(
                        { length: MAX_MIDI_CHANNEL - MIN_MIDI_CHANNEL + 1 },
                        (_, idx) => idx + MIN_MIDI_CHANNEL
                      ).map((ch) => (
                        <option key={ch} value={ch}>
                          Ch {ch}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {bridge.midiOutputs.length === 0 && (
                  <p className="text-[11px] text-zinc-400">
                    No MIDI output ports detected yet. Start{" "}
                    <span className="font-mono text-zinc-200">loopMIDI</span>{" "}
                    (Windows) or enable{" "}
                    <span className="font-mono text-zinc-200">IAC Driver</span>{" "}
                    (macOS), then click <strong>Refresh MIDI</strong>.
                  </p>
                )}

                {/* Clip Playback Routing */}
                <div className="space-y-1.5">
                  <span className="text-[11px] font-medium text-zinc-300">
                    MIDI Clip Playback Routing
                  </span>
                  <div
                    role="group"
                    aria-label="MIDI clip playback routing scope"
                    className="grid grid-cols-3 gap-1.5"
                  >
                    {CLIP_SCOPE_OPTIONS.map((opt) => {
                      const active = bridge.clipRouteScope === opt.scope;
                      return (
                        <button
                          key={opt.scope}
                          type="button"
                          data-testid={`bridge-scope-${opt.scope}`}
                          aria-pressed={active}
                          title={opt.title}
                          onClick={() =>
                            externalBridge.setClipRouteScope(opt.scope)
                          }
                          className={`rounded-lg border px-2 py-1.5 text-[11px] font-medium transition cursor-pointer ${
                            active
                              ? "border-violet-500/60 bg-violet-500/20 text-violet-100"
                              : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Loopback Feedback Guard control & notice */}
                <div className="space-y-1.5 pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-zinc-300">
                      MIDI Loopback Echo Guard
                    </span>
                    <div
                      role="group"
                      aria-label="MIDI loopback echo guard mode"
                      className="inline-flex items-center gap-1"
                    >
                      {LOOPBACK_GUARD_OPTIONS.map((opt) => {
                        const active = bridge.loopbackGuardMode === opt.mode;
                        return (
                          <button
                            key={opt.mode}
                            type="button"
                            data-testid={`bridge-loopback-guard-${opt.mode}`}
                            aria-pressed={active}
                            title={opt.title}
                            onClick={() =>
                              externalBridge.setLoopbackGuardMode(opt.mode)
                            }
                            className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition cursor-pointer ${
                              active
                                ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-200"
                                : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  {bridge.excludedLoopbackInputNames.length > 0 && (
                    <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200 flex items-center gap-2">
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
                      <span>
                        Echo guard active: auto-excluded matching MIDI input{" "}
                        <span className="font-mono">
                          {bridge.excludedLoopbackInputNames.join(", ")}
                        </span>{" "}
                        to prevent feedback loops.
                      </span>
                    </div>
                  )}
                </div>

                {/* MIDI Test & Panic */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    data-testid="bridge-test-note-btn"
                    disabled={!bridge.bridgeActive || !bridge.midiOutputId}
                    onClick={handleSendTestNote}
                    className="rounded-lg border border-violet-500/50 bg-violet-500/15 hover:bg-violet-500/25 disabled:opacity-40 disabled:cursor-not-allowed px-3 py-1.5 text-xs font-medium text-violet-200 transition cursor-pointer"
                  >
                    {testNoteSent ? "Sent C4!" : "Send Test Note (C4)"}
                  </button>
                  <button
                    type="button"
                    data-testid="bridge-midi-panic-btn"
                    disabled={!bridge.bridgeActive || !bridge.midiOutputId}
                    onClick={() => externalBridge.allNotesOff()}
                    className="rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed px-3 py-1.5 text-xs font-medium text-zinc-300 transition cursor-pointer"
                  >
                    All Notes Off (Panic)
                  </button>
                </div>
              </>
            )}
          </section>

          {/* Section 2: Incoming Audio Loopback */}
          <section className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-sky-300">
                <Mic className="h-3.5 w-3.5" aria-hidden="true" />
                <span>2. Incoming Audio Loopback (into JamSync Subtrack)</span>
              </div>
              <button
                type="button"
                disabled={recordingBusy}
                onClick={() => void refreshAudioDevices(true)}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 px-2 py-1 text-[11px] text-zinc-300 transition cursor-pointer"
              >
                <RefreshCw className="h-3 w-3" aria-hidden="true" />
                <span>{labelsHidden ? "Unlock Names" : "Refresh Inputs"}</span>
              </button>
            </div>

            {audioDeviceError && (
              <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {audioDeviceError}
              </div>
            )}

            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-zinc-300">
                Audio Input Source (PreSonus Loopback / VB-Cable / BlackHole / Mic)
              </span>
              <select
                data-testid="bridge-audio-input-select"
                disabled={recordingBusy}
                value={bridge.audioInputDeviceId}
                onChange={(e) => void handleAudioInputChange(e.target.value)}
                className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 disabled:opacity-50 focus:outline-none focus:border-sky-400"
              >
                <option value="">System Default Audio Input</option>
                {audioDevices
                  .filter((d) => d.deviceId && d.deviceId !== "default")
                  .map((d) => (
                    <option key={d.deviceId} value={d.deviceId}>
                      {d.label}
                    </option>
                  ))}
              </select>
            </label>

            {/* Stereo Capture toggle */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-medium text-zinc-100">
                  Stereo WAV capture (voice filters always disabled)
                </div>
                <p className="text-[11px] text-zinc-400">
                  Preserves Keyscape&apos;s stereo width with{" "}
                  <span className="font-mono text-zinc-300">
                    echoCancellation / noiseSuppression / autoGainControl
                  </span>{" "}
                  off and zero browser echo.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={bridge.stereoCapture}
                disabled={recordingBusy}
                data-testid="bridge-stereo-switch"
                onClick={() => void handleStereoToggle()}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer shrink-0 disabled:opacity-40 ${
                  bridge.stereoCapture
                    ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                    : "border-zinc-700 bg-zinc-900 text-zinc-300"
                }`}
              >
                <Headphones className="h-3 w-3" aria-hidden="true" />
                <span>{bridge.stereoCapture ? "Stereo" : "Mono"}</span>
              </button>
            </div>

            {/* Extra VST Loopback Latency Compensation */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-2.5">
              <div className="min-w-0">
                <div className="text-xs font-medium text-zinc-100">
                  VST Loopback Extra Offset
                </div>
                <p className="text-[11px] text-zinc-400">
                  Adds on top of JamSync&apos;s base compensation ({baseCompMs} ms →{" "}
                  <span className="font-mono text-zinc-200">{totalCompMs} ms total</span>
                  ) without altering your mic calibration.
                </p>
              </div>
              <div className="inline-flex items-center gap-1 shrink-0">
                {[-10, -1].map((delta) => (
                  <button
                    key={delta}
                    type="button"
                    onClick={() =>
                      externalBridge.setExtraLatencyOffsetMs(
                        bridge.extraLatencyOffsetMs + delta
                      )
                    }
                    className="px-2 py-1 rounded border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 font-mono text-[11px] cursor-pointer"
                  >
                    {delta}
                  </button>
                ))}
                <span
                  data-testid="bridge-extra-latency-value"
                  className="w-14 text-center font-mono text-xs text-zinc-100 tabular-nums"
                >
                  +{bridge.extraLatencyOffsetMs}ms
                </span>
                {[1, 10].map((delta) => (
                  <button
                    key={delta}
                    type="button"
                    onClick={() =>
                      externalBridge.setExtraLatencyOffsetMs(
                        bridge.extraLatencyOffsetMs + delta
                      )
                    }
                    className="px-2 py-1 rounded border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 font-mono text-[11px] cursor-pointer"
                  >
                    +{delta}
                  </button>
                ))}
              </div>
            </div>

            {/* Live Zero-Echo Input Level Meter */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-2.5">
              <button
                type="button"
                data-testid="bridge-test-input-btn"
                disabled={recordingBusy}
                onClick={() =>
                  testingInput ? stopTestMeter() : void startTestMeter()
                }
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition cursor-pointer disabled:opacity-40 ${
                  testingInput
                    ? "border-emerald-500/60 bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30"
                    : "border-sky-500/50 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25"
                }`}
              >
                {testingInput ? "Stop Input Meter" : "Test Input Meter (Silent)"}
              </button>

              <div className="flex items-center gap-2 flex-1 min-w-[10rem]">
                <div className="flex-1 h-2 rounded-full bg-zinc-900 border border-zinc-800 overflow-hidden">
                  <div
                    style={{
                      width: `${testingInput ? Math.min(100, Math.max(2, recordingInputLevel * 100)) : 0}%`,
                    }}
                    className={`h-full transition-[width] duration-75 ${
                      recordingInputClipped
                        ? "bg-rose-500"
                        : recordingInputLevel >= 0.75
                          ? "bg-amber-400"
                          : "bg-emerald-400"
                    }`}
                  />
                </div>
                <span className="text-[11px] font-mono text-zinc-400 whitespace-nowrap tabular-nums">
                  {testingInput
                    ? recordingInputClipped
                      ? "CLIP!"
                      : `${activeChannels === 2 ? "2ch" : "1ch"} · ${Math.round(recordingInputLevel * 100)}%`
                    : "Idle"}
                </span>
              </div>
            </div>
          </section>

          {/* Section 3: Collapsible Setup Guide */}
          <details className="rounded-xl border border-zinc-800 bg-zinc-950/50 text-xs group">
            <summary className="flex items-center justify-between gap-2 px-3.5 py-2.5 font-semibold text-zinc-200 cursor-pointer list-none select-none">
              <span>Quick Setup Guide: REAPER + Keyscape + Loopback</span>
              <ChevronDown
                className="h-4 w-4 text-zinc-400 transition-transform group-open:rotate-180"
                aria-hidden="true"
              />
            </summary>
            <div className="px-3.5 pb-3.5 pt-1 space-y-2.5 text-[11px] text-zinc-400 leading-relaxed border-t border-zinc-800/70">
              <div>
                <div className="font-semibold text-zinc-200">
                  A. MIDI Out → REAPER / Keyscape
                </div>
                <p>
                  Create a virtual port with{" "}
                  <span className="font-mono text-zinc-200">loopMIDI</span>{" "}
                  (Windows) or{" "}
                  <span className="font-mono text-zinc-200">IAC Driver</span>{" "}
                  (macOS), enable it as a MIDI Input in REAPER, arm your Keyscape
                  track with Input Monitoring ON, and select that port above.
                </p>
              </div>
              <div>
                <div className="font-semibold text-zinc-200">
                  B. Keyscape Audio → JamSync (PreSonus 1810c or Virtual Cable)
                </div>
                <p>
                  <strong className="text-zinc-200">PreSonus 1810c:</strong> Route
                  Keyscape&apos;s REAPER track to a dedicated hardware output pair,
                  enable Loopback in Universal Control, and pick that Loopback input
                  above. <strong className="text-zinc-200">Software alternative:</strong>{" "}
                  Route REAPER to{" "}
                  <span className="font-mono text-zinc-200">VB-Audio Virtual Cable</span>{" "}
                  (Windows) or{" "}
                  <span className="font-mono text-zinc-200">BlackHole 2ch</span>{" "}
                  (macOS).
                </p>
              </div>
              <div>
                <div className="font-semibold text-zinc-200">
                  C. Two Ways to Capture for Collaborators
                </div>
                <p>
                  <strong className="text-zinc-200">Live Audio:</strong> Arm an Audio
                  subtrack and press <kbd className="rounded border border-zinc-700 bg-zinc-900 px-1 font-mono text-[10px] text-zinc-200">R</kbd> while playing JamSync&apos;s keyboard—Keyscape&apos;s stereo audio syncs straight to peers &amp; stem exports.{" "}
                  <strong className="text-zinc-200">MIDI-First Bounce:</strong> Record
                  &amp; quantize a MIDI clip first, keep <em>My MIDI clips</em> routed
                  to MIDI Out, then arm an Audio subtrack and record one pass to lock in
                  the exact Keyscape audio for everyone.
                </p>
              </div>
            </div>
          </details>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-zinc-800 px-5 py-3 bg-zinc-950/60">
          <span className="text-[11px] text-zinc-400">
            All bridge settings stay strictly local to this machine.
          </span>
          <form method="dialog">
            <button
              type="submit"
              autoFocus
              className="rounded-lg border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 px-3.5 py-1.5 text-xs font-medium text-zinc-100 transition cursor-pointer"
            >
              Done
            </button>
          </form>
        </div>
      </div>
    </dialog>
  );
}
