import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ALLOWED_LOOP_BARS,
  BEATS_PER_BAR,
  MAX_BPM,
  MAX_FREEJAM_SECONDS,
  MIN_BPM,
  beatsToSeconds,
  formatBarBeat,
  formatElapsedClock,
  formatFreeJamSegmentLabel,
  nextTimelineSnapBeats,
  snapBeatsToGridLabel,
  totalLoopBeats,
  type SessionMode,
} from "@jamsync/shared";
import {
  Cable,
  Check,
  Circle,
  Copy,
  Download,
  FileArchive,
  HelpCircle,
  Keyboard,
  Layers,
  Lock,
  LockOpen,
  Pause,
  Play,
  Radio,
  Repeat,
  Square,
} from "lucide-react";
import { audioEngine } from "../audio/engine";
import { externalBridge } from "../audio/midiBridge";
import { readPref, writePref } from "../prefs";
import {
  isCompositeWidgetTarget,
  isEditableEventTarget,
  matchCaptureShortcut,
  nextPartnerMuteMode,
} from "../shortcuts";
import type { SyncStatus } from "../sync/yjsClient";
import { useLocalStore } from "../store/useLocalStore";
import { ExternalBridgeDialog } from "./ExternalBridgeDialog";
import { HelpDialog } from "./HelpDialog";
import { LatencyPopover } from "./LatencyPopover";
import { MetronomeIcon } from "./MetronomeIcon";
import {
  ModeHelpDialog,
  type CollaborationModeGuideId,
} from "./ModeHelpDialog";
import { VersionDialog } from "./VersionDialog";

interface TransportBarProps {
  roomId: string;
  roomKey?: string;
  bpm: number;
  loopBars: number;
  sessionMode: SessionMode;
  syncStatus: SyncStatus;
  shortcutsEnabled?: boolean;
  partnerClipIds?: string[];
  onChangeBpm: (bpm: number) => void;
  onChangeLoopBars: (bars: number) => void;
  onChangeSessionMode: (mode: SessionMode) => void;
  onTogglePlay: () => void;
  onStop: () => void;
  onToggleRecord?: () => void;
  onSplitAtPlayhead?: () => void;
  canRecord?: boolean;
  onOpenAppendLoop?: () => void;
  onOpenProjectTransfer?: () => void;
  onOpenAudioExport?: () => void;
}

function describeStatus(s: SyncStatus): { label: string; color: string } {
  const serverUp = s.server === "connected";
  const suffix = serverUp ? " + server" : "";
  if (s.transport === "loading") {
    return { label: `P2P · connecting${suffix}`, color: "bg-amber-400 animate-pulse" };
  }
  if (s.transport === "none") {
    return serverUp
      ? { label: "Server only", color: "bg-sky-400" }
      : { label: "Offline", color: "bg-rose-500" };
  }
  if (s.peers > 0) {
    return {
      label: `P2P · ${s.peers} peer${s.peers === 1 ? "" : "s"}${suffix}`,
      color: "bg-emerald-400",
    };
  }
  return { label: `P2P · waiting for peers${suffix}`, color: "bg-sky-400" };
}

export function TransportBar({
  roomId,
  roomKey = "",
  bpm,
  loopBars,
  sessionMode,
  syncStatus,
  shortcutsEnabled = true,
  partnerClipIds = [],
  onChangeBpm,
  onChangeLoopBars,
  onChangeSessionMode,
  onTogglePlay,
  onStop,
  onToggleRecord,
  onSplitAtPlayhead,
  canRecord = false,
  onOpenAppendLoop,
  onOpenProjectTransfer,
  onOpenAudioExport,
}: TransportBarProps) {
  const isPrivateRoom = roomKey.length > 0;
  const isFreeJam = sessionMode === "freejam";
  const isPlaying = useLocalStore((s) => s.isPlaying);
  const isRecording = useLocalStore((s) => s.isRecording);
  const countInBeat = useLocalStore((s) => s.countInBeat);
  const recordMode = useLocalStore((s) => s.recordMode);
  const setRecordMode = useLocalStore((s) => s.setRecordMode);
  const armedStartBeat = useLocalStore((s) => s.armedStartBeat);
  const recordStarting = useLocalStore((s) => s.recordStarting);
  const metronomeEnabled = useLocalStore((s) => s.metronomeEnabled);
  const setMetronomeEnabled = useLocalStore((s) => s.setMetronomeEnabled);
  const snapBeats = useLocalStore((s) => s.snapBeats);
  const setSnapBeats = useLocalStore((s) => s.setSnapBeats);
  const freeJamSegmentBars = useLocalStore((s) => s.freeJamSegmentBars);
  const showSynthKeyboard = useLocalStore((s) => s.showSynthKeyboard);
  const setShowSynthKeyboard = useLocalStore((s) => s.setShowSynthKeyboard);
  const partnerMuteMode = useLocalStore((s) => s.partnerMuteMode);
  const setPartnerMuteMode = useLocalStore((s) => s.setPartnerMuteMode);

  const [barBeatDisplay, setBarBeatDisplay] = useState("1.1");
  const [elapsedDisplay, setElapsedDisplay] = useState("0:00");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [currentBeatInBar, setCurrentBeatInBar] = useState(0);
  const [copiedLink, setCopiedLink] = useState(false);
  const [armedLeft, setArmedLeft] = useState(0);
  const [userShortcutsEnabled, setUserShortcutsEnabled] = useState(
    () => readPref("jamsync_keyboard_shortcuts") !== "off"
  );
  const versionDialogRef = useRef<HTMLDialogElement>(null);
  const helpDialogRef = useRef<HTMLDialogElement>(null);
  const modeHelpDialogRef = useRef<HTMLDialogElement>(null);
  const [modeHelpTab, setModeHelpTab] = useState<CollaborationModeGuideId>(
    () => (sessionMode === "freejam" ? "freejam" : "syncloop")
  );
  const externalBridgeDialogRef = useRef<HTMLDialogElement>(null);

  const handleOpenModeHelp = (mode?: CollaborationModeGuideId) => {
    const targetMode: CollaborationModeGuideId =
      mode ?? (sessionMode === "freejam" ? "freejam" : "syncloop");
    setModeHelpTab(targetMode);
    if (modeHelpDialogRef.current && !modeHelpDialogRef.current.open) {
      modeHelpDialogRef.current.showModal();
    }
  };
  const bridge = useSyncExternalStore(
    externalBridge.subscribe,
    externalBridge.getSnapshot
  );
  const bridgeActive = bridge.bridgeActive;
  const recordBusy =
    recordStarting || isRecording || countInBeat !== null || armedStartBeat !== null;

  const handleToggleShortcutsEnabled = () => {
    setUserShortcutsEnabled((prev) => {
      const next = !prev;
      writePref("jamsync_keyboard_shortcuts", next ? "on" : "off");
      return next;
    });
  };

  // Armed countdown: whole beats left until the bar line recording starts on.
  useEffect(() => {
    if (armedStartBeat === null) return;
    const loopLen = totalLoopBeats(loopBars);
    let frameId = 0;
    const tick = () => {
      const current = audioEngine.getCurrentBeat();
      const left = isFreeJam
        ? Math.max(0, armedStartBeat - current)
        : (armedStartBeat - current + loopLen) % loopLen;
      setArmedLeft(Math.max(1, Math.ceil(left)));
      frameId = requestAnimationFrame(tick);
    };
    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [armedStartBeat, isFreeJam, loopBars]);

  // Smooth rAF readout for Bar.Beat display, FreeJam clock & beat-locked visual metronome pips
  useEffect(() => {
    let frameId = 0;
    let lastFormatted = "";
    let lastBeatIdx = -1;
    let lastSec = -1;
    const tick = () => {
      const beat = audioEngine.getCurrentBeat();
      const formatted = formatBarBeat(beat);
      if (formatted !== lastFormatted) {
        lastFormatted = formatted;
        setBarBeatDisplay(formatted);
      }
      if (isFreeJam) {
        const sec = Math.min(
          MAX_FREEJAM_SECONDS,
          Math.max(0, Math.floor(beatsToSeconds(beat, bpm)))
        );
        if (sec !== lastSec) {
          lastSec = sec;
          setElapsedSeconds(sec);
          setElapsedDisplay(formatElapsedClock(sec));
        }
      }
      const beatIdx =
        ((Math.floor(beat) % BEATS_PER_BAR) + BEATS_PER_BAR) % BEATS_PER_BAR;
      if (beatIdx !== lastBeatIdx) {
        lastBeatIdx = beatIdx;
        setCurrentBeatInBar(beatIdx);
      }
      frameId = requestAnimationFrame(tick);
    };
    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [bpm, isFreeJam]);

  // Global keyboard shortcuts (capture phase for Shift+<key>, R, Home, and ? so
  // they never trigger QWERTY synth notes; bubble phase for unshifted Space so
  // focused buttons that call stopPropagation() still activate cleanly).
  useEffect(() => {
    if (!shortcutsEnabled || !userShortcutsEnabled) return;

    const onCaptureKeyDown = (e: KeyboardEvent) => {
      if (isEditableEventTarget(e.target)) return;

      const action = matchCaptureShortcut({
        key: e.key,
        code: e.code,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        inCompositeWidget: isCompositeWidgetTarget(e.target),
      });
      if (!action) return;

      const helpDialog = helpDialogRef.current;
      const openDialog = document.querySelector("dialog[open]");
      if (action === "toggle-help") {
        if (openDialog && openDialog !== helpDialog) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        if (helpDialog?.open) {
          helpDialog.close();
        } else {
          helpDialog?.showModal();
        }
        return;
      }

      // Never trigger workspace shortcuts while a modal dialog is open.
      if (openDialog) return;

      switch (action) {
        case "stop":
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) onStop();
          break;
        case "toggle-record":
          if (!onToggleRecord || (!canRecord && !recordBusy)) return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) onToggleRecord();
          break;
        case "toggle-record-mode":
          if (recordBusy || isFreeJam) return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) {
            setRecordMode(recordMode === "continuous" ? "countin" : "continuous");
          }
          break;
        case "toggle-metronome": {
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) {
            const next = !metronomeEnabled;
            setMetronomeEnabled(next);
            audioEngine.setMetronomeEnabled(next);
          }
          break;
        }
        case "toggle-synth":
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) setShowSynthKeyboard(!showSynthKeyboard);
          break;
        case "toggle-snap":
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) setSnapBeats(nextTimelineSnapBeats(snapBeats));
          break;
        case "split-clip-at-playhead":
          if (!onSplitAtPlayhead || recordBusy) return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) onSplitAtPlayhead();
          break;
        case "cycle-loop-bars": {
          if (recordBusy || isFreeJam) return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) {
            const idx = ALLOWED_LOOP_BARS.indexOf(
              loopBars as (typeof ALLOWED_LOOP_BARS)[number]
            );
            const nextBars =
              ALLOWED_LOOP_BARS[(idx + 1) % ALLOWED_LOOP_BARS.length] ?? 4;
            onChangeLoopBars(nextBars);
          }
          break;
        }
        case "cycle-partner-mute":
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) {
            setPartnerMuteMode(
              nextPartnerMuteMode(partnerMuteMode),
              partnerClipIds
            );
          }
          break;
        case "open-project-transfer":
          if (!onOpenProjectTransfer) return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) onOpenProjectTransfer();
          break;
        case "open-audio-export":
          if (!onOpenAudioExport) return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) onOpenAudioExport();
          break;
        case "open-external-bridge":
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) externalBridgeDialogRef.current?.showModal();
          break;
      }
    };

    const onBubbleKeyDown = (e: KeyboardEvent) => {
      if (
        e.code !== "Space" ||
        e.shiftKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey
      ) {
        return;
      }
      if (isEditableEventTarget(e.target)) return;
      if (document.querySelector("dialog[open]")) return;
      e.preventDefault();
      if (!e.repeat) {
        onTogglePlay();
      }
    };

    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onBubbleKeyDown);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keydown", onBubbleKeyDown);
    };
  }, [
    canRecord,
    isFreeJam,
    loopBars,
    metronomeEnabled,
    onChangeLoopBars,
    onOpenAudioExport,
    onOpenProjectTransfer,
    onSplitAtPlayhead,
    onStop,
    onTogglePlay,
    onToggleRecord,
    partnerClipIds,
    partnerMuteMode,
    recordBusy,
    recordMode,
    setMetronomeEnabled,
    setPartnerMuteMode,
    setRecordMode,
    setShowSynthKeyboard,
    setSnapBeats,
    shortcutsEnabled,
    showSynthKeyboard,
    snapBeats,
    userShortcutsEnabled,
  ]);

  const handleToggleMetronome = () => {
    const next = !metronomeEnabled;
    setMetronomeEnabled(next);
    audioEngine.setMetronomeEnabled(next);
  };

  const handleCopyRoomLink = async () => {
    const url = new URL(window.location.href);
    url.searchParams.set("room", roomId);
    // The optional room key lives in the fragment, so it never reaches a server.
    url.hash = roomKey.length > 0 ? `key=${encodeURIComponent(roomKey)}` : "";
    try {
      await navigator.clipboard.writeText(url.toString());
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      // Fallback ignored in insecure contexts
    }
  };

  const { label, color: statusColor } = describeStatus(syncStatus);
  const activeVisualBeat =
    countInBeat !== null
      ? Math.max(0, Math.min(BEATS_PER_BAR - 1, countInBeat - 1))
      : isPlaying
        ? currentBeatInBar
        : null;

  return (
    <header className="sticky top-0 z-30 w-full max-w-full border-b border-zinc-800/90 bg-zinc-950/95 backdrop-blur px-3 2xl:px-4 py-2 flex flex-col gap-2">
      {/* Row 1: Brand & Room (Left) + Local Transport Controls (Right) */}
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0 max-w-full">
        {/* Left: Brand & Room */}
        <div className="flex flex-wrap items-center gap-2 sm:gap-2.5 min-w-0 max-w-full">
          <button
            type="button"
            onClick={() => versionDialogRef.current?.showModal()}
            onKeyDown={(event) => {
              if (event.code === "Space") event.stopPropagation();
            }}
            title="View JamSync version info & changelog"
            className="flex items-center gap-2 rounded-lg px-1.5 py-1 -mx-1.5 -my-1 hover:bg-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/70 transition cursor-pointer text-left shrink-0"
          >
            <img
              src="./jamsync-logo.png"
              alt="JamSync logo"
              className="h-8 w-8 rounded-lg object-contain shrink-0 drop-shadow-sm"
            />
            <div>
              <div className="text-sm font-bold tracking-tight leading-none text-zinc-100">
                JamSync
              </div>
              <div className="text-[10px] text-zinc-500 font-medium">
                {__APP_VERSION__}
              </div>
            </div>
          </button>

          <div className="hidden 2xl:block h-5 w-px bg-zinc-800 shrink-0" />

          <div className="inline-flex items-stretch min-w-0 max-w-full">
            <button
              type="button"
              onClick={handleCopyRoomLink}
              onKeyDown={(event) => {
                if (event.code === "Space") event.stopPropagation();
              }}
              title={
                isPrivateRoom
                  ? "Private room (E2E encrypted via #key) — click to copy full invite link"
                  : "Open room (no #key) — anyone with this room name can join. Click to copy link"
              }
              className="inline-flex items-center gap-1.5 2xl:gap-2 min-w-0 max-w-full rounded-l-md border border-zinc-800 bg-zinc-900 hover:bg-zinc-800/80 px-2 2xl:px-2.5 py-1 text-xs text-zinc-300 transition cursor-pointer"
            >
              <span className={`h-2 w-2 rounded-full shrink-0 ${statusColor}`} />
              {isPrivateRoom ? (
                <Lock
                  aria-label="Private room"
                  className="h-3 w-3 text-emerald-400 shrink-0"
                />
              ) : (
                <LockOpen
                  aria-label="Open room"
                  className="h-3 w-3 text-amber-400 shrink-0"
                />
              )}
              <span className="font-mono text-zinc-200 truncate max-w-[9.5rem] lg:max-w-[11rem] xl:max-w-none">{roomId}</span>
              <span className="text-zinc-500 whitespace-nowrap sr-only sm:not-sr-only sm:inline sm:truncate sm:max-w-[8.75rem] xl:max-w-[12rem] 2xl:max-w-none">{label}</span>
              {copiedLink ? (
                <span className="inline-flex items-center gap-1 text-emerald-400 font-medium whitespace-nowrap shrink-0">
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{isPrivateRoom ? "Copied invite" : "Copied"}</span>
                </span>
              ) : (
                <Copy className="h-3.5 w-3.5 text-zinc-500 shrink-0" aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              data-testid="help-btn"
              onClick={() => helpDialogRef.current?.showModal()}
              onKeyDown={(event) => {
                if (event.code === "Space") event.stopPropagation();
              }}
              aria-label="Keyboard shortcuts and quick tips (Help)"
              title="Keyboard shortcuts & quick tips (?)"
              className="inline-flex items-center gap-1 rounded-r-md border border-l-0 border-zinc-800 bg-zinc-900 hover:bg-zinc-800/80 px-1.5 2xl:px-2 py-1 text-xs font-medium text-zinc-300 hover:text-sky-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/70 transition cursor-pointer shrink-0"
            >
              <HelpCircle className="h-3.5 w-3.5 text-sky-400 shrink-0" aria-hidden="true" />
              <span>Help</span>
            </button>
          </div>
        </div>

        {/* Right: Local Transport Controls */}
        <div className="flex flex-wrap sm:flex-nowrap sm:shrink-0 items-center gap-1.5 2xl:gap-2 max-w-full">
          <button
            type="button"
            onClick={onStop}
            aria-label="Stop"
            title="Stop & return to 1.1 (Shift+Space or Home)"
            className="h-9 w-9 shrink-0 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 flex items-center justify-center transition cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
          >
            <Square className="h-4 w-4 fill-current" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={onTogglePlay}
            title={isPlaying ? "Pause local transport (Space)" : "Play local transport (Space)"}
            className={`h-9 px-2.5 2xl:px-3.5 shrink-0 whitespace-nowrap rounded-lg font-medium text-sm flex items-center gap-1.5 transition cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 ${
              isPlaying
                ? "bg-emerald-500 hover:bg-emerald-400 text-zinc-950 shadow-md shadow-emerald-500/20"
                : "bg-sky-500 hover:bg-sky-400 text-zinc-950 shadow-md shadow-sky-500/20"
            }`}
          >
            {isPlaying ? (
              <>
                <Pause className="h-4 w-4 fill-current shrink-0" aria-hidden="true" />
                <span>Pause</span>
              </>
            ) : (
              <>
                <Play className="h-4 w-4 fill-current shrink-0" aria-hidden="true" />
                <span>Play</span>
              </>
            )}
          </button>

          {onToggleRecord && (
            <button
              type="button"
              onClick={onToggleRecord}
              disabled={!canRecord && !recordBusy}
              title={
                !canRecord
                  ? "Arm one of your subtracks to record (R)"
                  : isFreeJam
                    ? freeJamSegmentBars === "unbounded"
                      ? "FreeJam unbounded linear record: captures one continuous clip until Stop (up to 5:00 max) (R)"
                      : `FreeJam linear record: streams ${freeJamSegmentBars}-measure segments continuously up to 5:00 so collaborators can join in live (R)`
                    : recordMode === "continuous"
                      ? "Record into armed subtrack: starts on the next bar, one take per loop pass (R)"
                      : "Record into armed subtrack with 1-bar count-in (R)"
              }
              className={`h-9 px-2 2xl:px-3 shrink-0 whitespace-nowrap rounded-lg font-medium text-sm flex items-center gap-1.5 transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-400 ${
                recordBusy
                  ? "bg-rose-600 hover:bg-rose-500 text-white animate-pulse cursor-pointer shadow-md shadow-rose-600/30"
                  : canRecord
                    ? "border border-rose-500/50 bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 cursor-pointer"
                    : "border border-zinc-800 bg-zinc-900/60 text-zinc-600 cursor-not-allowed"
              }`}
            >
              <Circle className="h-3.5 w-3.5 fill-current shrink-0" aria-hidden="true" />
              <span>
                {recordStarting
                  ? "Starting…"
                  : countInBeat !== null
                  ? `Count ${countInBeat}/4`
                  : armedStartBeat !== null
                    ? `Armed ${armedLeft}`
                    : isRecording
                    ? "Stop Rec"
                    : "Record"}
              </span>
            </button>
          )}

          {/* Record mode: SyncLoop (Continuous vs Count-in) or FreeJam trailing live feed.
              Shared min-width keeps surrounding transport controls anchored when toggling modes. */}
          {isFreeJam ? (
            <div
              data-testid="freejam-stream-badge"
              title={
                freeJamSegmentBars === "unbounded"
                  ? "FreeJam Unbounded records one continuous clip published when you press Stop (auto-splits only before the 25 MB P2P audio ceiling). Select 1b–8b below for a measure-by-measure trailing live feed."
                  : `FreeJam trailing live feed: publishes each completed ${freeJamSegmentBars}-measure segment as you cross into the next measure so collaborators hear and see your jam fill in live (up to 5:00 max).`
              }
              className="flex items-center justify-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-1.5 h-9 min-w-[9.5rem] shrink-0 text-[11px] font-medium text-emerald-300 whitespace-nowrap"
            >
              <Radio className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                {freeJamSegmentBars === "unbounded"
                  ? "Unbounded (On Stop)"
                  : `${formatFreeJamSegmentLabel(freeJamSegmentBars)} Live Feed`}
              </span>
            </div>
          ) : (
            <div
              className="flex items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 h-9 min-w-[9.5rem] shrink-0"
              title="Continuous: keep looping, start on the next bar, one take per pass. Count-in: restart loop with a 1-bar count-in, record one pass. (Shift+R)"
            >
              {(["continuous", "countin"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  data-testid={`mode-${mode}`}
                  aria-pressed={recordMode === mode}
                  disabled={recordBusy}
                  onClick={() => setRecordMode(mode)}
                  className={`flex-1 px-2 py-1 rounded-md border text-[11px] font-medium whitespace-nowrap transition cursor-pointer disabled:cursor-not-allowed ${
                    recordMode === mode
                      ? "bg-rose-500/20 text-rose-300 border-rose-500/40"
                      : "border-transparent text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {mode === "continuous" ? "Continuous" : "Count-in"}
                </button>
              ))}
            </div>
          )}

          {/* Bar.Beat Readout */}
          <div className="px-2 2xl:px-2.5 h-9 shrink-0 rounded-lg border border-zinc-800 bg-zinc-900 flex items-center gap-1.5 font-mono">
            <span className="text-[10px] uppercase tracking-wider text-zinc-500">
              Pos
            </span>
            <span className="text-sm font-semibold text-sky-400 min-w-[2.4rem] text-right tabular-nums">
              {barBeatDisplay}
            </span>
          </div>

          {/* Compact icon-only Metronome Toggle with always-on 4-beat visual sync indicator */}
          <button
            type="button"
            data-testid="metronome-toggle"
            aria-label="Metronome"
            aria-pressed={metronomeEnabled}
            onClick={handleToggleMetronome}
            onKeyDown={(e) => {
              if (e.code === "Space") e.stopPropagation();
            }}
            title={
              metronomeEnabled
                ? "Metronome On — disable local click (visual beat stays active) (Shift+M)"
                : "Metronome Off — enable local click (muted — tracking beat visually) (Shift+M)"
            }
            className={`h-9 px-2 2xl:px-2.5 shrink-0 rounded-lg border text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400 ${
              metronomeEnabled
                ? "border-amber-500/60 bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 shadow-sm shadow-amber-500/10"
                : "border-zinc-700/90 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 hover:text-zinc-100"
            }`}
          >
            <MetronomeIcon
              enabled={metronomeEnabled}
              className={`h-4 w-4 shrink-0 ${
                metronomeEnabled ? "text-amber-300" : "text-zinc-400"
              }`}
            />
            {/* 4-beat visual pulse bar — tracks the sync-loop beat whether click is On or Off */}
            <span
              aria-hidden="true"
              data-testid="metronome-beat-indicator"
              data-active-beat={activeVisualBeat !== null ? activeVisualBeat + 1 : 0}
              className="inline-flex items-center gap-1 px-0.5"
            >
              {Array.from({ length: BEATS_PER_BAR }, (_, beatIdx) => {
                const isDownbeat = beatIdx === 0;
                const isActive = activeVisualBeat === beatIdx;
                const sizeClass = isDownbeat ? "h-3 w-1.5" : "h-2 w-1.5";
                const colorClass = isActive
                  ? metronomeEnabled
                    ? isDownbeat
                      ? "bg-amber-300 shadow-[0_0_8px_rgba(252,211,77,0.85)]"
                      : "bg-amber-400/95 shadow-[0_0_6px_rgba(251,191,36,0.65)]"
                    : isDownbeat
                      ? "bg-sky-300 shadow-[0_0_8px_rgba(125,211,252,0.9)]"
                      : "bg-sky-400/95 shadow-[0_0_6px_rgba(56,189,248,0.7)]"
                  : metronomeEnabled
                    ? isDownbeat
                      ? "bg-amber-500/35"
                      : "bg-amber-500/20"
                    : isDownbeat
                      ? "bg-zinc-600"
                      : "bg-zinc-700/90";
                return (
                  <span
                    key={beatIdx}
                    className={`rounded-full transition-colors duration-75 ${sizeClass} ${colorClass} ${
                      isActive ? "metronome-beat-active" : ""
                    }`}
                  />
                );
              })}
            </span>
            <span
              aria-hidden="true"
              className={`inline-flex items-center justify-center min-w-[1.85rem] rounded px-1 py-0.5 text-[10px] font-mono uppercase tracking-wider ${
                metronomeEnabled
                  ? "bg-amber-400/20 text-amber-200"
                  : "bg-zinc-800 text-zinc-400"
              }`}
            >
              {metronomeEnabled ? "On" : "Off"}
            </span>
          </button>
        </div>
      </div>

      {/* Row 2: Session Tempo, Mode & Loop/Clock (Left) + Workspace Tools (Right) */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 2xl:gap-2 min-w-0 max-w-full">
        {/* Session Timing & Mode Controls */}
        <div className="flex flex-wrap md:flex-nowrap md:shrink-0 items-center gap-1.5 2xl:gap-2 min-w-0 max-w-full">
          {/* BPM Control */}
          <div className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-1.5 2xl:px-2 h-9 shrink-0">
            <span className="text-[11px] uppercase tracking-wider text-zinc-500 font-semibold">
              BPM
            </span>
            <input
              type="range"
              min={MIN_BPM}
              max={MAX_BPM}
              value={bpm}
              onChange={(e) => onChangeBpm(Number(e.target.value))}
              className="w-12 2xl:w-20 accent-sky-400 cursor-pointer"
              aria-label="Tempo BPM"
            />
            <input
              type="number"
              min={MIN_BPM}
              max={MAX_BPM}
              value={bpm}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) onChangeBpm(v);
              }}
              aria-label="Tempo BPM value"
              className="w-11 bg-zinc-950 border border-zinc-800 rounded px-1 py-0.5 text-xs font-mono text-right text-zinc-100 tabular-nums"
            />
          </div>

          {/* Session Mode Switcher: SyncLoop (default) vs FreeJam (linear up to 5 min) */}
          <div
            role="group"
            aria-label="JamSync session mode"
            className="flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 h-9 shrink-0"
            title={
              recordBusy
                ? "Stop recording before switching session mode"
                : "Switch between SyncLoop (2–32 bar loop) and FreeJam (linear continuous jam up to 5:00)"
            }
          >
            <button
              type="button"
              data-testid="mode-syncloop-btn"
              aria-pressed={!isFreeJam}
              disabled={recordBusy}
              onClick={() => onChangeSessionMode("syncloop")}
              onKeyDown={(e) => {
                if (e.code === "Space") e.stopPropagation();
              }}
              className={`px-1.5 2xl:px-2 py-1 rounded-md border text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                !isFreeJam
                  ? "bg-sky-500/20 text-sky-300 border-sky-500/40"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Repeat className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>SyncLoop</span>
            </button>
            <button
              type="button"
              data-testid="mode-freejam-btn"
              aria-pressed={isFreeJam}
              disabled={recordBusy}
              onClick={() => onChangeSessionMode("freejam")}
              onKeyDown={(e) => {
                if (e.code === "Space") e.stopPropagation();
              }}
              className={`px-1.5 2xl:px-2 py-1 rounded-md border text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                isFreeJam
                  ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Radio className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>FreeJam</span>
            </button>
            <button
              type="button"
              data-testid="mode-help-btn"
              onClick={() => handleOpenModeHelp()}
              onKeyDown={(e) => {
                if (e.code === "Space") e.stopPropagation();
              }}
              aria-label={`How to use ${isFreeJam ? "FreeJam" : "SyncLoop"} and other JamSync modes`}
              title={`How to use ${isFreeJam ? "FreeJam" : "SyncLoop"} effectively (plus SyncLoop, FreeJam & IntervalJam guides)`}
              className="ml-0.5 px-1.5 py-1 rounded-md text-zinc-400 hover:text-sky-300 hover:bg-zinc-800/80 inline-flex items-center justify-center transition cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
            >
              <HelpCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </button>
          </div>

          {/* Loop Bars Selector (SyncLoop) or Elapsed Cap Readout (FreeJam) */}
          {isFreeJam ? (
            <div
              data-testid="freejam-clock"
              title="FreeJam linear session elapsed time (5:00 maximum cap to keep browser storage bounded)"
              className={`flex items-center gap-1.5 rounded-lg border px-2.5 h-9 shrink-0 whitespace-nowrap font-mono text-xs tabular-nums ${
                elapsedSeconds >= MAX_FREEJAM_SECONDS - 30
                  ? "border-amber-500/50 bg-amber-500/15 text-amber-300"
                  : "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
              }`}
            >
              <span className="font-semibold">{elapsedDisplay}</span>
              <span className="text-zinc-500">/</span>
              <span className="text-zinc-400">
                {formatElapsedClock(MAX_FREEJAM_SECONDS)}
              </span>
            </div>
          ) : (
            <div
              className="flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 h-9 shrink-0 max-w-full"
              title="Cycle loop length: 2, 4, 8, 16, or 32 bars (Shift+L)"
            >
              <span className="px-1 2xl:px-1.5 text-[10px] uppercase tracking-wider text-zinc-500 font-semibold">
                Loop
              </span>
              {ALLOWED_LOOP_BARS.map((bars) => (
                <button
                  key={bars}
                  type="button"
                  data-testid={`loop-bars-${bars}`}
                  aria-pressed={loopBars === bars}
                  disabled={recordBusy}
                  onClick={() => onChangeLoopBars(bars)}
                  className={`px-1 2xl:px-1.5 py-1 rounded-md border text-xs font-mono font-semibold whitespace-nowrap transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                    loopBars === bars
                      ? "bg-sky-500/20 text-sky-300 border-sky-500/40"
                      : "border-transparent text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {bars}b
                </button>
              ))}
              {onOpenAppendLoop && (
                <button
                  type="button"
                  data-testid="append-to-freejam-btn"
                  disabled={recordBusy}
                  onClick={onOpenAppendLoop}
                  onKeyDown={(e) => {
                    if (e.code === "Space") e.stopPropagation();
                  }}
                  title={
                    recordBusy
                      ? "Stop recording before appending this loop section to FreeJam"
                      : "Snapshot & chain this SyncLoop section (1×, 2×, or 4×) into a linear FreeJam song arrangement"
                  }
                  className="ml-1 px-1.5 py-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 text-[11px] font-semibold inline-flex items-center gap-1 whitespace-nowrap transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Layers className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>To FreeJam</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Workspace Tools: Latency, Snap, Synth, Bridge, Project, Export.
            Kept atomic on sm+ so Export never orphans onto a lone wrapped line. */}
        <div className="flex flex-wrap sm:flex-nowrap sm:shrink-0 items-center gap-1 2xl:gap-1.5 max-w-full">
          <LatencyPopover />

          {/* Snap Grid */}
          <button
            type="button"
            onClick={() => setSnapBeats(nextTimelineSnapBeats(snapBeats))}
            title="Cycle clip drag & resize snap grid: 1/4, 1/8, or 1/16 measure (Shift+G)"
            className="h-9 px-1.5 2xl:px-2 shrink-0 whitespace-nowrap rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-xs font-mono text-zinc-300 transition cursor-pointer"
          >
            Snap {snapBeatsToGridLabel(snapBeats)}
          </button>

          {/* Synth Keyboard Toggle */}
          <button
            type="button"
            aria-pressed={showSynthKeyboard}
            onClick={() => setShowSynthKeyboard(!showSynthKeyboard)}
            title="Toggle built-in PolySynth keyboard (Shift+K)"
            className={`h-9 px-1.5 2xl:px-2 shrink-0 whitespace-nowrap rounded-lg border text-xs font-medium flex items-center gap-1 2xl:gap-1.5 transition cursor-pointer ${
              showSynthKeyboard
                ? "border-violet-500/50 bg-violet-500/15 text-violet-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <Keyboard className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Synth</span>
          </button>

          {/* External VST / MIDI & Audio Loopback Bridge */}
          <button
            type="button"
            data-testid="external-bridge-btn"
            onClick={() => externalBridgeDialogRef.current?.showModal()}
            onKeyDown={(e) => {
              if (e.code === "Space") e.stopPropagation();
            }}
            title={
              bridgeActive
                ? bridge.midiOutputName
                  ? `External VST Bridge active · MIDI Out: ${bridge.midiOutputName}${bridge.localLiveSynthMuted ? " · Live PolySynth muted" : ""} (Shift+I)`
                  : `External VST Bridge active (Audio Loopback)${bridge.localLiveSynthMuted ? " · Live PolySynth muted" : ""} (Shift+I)`
                : "External VST / MIDI Output & Audio Loopback Bridge (Shift+I)"
            }
            className={`h-9 px-1.5 2xl:px-2 shrink-0 whitespace-nowrap rounded-lg border text-xs font-medium flex items-center gap-1 2xl:gap-1.5 transition cursor-pointer ${
              bridgeActive
                ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                : "border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-zinc-300"
            }`}
          >
            <Cable className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{bridgeActive ? "VST Live" : "Bridge"}</span>
          </button>

          {onOpenProjectTransfer && (
            <button
              type="button"
              data-testid="project-transfer-btn"
              onClick={onOpenProjectTransfer}
              onKeyDown={(e) => {
                if (e.code === "Space") e.stopPropagation();
              }}
              title="Export or import a portable .jamsync project backup (Shift+B)"
              className="h-9 px-1.5 2xl:px-2 shrink-0 whitespace-nowrap rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 text-xs font-medium flex items-center gap-1 2xl:gap-1.5 transition cursor-pointer"
            >
              <FileArchive className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Project</span>
            </button>
          )}

          {onOpenAudioExport && (
            <button
              type="button"
              data-testid="audio-export-btn"
              onClick={onOpenAudioExport}
              onKeyDown={(e) => {
                if (e.code === "Space") e.stopPropagation();
              }}
              title="Export Master Mix or all Track & Subtrack Stems as WAV or MP3 (Shift+E)"
              className="h-9 px-1.5 2xl:px-2 shrink-0 whitespace-nowrap rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 text-xs font-medium flex items-center gap-1 2xl:gap-1.5 transition cursor-pointer"
            >
              <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Export</span>
            </button>
          )}
        </div>
      </div>

      <VersionDialog dialogRef={versionDialogRef} />
      <HelpDialog
        dialogRef={helpDialogRef}
        shortcutsEnabled={userShortcutsEnabled}
        onToggleShortcutsEnabled={handleToggleShortcutsEnabled}
        activeSessionMode={sessionMode}
        onOpenModeHelp={handleOpenModeHelp}
      />
      <ModeHelpDialog
        dialogRef={modeHelpDialogRef}
        selectedMode={modeHelpTab}
        activeSessionMode={sessionMode}
        recordBusy={recordBusy}
        onSelectMode={setModeHelpTab}
        onSwitchSessionMode={onChangeSessionMode}
      />
      <ExternalBridgeDialog dialogRef={externalBridgeDialogRef} />
    </header>
  );
}
