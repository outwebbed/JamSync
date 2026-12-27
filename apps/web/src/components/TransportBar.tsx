import { useEffect, useRef, useState } from "react";
import {
  ALLOWED_LOOP_BARS,
  MAX_BPM,
  MIN_BPM,
  formatBarBeat,
  totalLoopBeats,
} from "@jamsync/shared";
import {
  Check,
  Circle,
  Copy,
  Download,
  FileArchive,
  Keyboard,
  Lock,
  LockOpen,
  Pause,
  Play,
  Square,
  Volume2,
  VolumeX,
} from "lucide-react";
import { audioEngine } from "../audio/engine";
import type { SyncStatus } from "../sync/yjsClient";
import { useLocalStore } from "../store/useLocalStore";
import { LatencyPopover } from "./LatencyPopover";
import { VersionDialog } from "./VersionDialog";

interface TransportBarProps {
  roomId: string;
  roomKey?: string;
  bpm: number;
  loopBars: number;
  syncStatus: SyncStatus;
  onChangeBpm: (bpm: number) => void;
  onChangeLoopBars: (bars: number) => void;
  onTogglePlay: () => void;
  onStop: () => void;
  onToggleRecord?: () => void;
  canRecord?: boolean;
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
  syncStatus,
  onChangeBpm,
  onChangeLoopBars,
  onTogglePlay,
  onStop,
  onToggleRecord,
  canRecord = false,
  onOpenProjectTransfer,
  onOpenAudioExport,
}: TransportBarProps) {
  const isPrivateRoom = roomKey.length > 0;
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
  const showSynthKeyboard = useLocalStore((s) => s.showSynthKeyboard);
  const setShowSynthKeyboard = useLocalStore((s) => s.setShowSynthKeyboard);

  const [barBeatDisplay, setBarBeatDisplay] = useState("1.1");
  const [copiedLink, setCopiedLink] = useState(false);
  const [armedLeft, setArmedLeft] = useState(0);
  const versionDialogRef = useRef<HTMLDialogElement>(null);
  const recordBusy =
    recordStarting || isRecording || countInBeat !== null || armedStartBeat !== null;

  // Armed countdown: whole beats left until the bar line recording starts on.
  useEffect(() => {
    if (armedStartBeat === null) return;
    const loopLen = totalLoopBeats(loopBars);
    let frameId = 0;
    const tick = () => {
      const left =
        (armedStartBeat - audioEngine.getCurrentBeat() + loopLen) % loopLen;
      setArmedLeft(Math.max(1, Math.ceil(left)));
      frameId = requestAnimationFrame(tick);
    };
    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [armedStartBeat, loopBars]);

  // Smooth rAF readout for Bar.Beat display
  useEffect(() => {
    let frameId = 0;
    let lastFormatted = "";
    const tick = () => {
      const formatted = formatBarBeat(audioEngine.getCurrentBeat());
      if (formatted !== lastFormatted) {
        lastFormatted = formatted;
        setBarBeatDisplay(formatted);
      }
      frameId = requestAnimationFrame(tick);
    };
    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, []);

  // Spacebar toggles local transport play/pause when not focused in an input
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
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
      e.preventDefault();
      onTogglePlay();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onTogglePlay]);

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

  return (
    <header className="sticky top-0 z-30 w-full max-w-full border-b border-zinc-800/90 bg-zinc-950/95 backdrop-blur px-3 sm:px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
      {/* Left: Brand & Room */}
      <div className="flex flex-wrap items-center gap-2 sm:gap-3 min-w-0 max-w-full">
        <button
          type="button"
          onClick={() => versionDialogRef.current?.showModal()}
          onKeyDown={(event) => {
            if (event.code === "Space") event.stopPropagation();
          }}
          title="View JamSync version info & changelog"
          className="flex items-center gap-2 rounded-lg px-1.5 py-1 -mx-1.5 -my-1 hover:bg-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/70 transition cursor-pointer text-left"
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

        <div className="hidden sm:block h-5 w-px bg-zinc-800" />

        <button
          type="button"
          onClick={handleCopyRoomLink}
          title={
            isPrivateRoom
              ? "Private room (E2E encrypted via #key) — click to copy full invite link"
              : "Open room (no #key) — anyone with this room name can join. Click to copy link"
          }
          className="inline-flex items-center gap-1.5 sm:gap-2 min-w-0 max-w-full rounded-md border border-zinc-800 bg-zinc-900 hover:bg-zinc-800/80 px-2.5 py-1 text-xs text-zinc-300 transition cursor-pointer"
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
          <span className="font-mono text-zinc-200 truncate max-w-[9.5rem] sm:max-w-none">{roomId}</span>
          <span className="text-zinc-500 whitespace-nowrap sr-only sm:not-sr-only sm:inline">{label}</span>
          {copiedLink ? (
            <span className="inline-flex items-center gap-1 text-emerald-400 font-medium whitespace-nowrap shrink-0">
              <Check className="h-3.5 w-3.5" />
              <span>{isPrivateRoom ? "Copied invite" : "Copied"}</span>
            </span>
          ) : (
            <Copy className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
          )}
        </button>
      </div>

      {/* Center: Local Transport Controls */}
      <div className="flex flex-wrap items-center gap-2 max-w-full">
        <button
          type="button"
          onClick={onStop}
          title="Stop & return to 1.1"
          className="h-9 w-9 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 flex items-center justify-center transition cursor-pointer"
        >
          <Square className="h-4 w-4 fill-current" />
        </button>

        <button
          type="button"
          onClick={onTogglePlay}
          title={isPlaying ? "Pause local transport (Space)" : "Play local transport (Space)"}
          className={`h-9 px-4 rounded-lg font-medium text-sm flex items-center gap-2 transition cursor-pointer ${
            isPlaying
              ? "bg-emerald-500 hover:bg-emerald-400 text-zinc-950 shadow-md shadow-emerald-500/20"
              : "bg-sky-500 hover:bg-sky-400 text-zinc-950 shadow-md shadow-sky-500/20"
          }`}
        >
          {isPlaying ? (
            <>
              <Pause className="h-4 w-4 fill-current" />
              <span>Pause</span>
            </>
          ) : (
            <>
              <Play className="h-4 w-4 fill-current" />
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
                ? "Arm one of your subtracks to record"
                : recordMode === "continuous"
                  ? "Record into armed subtrack: starts on the next bar, one take per loop pass"
                  : "Record into armed subtrack (1-bar count-in)"
            }
            className={`h-9 px-3.5 rounded-lg font-medium text-sm flex items-center gap-2 transition ${
              recordBusy
                ? "bg-rose-600 hover:bg-rose-500 text-white animate-pulse cursor-pointer shadow-md shadow-rose-600/30"
                : canRecord
                  ? "border border-rose-500/50 bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 cursor-pointer"
                  : "border border-zinc-800 bg-zinc-900/60 text-zinc-600 cursor-not-allowed"
            }`}
          >
            <Circle className="h-3.5 w-3.5 fill-current" />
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

        {/* Record mode: continuous (default) vs 1-bar count-in */}
        <div
          className="flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 h-9"
          title="Continuous: keep looping, start on the next bar, one take per pass. Count-in: restart loop with a 1-bar count-in, record one pass."
        >
          {(["continuous", "countin"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              data-testid={`mode-${mode}`}
              disabled={recordBusy}
              onClick={() => setRecordMode(mode)}
              className={`px-2 py-1 rounded-md text-[11px] font-medium whitespace-nowrap transition cursor-pointer disabled:cursor-not-allowed ${
                recordMode === mode
                  ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {mode === "continuous" ? "Continuous" : "Count-in"}
            </button>
          ))}
        </div>

        {/* Bar.Beat Readout */}
        <div className="px-3 h-9 rounded-lg border border-zinc-800 bg-zinc-900 flex items-center gap-2 font-mono">
          <span className="text-[10px] uppercase tracking-wider text-zinc-500">
            Pos
          </span>
          <span className="text-sm font-semibold text-sky-400 w-8 text-right tabular-nums">
            {barBeatDisplay}
          </span>
        </div>
      </div>

      {/* Right: BPM, Loop Bars, Metronome, Grid Snap, Keyboard */}
      <div className="flex flex-wrap items-center gap-2 sm:gap-2.5 max-w-full">
        {/* BPM Control */}
        <div className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 h-9">
          <span className="text-[11px] uppercase tracking-wider text-zinc-500 font-semibold">
            BPM
          </span>
          <input
            type="range"
            min={MIN_BPM}
            max={MAX_BPM}
            value={bpm}
            onChange={(e) => onChangeBpm(Number(e.target.value))}
            className="w-20 accent-sky-400 cursor-pointer"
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
            className="w-12 bg-zinc-950 border border-zinc-800 rounded px-1.5 py-0.5 text-xs font-mono text-right text-zinc-100 tabular-nums"
          />
        </div>

        {/* Loop Bars Selector */}
        <div className="flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 h-9">
          <span className="px-2 text-[11px] uppercase tracking-wider text-zinc-500 font-semibold">
            Loop
          </span>
          {ALLOWED_LOOP_BARS.map((bars) => (
            <button
              key={bars}
              type="button"
              onClick={() => onChangeLoopBars(bars)}
              className={`px-2 py-1 rounded-md text-xs font-mono font-semibold transition cursor-pointer ${
                loopBars === bars
                  ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {bars}b
            </button>
          ))}
        </div>

        <LatencyPopover />

        {/* Snap Grid */}
        <button
          type="button"
          onClick={() => setSnapBeats(snapBeats === 0.5 ? 1 : 0.5)}
          title="Toggle clip drag snap grid (1/2 beat vs 1 beat)"
          className="h-9 px-2.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-xs font-mono text-zinc-300 transition cursor-pointer"
        >
          Snap {snapBeats === 0.5 ? "1/2" : "1"}b
        </button>

        {/* Metronome Toggle */}
        <button
          type="button"
          onClick={handleToggleMetronome}
          title="Toggle local metronome click"
          className={`h-9 px-2.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition cursor-pointer ${
            metronomeEnabled
              ? "border-amber-500/50 bg-amber-500/15 text-amber-300"
              : "border-zinc-800 bg-zinc-900 text-zinc-500 hover:text-zinc-300"
          }`}
        >
          {metronomeEnabled ? (
            <Volume2 className="h-3.5 w-3.5" />
          ) : (
            <VolumeX className="h-3.5 w-3.5" />
          )}
          <span>Click</span>
        </button>

        {/* Synth Keyboard Toggle */}
        <button
          type="button"
          onClick={() => setShowSynthKeyboard(!showSynthKeyboard)}
          title="Toggle built-in PolySynth keyboard (keys A–K)"
          className={`h-9 px-2.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition cursor-pointer ${
            showSynthKeyboard
              ? "border-violet-500/50 bg-violet-500/15 text-violet-300"
              : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <Keyboard className="h-3.5 w-3.5" />
          <span>Synth</span>
        </button>

        {onOpenProjectTransfer && (
          <button
            type="button"
            data-testid="project-transfer-btn"
            onClick={onOpenProjectTransfer}
            onKeyDown={(e) => {
              if (e.code === "Space") e.stopPropagation();
            }}
            title="Export or import a portable .jamsync project backup"
            className="h-9 px-2.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 text-xs font-medium flex items-center gap-1.5 transition cursor-pointer"
          >
            <FileArchive className="h-3.5 w-3.5" />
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
            title="Export Master Mix or all Track & Subtrack Stems as WAV or MP3"
            className="h-9 px-2.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 text-xs font-medium flex items-center gap-1.5 transition cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export</span>
          </button>
        )}
      </div>

      <VersionDialog dialogRef={versionDialogRef} />
    </header>
  );
}
