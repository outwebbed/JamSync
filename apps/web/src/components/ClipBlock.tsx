import {
  useEffect,
  useSyncExternalStore,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import {
  AudioWaveform,
  GripVertical,
  Loader2,
  Music,
  VolumeX,
} from "lucide-react";
import {
  clampClipStartBeat,
  formatBarBeat,
  isClipMutedByPartnerMode,
  totalLoopBeats,
  type Clip,
  type MidiQuantizeGrid,
} from "@jamsync/shared";
import { clipAudio } from "../audio/clipAudio";
import { resolveClipPlaybackBadge } from "../audio/clipDecodeStatus";
import { audioEngine } from "../audio/engine";
import { useLocalStore } from "../store/useLocalStore";
import { QuantizePopover } from "./QuantizePopover";

export interface RemoteDragInfo {
  previewStartBeat: number;
  userName: string;
  color: string;
}

interface ClipBlockProps {
  clip: Clip;
  color: string;
  loopBars: number;
  isOwner: boolean;
  isSubtrackMuted?: boolean;
  isMutedBySubtrackSolo?: boolean;
  laneRef: RefObject<HTMLDivElement | null>;
  remoteDrag?: RemoteDragInfo | null;
  onDragPreview?: (clipId: string, previewStartBeat: number | null) => void;
  onCommitMove?: (clipId: string, newStartBeat: number) => void;
  onQuantize?: (
    clipId: string,
    grid: MidiQuantizeGrid | null,
    swingPct?: number
  ) => void;
  onRename?: (clipId: string, name: string) => void;
  onDelete?: (clipId: string) => void;
  onToggleMute?: (clipId: string, muted: boolean) => void;
  /** Muted clips shrink to a strip; overlapping ones stack upward by slot. */
  muteSlot?: number;
}

const MIDI_PITCH_ORDER = [
  "C",
  "C#",
  "D",
  "D#",
  "E",
  "F",
  "F#",
  "G",
  "G#",
  "A",
  "A#",
  "B",
];

function noteToMidiNumber(note: string): number {
  const match = /^([A-G]#?)(-?\d+)$/.exec(note);
  if (!match) return 60;
  const idx = MIDI_PITCH_ORDER.indexOf(match[1] ?? "C");
  const octave = Number(match[2] ?? 4);
  return (octave + 1) * 12 + Math.max(0, idx);
}

function computeClipPitchBounds(notes: Array<{ note: string }>): {
  low: number;
  high: number;
} {
  if (notes.length === 0) return { low: 58, high: 74 };
  let minMidi = Infinity;
  let maxMidi = -Infinity;
  for (const n of notes) {
    const num = noteToMidiNumber(n.note);
    if (num < minMidi) minMidi = num;
    if (num > maxMidi) maxMidi = num;
  }
  const span = Math.max(12, maxMidi - minMidi + 2);
  const center = (minMidi + maxMidi) / 2;
  return {
    low: center - span / 2,
    high: center + span / 2,
  };
}

function noteToNormalizedY(
  note: string,
  bounds: { low: number; high: number }
): number {
  const midiNum = noteToMidiNumber(note);
  const ratio = (midiNum - bounds.low) / Math.max(1, bounds.high - bounds.low);
  return 1 - Math.min(1, Math.max(0, ratio));
}

function WaveformCanvas({
  peaks,
  color,
}: {
  peaks: number[];
  color: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const dpr = window.devicePixelRatio || 1;
      const width = Math.floor(rect.width);
      const height = Math.floor(rect.height);

      if (
        canvas.width !== Math.floor(width * dpr) ||
        canvas.height !== Math.floor(height * dpr)
      ) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const midY = height / 2;

      ctx.strokeStyle = `${color}44`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(width, midY);
      ctx.stroke();

      if (peaks.length === 0) {
        ctx.restore();
        return;
      }

      const barCount = peaks.length;
      const step = width / barCount;
      const barWidth = Math.max(1.2, step * 0.68);

      ctx.fillStyle = color;
      ctx.globalAlpha = 0.9;

      for (let i = 0; i < barCount; i++) {
        const amp = Math.min(1, Math.max(0.04, peaks[i] ?? 0));
        const barHalfHeight = Math.max(1.5, amp * (height * 0.44));
        const x = i * step + (step - barWidth) / 2;
        ctx.fillRect(x, midY - barHalfHeight, barWidth, barHalfHeight * 2);
      }

      ctx.restore();
    };

    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [peaks, color]);

  return <canvas ref={canvasRef} className="w-full h-full block" />;
}

export function ClipBlock({
  clip,
  color,
  loopBars,
  isOwner,
  isSubtrackMuted = false,
  isMutedBySubtrackSolo = false,
  laneRef,
  remoteDrag = null,
  onDragPreview,
  onCommitMove,
  onQuantize,
  onRename,
  onDelete,
  onToggleMute,
  muteSlot = 0,
}: ClipBlockProps) {
  const isPlaying = useLocalStore((s) => s.isPlaying);
  const isPendingNextLoop = useLocalStore(
    (s) => Boolean(s.pendingNextLoopIds[clip.id])
  );
  const snapBeats = useLocalStore((s) => s.snapBeats);
  const partnerMuteMode = useLocalStore((s) => s.partnerMuteMode);
  const partnerMuteBaselineClipIds = useLocalStore(
    (s) => s.partnerMuteBaselineClipIds
  );
  const isMutedByPartner =
    !isOwner &&
    isClipMutedByPartnerMode(
      clip,
      "__local_partner_check__",
      partnerMuteMode,
      partnerMuteBaselineClipIds
    );
  const isLocallyMuted =
    isMutedByPartner || isSubtrackMuted || isMutedBySubtrackSolo;
  const localMuteTitle =
    isMutedByPartner && (isSubtrackMuted || isMutedBySubtrackSolo)
      ? "Muted by your local partner mute and subtrack mixer settings"
      : isSubtrackMuted
        ? "Muted by your local subtrack mute"
        : isMutedBySubtrackSolo
          ? "Muted because another subtrack is locally soloed"
          : "Muted by your local partner mute setting";
  const audioStatus = useSyncExternalStore(clipAudio.subscribe, () =>
    clipAudio.status(clip)
  );
  const decodeState = useSyncExternalStore(
    audioEngine.subscribeDecodeState,
    () => audioEngine.getClipDecodeState(clip)
  );

  const [localDragStartBeat, setLocalDragStartBeat] = useState<number | null>(
    null
  );
  const clipDisplayName =
    clip.name ?? (clip.type === "midi" ? "MIDI Take" : "Audio Take");
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(clipDisplayName);
  const [menuOpen, setMenuOpen] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const cancelRenameRef = useRef(false);
  /** Sticky across all clicks in a double-click sequence; reset only on a fresh click (`mousedown` detail <= 1). */
  const sequenceDraggedRef = useRef(false);

  useEffect(() => {
    if (!editingName) setDraftName(clipDisplayName);
  }, [clipDisplayName, editingName]);

  useEffect(() => {
    if (editingName) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [editingName]);

  const startRename = () => {
    if (!isOwner || !onRename) return;
    setMenuOpen(false);
    cancelRenameRef.current = false;
    setDraftName(clipDisplayName);
    setEditingName(true);
  };

  const commitRename = () => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      return;
    }
    const clean = draftName.trim();
    setEditingName(false);
    if (clean.length > 0 && clean !== clipDisplayName) {
      onRename?.(clip.id, clean);
    } else {
      setDraftName(clipDisplayName);
    }
  };

  const cancelRename = () => {
    cancelRenameRef.current = true;
    setEditingName(false);
    setDraftName(clipDisplayName);
  };

  const dragOriginRef = useRef<{
    pointerId: number;
    startClientX: number;
    initialStartBeat: number;
    laneWidth: number;
    lastPreview: number;
    moved: boolean;
  } | null>(null);

  const canQuantizeClip =
    clip.type === "midi" &&
    (clip.midiNotes?.length ?? 0) > 0 &&
    Boolean(onQuantize);
  const hasActionsMenu =
    isOwner &&
    !editingName &&
    Boolean(canQuantizeClip || onRename || onToggleMute || onDelete);

  const totalBeats = totalLoopBeats(loopBars);
  const widthPct = Math.min(
    100,
    Math.max(2, (clip.durationBeats / totalBeats) * 100)
  );

  const activePreviewBeat =
    localDragStartBeat !== null
      ? localDragStartBeat
      : remoteDrag !== null
        ? remoteDrag.previewStartBeat
        : null;

  const isBeingDragged = activePreviewBeat !== null;
  const audioPlaybackBadge = resolveClipPlaybackBadge({
    clipType: clip.type,
    muted: Boolean(clip.muted),
    isLocallyMuted,
    isPlaying,
    clipAudioStatus: audioStatus,
    decodeState,
    isPendingNextLoop: isPendingNextLoop && !isBeingDragged,
  });
  const displayStartBeat = activePreviewBeat ?? clip.startBeat;

  const committedLeftPct = (clip.startBeat / totalBeats) * 100;
  const displayLeftPct = (displayStartBeat / totalBeats) * 100;

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!isOwner || e.button !== 0 || editingName) return;
    // Ignore clicks on action buttons or inline rename inputs inside the clip header
    if ((e.target as HTMLElement).closest("button, input")) return;

    const laneEl = laneRef.current;
    if (!laneEl) return;
    const laneRect = laneEl.getBoundingClientRect();
    if (laneRect.width <= 0) return;

    e.currentTarget.setPointerCapture(e.pointerId);
    dragOriginRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      initialStartBeat: clip.startBeat,
      laneWidth: laneRect.width,
      lastPreview: clip.startBeat,
      moved: false,
    };
    setLocalDragStartBeat(clip.startBeat);
    onDragPreview?.(clip.id, clip.startBeat);
  };

  const handleMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if (e.button === 0 && e.detail <= 1) {
      sequenceDraggedRef.current = false;
    }
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;

    const dx = e.clientX - origin.startClientX;
    if (Math.abs(dx) > 4) {
      origin.moved = true;
      sequenceDraggedRef.current = true;
    }
    const deltaBeats = (dx / origin.laneWidth) * totalBeats;
    const candidate = clampClipStartBeat(
      origin.initialStartBeat + deltaBeats,
      clip.durationBeats,
      loopBars,
      snapBeats
    );

    if (candidate !== origin.lastPreview) {
      origin.moved = true;
      sequenceDraggedRef.current = true;
      origin.lastPreview = candidate;
      setLocalDragStartBeat(candidate);
      onDragPreview?.(clip.id, candidate);
    }
  };

  const finishDrag = (e: PointerEvent<HTMLDivElement>, commit: boolean) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;

    dragOriginRef.current = null;
    if (origin.moved) {
      sequenceDraggedRef.current = true;
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const finalBeat = origin.lastPreview;
    setLocalDragStartBeat(null);
    onDragPreview?.(clip.id, null);

    // Invariant 2: only commit to Y.Doc & reschedule audio on pointerup!
    if (commit && finalBeat !== clip.startBeat) {
      sequenceDraggedRef.current = true;
      onCommitMove?.(clip.id, finalBeat);
    }
  };

  const handleDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!hasActionsMenu || sequenceDraggedRef.current) return;
    if ((e.target as HTMLElement).closest("button, input")) return;
    e.stopPropagation();
    setMenuOpen(true);
  };

  return (
    <>
      {/* Dashed ghost outline at the old committed position while dragging */}
      {isBeingDragged && (
        <div
          style={{
            left: `${committedLeftPct}%`,
            width: `${Math.min(100 - committedLeftPct, widthPct)}%`,
            borderColor: `${color}aa`,
          }}
          className="pointer-events-none absolute top-1 bottom-1 rounded-md border-2 border-dashed bg-zinc-900/40 flex items-end justify-start p-1 z-0"
        >
          <span className="text-[10px] font-mono text-zinc-400 bg-zinc-950/85 px-1.5 py-0.5 rounded">
            {isPlaying && !clip.muted && !isLocallyMuted ? "Playing" : "Was"} @{" "}
            {formatBarBeat(clip.startBeat)}
          </span>
        </div>
      )}

      {/* Active (or previewed) Clip Block */}
      <div
        onMouseDown={handleMouseDown}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishDrag(e, true)}
        onPointerCancel={(e) => finishDrag(e, false)}
        onDoubleClick={handleDoubleClick}
        title={
          hasActionsMenu
            ? canQuantizeClip
              ? "Drag to move · Double-click for clip settings & quantize"
              : "Drag to move · Double-click for clip settings"
            : undefined
        }
        data-clip-id={clip.id}
        data-start-beat={clip.startBeat}
        data-duration-beats={clip.durationBeats}
        data-audio={audioStatus}
        data-decode-phase={decodeState?.phase ?? "idle"}
        data-decode-progress={decodeState?.progress ?? 0}
        data-audio-hash={clip.audioHash}
        data-muted={clip.muted ? "true" : "false"}
        data-quantize-grid={clip.quantizeGrid ?? "off"}
        data-quantize-swing={clip.quantizeSwing ?? 0}
        style={{
          left: `${displayLeftPct}%`,
          width: `${Math.min(100 - displayLeftPct, widthPct)}%`,
          ...(clip.muted
            ? { top: "auto", bottom: 2 + muteSlot * 17, height: 16 }
            : {}),
          borderColor: color,
          backgroundColor: `${color}22`,
        }}
        className={`group absolute ${clip.muted ? "" : "top-1 bottom-1"} rounded-md border select-none transition-shadow ${
          isOwner ? "cursor-grab active:cursor-grabbing" : "cursor-default"
        } ${
          isBeingDragged
            ? "z-20 shadow-xl ring-2 ring-white/40 opacity-95"
            : clip.muted
              ? `z-30 ${isLocallyMuted ? "opacity-45 grayscale-[35%]" : "opacity-60"}`
              : isLocallyMuted
                ? "z-10 hover:z-20 focus-within:z-20 opacity-45 grayscale-[35%]"
                : "z-10 hover:z-20 focus-within:z-20"
        } ${
          isPendingNextLoop && !isBeingDragged
            ? "animate-pending-loop border-amber-400"
            : ""
        }`}
      >
        {/* Clipped visual surface (header + waveform/MIDI notes) */}
        <div className="relative w-full h-full overflow-hidden rounded-[5px]">
          {/* Top header strip */}
          <div
            style={{ backgroundColor: `${color}38` }}
            className={`${clip.muted ? "h-full" : "h-5"} px-1.5 ${
              hasActionsMenu ? "pr-6" : ""
            } flex items-center justify-between gap-1 text-[10px] font-medium text-zinc-100`}
          >
            <span className="inline-flex items-center gap-1 min-w-0 flex-1">
              {isOwner && (
                <GripVertical className="h-2.5 w-2.5 opacity-60 shrink-0" />
              )}
              {clip.type === "midi" ? (
                <Music className="h-2.5 w-2.5 shrink-0" />
              ) : (
                <AudioWaveform className="h-2.5 w-2.5 shrink-0" />
              )}
              {editingName ? (
                <input
                  ref={renameInputRef}
                  type="text"
                  maxLength={48}
                  value={draftName}
                  aria-label={`Rename clip ${clipDisplayName}`}
                  data-testid="clip-rename-input"
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => e.stopPropagation()}
                  onChange={(e) => setDraftName(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitRename();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      cancelRename();
                    }
                  }}
                  className={`w-full min-w-[60px] rounded bg-zinc-950/90 border border-sky-400/80 px-1 py-0 text-[10px] leading-none font-medium text-zinc-100 focus:outline-none ${
                    clip.muted ? "h-3" : ""
                  }`}
                />
              ) : (
                <span
                  onPointerDown={(e) => {
                    if (isOwner && onRename) e.stopPropagation();
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    startRename();
                  }}
                  title={
                    isOwner && onRename
                      ? `${clipDisplayName} (double-click to rename)`
                      : clipDisplayName
                  }
                  className={`truncate ${isOwner && onRename ? "cursor-text" : ""}`}
                >
                  {clipDisplayName}
                </span>
              )}
              {!editingName && audioPlaybackBadge && (
                <span
                  data-testid="clip-audio-status"
                  data-status-kind={audioPlaybackBadge.kind}
                  title={audioPlaybackBadge.title}
                  className={`inline-flex items-center gap-1 px-1.5 py-0 rounded-full text-[9px] font-semibold leading-[14px] shrink-0 whitespace-nowrap tabular-nums ${
                    audioPlaybackBadge.kind === "loading" ||
                    audioPlaybackBadge.kind === "decoding"
                      ? "bg-sky-500/25 border border-sky-400/50 text-sky-100"
                      : audioPlaybackBadge.kind === "fetching"
                        ? "bg-zinc-950/80 border border-zinc-600/60 text-zinc-200 animate-pulse"
                        : audioPlaybackBadge.kind === "next-loop"
                          ? "bg-amber-400/90 text-zinc-950 font-bold uppercase tracking-tight"
                          : audioPlaybackBadge.kind === "live"
                            ? "bg-emerald-500/25 border border-emerald-400/50 text-emerald-100"
                            : audioPlaybackBadge.kind === "ready"
                              ? "bg-emerald-500/15 border border-emerald-400/35 text-emerald-200"
                              : "bg-rose-500/25 border border-rose-400/50 text-rose-100"
                  }`}
                >
                  {(audioPlaybackBadge.kind === "loading" ||
                    audioPlaybackBadge.kind === "decoding" ||
                    audioPlaybackBadge.kind === "fetching") && (
                    <Loader2
                      className="h-2.5 w-2.5 animate-spin shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  {audioPlaybackBadge.kind === "live" && (
                    <span
                      className="h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  <span>{audioPlaybackBadge.label}</span>
                  {(audioPlaybackBadge.kind === "loading" ||
                    audioPlaybackBadge.kind === "decoding") &&
                    audioPlaybackBadge.progress !== undefined && (
                      <span
                        aria-hidden="true"
                        className="w-7 h-1 rounded-full bg-zinc-950/70 overflow-hidden shrink-0"
                      >
                        <span
                          style={{ width: `${audioPlaybackBadge.progress}%` }}
                          className="block h-full bg-sky-300 transition-[width] duration-75"
                        />
                      </span>
                    )}
                </span>
              )}
            </span>

            <div className="flex items-center gap-1 shrink-0">
              {localDragStartBeat !== null && (
                <span className="px-1 rounded bg-sky-400 text-zinc-950 font-mono font-bold text-[9px]">
                  → {formatBarBeat(localDragStartBeat)}
                </span>
              )}
              {localDragStartBeat === null && remoteDrag && (
                <span className="px-1 rounded bg-zinc-950/80 text-zinc-100 font-mono text-[9px]">
                  {remoteDrag.userName} → {formatBarBeat(remoteDrag.previewStartBeat)}
                </span>
              )}
              {isLocallyMuted && (
                <span
                  title={localMuteTitle}
                  className="inline-flex items-center gap-0.5 px-1 rounded bg-zinc-950/85 text-amber-300 font-semibold text-[9px] uppercase tracking-tight"
                >
                  <VolumeX className="h-2.5 w-2.5" />
                  <span>Muted</span>
                </span>
              )}
              {clip.type === "midi" && isPendingNextLoop && !isBeingDragged && (
                <span className="px-1 rounded bg-amber-400/90 text-zinc-950 font-bold text-[9px] uppercase tracking-tight">
                  Next loop
                </span>
              )}
              {clip.type === "midi" && clip.quantizeGrid && (
                <span
                  data-testid="clip-quantize-badge"
                  title={`Quantized to ${clip.quantizeGrid}${clip.quantizeSwing ? ` · ${clip.quantizeSwing}% swing` : ""}`}
                  className="px-1 rounded bg-zinc-950/75 border border-sky-400/30 text-sky-300 font-mono text-[9px]"
                >
                  {clip.quantizeGrid}
                  {clip.quantizeSwing ? ` ~${clip.quantizeSwing}%` : ""}
                </span>
              )}
            </div>
          </div>

          {/* Body: HTML5 Canvas Waveform or MIDI piano-roll notes */}
          <div className="relative w-full h-[calc(100%-20px)]">
            {clip.type === "audio" && (
              <WaveformCanvas peaks={clip.peaks ?? []} color={color} />
            )}

            {clip.type === "midi" &&
              clip.midiNotes &&
              clip.midiNotes.length > 0 && (() => {
                const pitchBounds = computeClipPitchBounds(clip.midiNotes);
                return (
                  <div className="absolute inset-1">
                    {clip.midiNotes.map((n, idx) => {
                      const xPct =
                        (n.timeBeat / Math.max(0.25, clip.durationBeats)) * 100;
                      const wPct = Math.max(
                        2,
                        (n.durationBeats / Math.max(0.25, clip.durationBeats)) * 100
                      );
                      const yPct = noteToNormalizedY(n.note, pitchBounds) * 82;
                      return (
                        <div
                          key={`${n.note}-${idx}`}
                          style={{
                            left: `${Math.min(98, xPct)}%`,
                            width: `${Math.min(100 - xPct, wPct)}%`,
                            top: `${yPct}%`,
                            backgroundColor: color,
                          }}
                          className="absolute h-1.5 rounded-xs opacity-90"
                        />
                      );
                    })}
                  </div>
                );
              })()}
          </div>
        </div>

        {/* Always-reachable owner clip menu trigger rendered outside the clipped header */}
        {hasActionsMenu && (
          <QuantizePopover
            clipId={clip.id}
            clipName={clipDisplayName}
            noteCount={clip.midiNotes?.length ?? 0}
            canQuantize={canQuantizeClip}
            activeGrid={clip.quantizeGrid}
            activeSwing={clip.quantizeSwing ?? 0}
            muted={Boolean(clip.muted)}
            compact={Boolean(clip.muted)}
            anchorLeft={displayLeftPct < 3 && widthPct < 6}
            open={menuOpen}
            onOpenChange={setMenuOpen}
            onQuantize={onQuantize}
            onRename={onRename ? startRename : undefined}
            onToggleMute={
              onToggleMute
                ? () => onToggleMute(clip.id, !clip.muted)
                : undefined
            }
            onDelete={onDelete ? () => onDelete(clip.id) : undefined}
          />
        )}
      </div>
    </>
  );
}
