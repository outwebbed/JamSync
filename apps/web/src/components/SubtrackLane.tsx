import { useEffect, useRef, useState } from "react";
import {
  BEATS_PER_BAR,
  findMergeNextClip,
  type Clip,
  type ClipResizePatch,
  type MidiQuantizeGrid,
  type Subtrack,
} from "@jamsync/shared";
import {
  CircleDot,
  Loader2,
  Merge,
  Mic,
  Pencil,
  Piano,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useLocalStore } from "../store/useLocalStore";
import { ClipBlock, type RemoteDragInfo } from "./ClipBlock";
import {
  LiveRecordingBlock,
  type LiveRecordingOverlayInfo,
} from "./LiveRecordingBlock";
import { TakeSelector } from "./TakeSelector";
import { TRACK_HEADER_WIDTH_PX } from "./TimelineGrid";

interface SubtrackLaneProps {
  subtrack: Subtrack;
  clips: Clip[];
  color: string;
  loopBars: number;
  bpm: number;
  isOwner: boolean;
  canDeleteSubtrack?: boolean;
  isRemoteRecordingOnLane?: boolean;
  liveRecording?: LiveRecordingOverlayInfo | null;
  recentLiveClipIds?: Record<string, boolean>;
  remoteDragsByClipId?: Record<string, RemoteDragInfo>;
  onRenameSubtrack?: (subtrackId: string, name: string) => void;
  onDeleteSubtrack?: (subtrackId: string) => void;
  onDragPreview?: (
    clipId: string,
    previewStartBeat: number | null,
    previewDurationBeats?: number,
    previewSourceOffsetBeats?: number
  ) => void;
  onCommitMoveClip?: (clipId: string, newStartBeat: number) => void;
  onCommitResizeClip?: (clipId: string, patch: ClipResizePatch) => void;
  onQuantizeClip?: (
    clipId: string,
    grid: MidiQuantizeGrid | null,
    swingPct?: number
  ) => void;
  onRenameClip?: (clipId: string, name: string) => void;
  onDeleteClip?: (clipId: string) => void;
  onToggleMuteClip?: (clipId: string, muted: boolean) => void;
  onSetClipsMuted?: (changes: Record<string, boolean>) => void;
  onAddSampleMidiClip?: (subtrackId: string) => void;
  isMerging?: boolean;
  onSplitClip?: (clipId: string, splitBeat: number) => void;
  onMergeClips?: (clipIds: string[]) => void;
}

export function SubtrackLane({
  subtrack,
  clips,
  color,
  loopBars,
  bpm,
  isOwner,
  canDeleteSubtrack = false,
  isRemoteRecordingOnLane = false,
  liveRecording = null,
  recentLiveClipIds = {},
  remoteDragsByClipId = {},
  onRenameSubtrack,
  onDeleteSubtrack,
  onDragPreview,
  onCommitMoveClip,
  onCommitResizeClip,
  onQuantizeClip,
  onRenameClip,
  onDeleteClip,
  onToggleMuteClip,
  onSetClipsMuted,
  onAddSampleMidiClip,
  isMerging = false,
  onSplitClip,
  onMergeClips,
}: SubtrackLaneProps) {
  const laneRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const cancelRenameRef = useRef(false);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(subtrack.name);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [selectedClipIds, setSelectedClipIds] = useState<string[]>([]);
  const armedSubtrackId = useLocalStore((s) => s.armedSubtrackId);
  const setArmedSubtrackId = useLocalStore((s) => s.setArmedSubtrackId);
  const isRecording = useLocalStore((s) => s.isRecording);
  const countInBeat = useLocalStore((s) => s.countInBeat);
  const armedStartBeat = useLocalStore((s) => s.armedStartBeat);
  const recordStarting = useLocalStore((s) => s.recordStarting);
  const isSubtrackMuted = useLocalStore((s) =>
    Boolean(s.localSubtrackMutes[subtrack.id])
  );
  const setSubtrackMuted = useLocalStore((s) => s.setSubtrackMuted);
  const isSubtrackSoloed = useLocalStore((s) =>
    Boolean(s.localSubtrackSolos[subtrack.id])
  );
  const anySubtrackSoloed = useLocalStore(
    (s) => Object.keys(s.localSubtrackSolos).length > 0
  );
  const setSubtrackSoloed = useLocalStore((s) => s.setSubtrackSoloed);
  const isMutedByOtherSolo = anySubtrackSoloed && !isSubtrackSoloed;
  const recordingInputLevel = useLocalStore((s) => s.recordingInputLevel);
  const recordingInputClipped = useLocalStore((s) => s.recordingInputClipped);

  const isArmed = isOwner && armedSubtrackId === subtrack.id;
  const isBusyRecording =
    recordStarting || isRecording || countInBeat !== null || armedStartBeat !== null;
  const isActivelyRecording =
    (isArmed && (isRecording || countInBeat !== null)) ||
    isRemoteRecordingOnLane;

  useEffect(() => {
    if (!editingName) setDraftName(subtrack.name);
  }, [editingName, subtrack.name]);

  useEffect(() => {
    if (editingName) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [editingName]);

  useEffect(() => {
    if (!confirmingDelete) return;
    const timer = window.setTimeout(() => setConfirmingDelete(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmingDelete]);

  // Prune any selected clip IDs that were deleted, muted, or merged away.
  useEffect(() => {
    setSelectedClipIds((prev) => {
      if (prev.length === 0) return prev;
      const activeIds = new Set(clips.filter((c) => !c.muted).map((c) => c.id));
      const next = prev.filter((id) => activeIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [clips]);

  const handleToggleSelectClip = (clipId: string) => {
    setSelectedClipIds((prev) =>
      prev.includes(clipId)
        ? prev.filter((id) => id !== clipId)
        : [...prev, clipId]
    );
  };

  const activeLaneClips = clips.filter((c) => !c.muted);
  const mergeAllClipIds = activeLaneClips.map((c) => c.id);

  const startRename = () => {
    if (!isOwner || !onRenameSubtrack) return;
    cancelRenameRef.current = false;
    setConfirmingDelete(false);
    setDraftName(subtrack.name);
    setEditingName(true);
  };

  const commitRename = () => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      return;
    }
    const clean = draftName.trim();
    setEditingName(false);
    if (clean.length > 0 && clean !== subtrack.name) {
      onRenameSubtrack?.(subtrack.id, clean);
    } else {
      setDraftName(subtrack.name);
    }
  };

  const cancelRename = () => {
    cancelRenameRef.current = true;
    setEditingName(false);
    setDraftName(subtrack.name);
  };

  const handleDeleteClick = () => {
    if (!canDeleteSubtrack || !onDeleteSubtrack) return;
    if (isArmed && isBusyRecording) return;
    if (clips.length > 0 && !confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    setConfirmingDelete(false);
    onDeleteSubtrack(subtrack.id);
  };

  const bars = Array.from({ length: loopBars }, (_, i) => i);

  // Muted takes shrink to strips; each overlapping one gets its own row (lowest
  // free slot) and the lane grows to fit, so every unmute control stays reachable.
  const muteSlots: number[] = [];
  let maxSlot = -1;
  clips.forEach((clip, i) => {
    if (!clip.muted) {
      muteSlots[i] = 0;
      return;
    }
    const taken = new Set<number>();
    for (let j = 0; j < i; j++) {
      const o = clips[j];
      if (
        o &&
        o.muted &&
        o.startBeat < clip.startBeat + clip.durationBeats &&
        clip.startBeat < o.startBeat + o.durationBeats
      ) {
        taken.add(muteSlots[j] ?? 0);
      }
    }
    let slot = 0;
    while (taken.has(slot)) slot++;
    muteSlots[i] = slot;
    maxSlot = Math.max(maxSlot, slot);
  });
  const laneMinHeight = Math.max(64, (maxSlot + 1) * 17 + 34);

  const handleToggleArm = () => {
    if (!isOwner || isBusyRecording) return;
    setArmedSubtrackId(isArmed ? null : subtrack.id);
  };

  return (
    <div className="border-t border-zinc-800/60">
      {isOwner && selectedClipIds.length > 0 && onMergeClips && (
        <div
          data-testid="subtrack-selection-bar"
          className="flex items-center border-b border-emerald-500/25 bg-emerald-950/35 px-3 py-1 text-[11px]"
        >
          <div className="sticky left-3 inline-flex items-center gap-2">
            <span className="font-medium text-emerald-200">
              {selectedClipIds.length} segment
              {selectedClipIds.length === 1 ? "" : "s"} selected on{" "}
              <span className="text-zinc-100">{subtrack.name}</span>
            </span>
            {selectedClipIds.length >= 2 ? (
              <button
                type="button"
                data-testid="merge-selected-clips-btn"
                disabled={isMerging}
                onClick={() => {
                  const ids = [...selectedClipIds];
                  setSelectedClipIds([]);
                  onMergeClips(ids);
                }}
                onKeyDown={(e) => {
                  if (e.code === "Space") e.stopPropagation();
                }}
                className="inline-flex items-center gap-1 rounded-md bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 px-2.5 py-0.5 text-[11px] font-semibold text-zinc-950 transition cursor-pointer"
              >
                {isMerging ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Merge className="h-3 w-3" />
                )}
                <span>Merge {selectedClipIds.length} Segments</span>
              </button>
            ) : (
              <span className="text-zinc-400">
                Shift+Click another segment on this lane to merge
              </span>
            )}
            <button
              type="button"
              onClick={() => setSelectedClipIds([])}
              onKeyDown={(e) => {
                if (e.code === "Space") e.stopPropagation();
              }}
              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/70 transition cursor-pointer"
            >
              <X className="h-3 w-3" />
              <span>Clear</span>
            </button>
          </div>
        </div>
      )}
    <div
      data-testid="subtrack-lane"
      data-subtrack-muted={isSubtrackMuted ? "true" : "false"}
      data-subtrack-soloed={isSubtrackSoloed ? "true" : "false"}
      style={{ minHeight: laneMinHeight }}
      className="flex bg-zinc-950/60 hover:bg-zinc-900/30 transition-colors"
    >
      {/* Subtrack Left Header */}
      <div
        style={{ width: TRACK_HEADER_WIDTH_PX }}
        className="group/lane sticky left-0 z-[25] shrink-0 border-r border-zinc-800 pl-4 pr-2.5 py-1.5 flex items-center justify-between gap-1.5 bg-zinc-900"
      >
        <div
          className={`flex items-center gap-2 min-w-0 flex-1 transition-opacity ${
            isSubtrackMuted || isMutedByOtherSolo ? "opacity-55" : ""
          }`}
        >
          <span
            style={{ color }}
            className="h-6 w-6 rounded-md bg-zinc-900 border border-zinc-800 flex items-center justify-center shrink-0"
          >
            {subtrack.type === "audio" ? (
              <Mic className="h-3.5 w-3.5" />
            ) : (
              <Piano className="h-3.5 w-3.5" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            {editingName ? (
              <input
                ref={renameInputRef}
                type="text"
                maxLength={32}
                value={draftName}
                aria-label={`Rename subtrack ${subtrack.name}`}
                data-testid="subtrack-rename-input"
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
                className="w-full rounded border border-sky-500/70 bg-zinc-950 px-1.5 py-0.5 text-xs font-medium text-zinc-100 focus:outline-none"
              />
            ) : (
              <div className="flex items-center gap-1 min-w-0">
                <span
                  onDoubleClick={startRename}
                  title={
                    isOwner && onRenameSubtrack
                      ? `${subtrack.name} (double-click to rename)`
                      : subtrack.name
                  }
                  className={`text-xs font-medium text-zinc-200 truncate ${
                    isOwner && onRenameSubtrack ? "cursor-text" : ""
                  }`}
                >
                  {subtrack.name}
                </span>
                {isOwner && onRenameSubtrack && (
                  <button
                    type="button"
                    data-testid="subtrack-rename-btn"
                    onClick={startRename}
                    onKeyDown={(e) => {
                      if (e.code === "Space") e.stopPropagation();
                    }}
                    title={`Rename ${subtrack.name}`}
                    aria-label={`Rename ${subtrack.name}`}
                    className="opacity-0 group-hover/lane:opacity-100 focus-visible:opacity-100 p-0.5 rounded text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition cursor-pointer shrink-0"
                  >
                    <Pencil className="h-2.5 w-2.5" />
                  </button>
                )}
                {canDeleteSubtrack &&
                  onDeleteSubtrack &&
                  !(isArmed && isBusyRecording) && (
                    <button
                      type="button"
                      data-testid="subtrack-delete-btn"
                      onClick={handleDeleteClick}
                      onKeyDown={(e) => {
                        if (e.code === "Space") e.stopPropagation();
                        if (e.key === "Escape" && confirmingDelete) {
                          e.stopPropagation();
                          setConfirmingDelete(false);
                        }
                      }}
                      title={
                        confirmingDelete
                          ? `Confirm deleting ${subtrack.name} and its ${clips.length} clip${clips.length === 1 ? "" : "s"}`
                          : `Delete ${subtrack.name}`
                      }
                      aria-label={
                        confirmingDelete
                          ? `Confirm delete ${subtrack.name}`
                          : `Delete ${subtrack.name}`
                      }
                      className={`rounded transition cursor-pointer shrink-0 ${
                        confirmingDelete
                          ? "px-1 py-0.5 bg-rose-600 text-white text-[9px] font-bold uppercase tracking-tight"
                          : "opacity-0 group-hover/lane:opacity-100 focus-visible:opacity-100 p-0.5 text-zinc-500 hover:text-rose-300 hover:bg-zinc-800"
                      }`}
                    >
                      {confirmingDelete ? (
                        "Del?"
                      ) : (
                        <Trash2 className="h-2.5 w-2.5" />
                      )}
                    </button>
                  )}
              </div>
            )}
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">
              {subtrack.type} •{" "}
              {isOwner && clips.length > 0 && onSetClipsMuted && onDeleteClip ? (
                <TakeSelector
                  laneName={subtrack.name}
                  clips={clips}
                  onSetClipsMuted={onSetClipsMuted}
                  onDelete={onDeleteClip}
                />
              ) : (
                `${clips.length} clip${clips.length === 1 ? "" : "s"}`
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {isOwner &&
            subtrack.type === "midi" &&
            clips.length === 0 &&
            onAddSampleMidiClip && (
              <button
                type="button"
                onClick={() => onAddSampleMidiClip(subtrack.id)}
                title="Drop a 2-bar sample synth loop to test playback & dragging"
                className="px-1.5 py-1 rounded border border-violet-500/40 bg-violet-500/15 hover:bg-violet-500/25 text-violet-300 text-[10px] font-medium flex items-center gap-0.5 cursor-pointer"
              >
                <Sparkles className="h-2.5 w-2.5" />
                <span>Riff</span>
              </button>
            )}
          {isActivelyRecording && (
            <span
              className="relative mx-1 inline-flex h-2 w-2 shrink-0 items-center justify-center"
              aria-hidden="true"
            >
              <span className="absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75 animate-ping" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-500" />
            </span>
          )}
          {isOwner && subtrack.type === "audio" && isArmed && isRecording && (
            <div
              data-testid="lane-input-meter"
              title={
                recordingInputClipped
                  ? "Input clipping (>= 0 dBFS) — lower mic gain"
                  : `Live input level: ${Math.round(recordingInputLevel * 100)}%`
              }
              className="flex items-center gap-1 shrink-0"
            >
              <div className="w-8 h-1.5 rounded-full bg-zinc-900 border border-zinc-800 overflow-hidden">
                <div
                  style={{
                    width: `${Math.min(100, Math.max(6, recordingInputLevel * 100))}%`,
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
              {recordingInputClipped && (
                <span
                  data-testid="lane-clip-indicator"
                  className="px-1 rounded bg-rose-600 text-white text-[8px] font-bold uppercase tracking-tight"
                >
                  CLIP
                </span>
              )}
            </div>
          )}
          <button
            type="button"
            data-testid="subtrack-mute-btn"
            aria-pressed={isSubtrackMuted}
            aria-label={
              isSubtrackMuted
                ? `Unmute ${subtrack.name}`
                : `Mute ${subtrack.name}`
            }
            title={
              isSubtrackMuted
                ? `Unmute ${subtrack.name} (local mix)`
                : `Local Mute ${subtrack.name} (affects only your mix)`
            }
            onClick={() => setSubtrackMuted(subtrack.id, !isSubtrackMuted)}
            onKeyDown={(e) => {
              if (e.code === "Space") e.stopPropagation();
            }}
            className={`h-6 w-6 rounded text-[11px] font-bold transition cursor-pointer ${
              isSubtrackMuted
                ? "bg-amber-500 text-zinc-950"
                : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            M
          </button>
          <button
            type="button"
            data-testid="subtrack-solo-btn"
            aria-pressed={isSubtrackSoloed}
            aria-label={
              isSubtrackSoloed
                ? `Unsolo ${subtrack.name}`
                : `Solo ${subtrack.name}`
            }
            title={
              isSubtrackSoloed
                ? `Unsolo ${subtrack.name} (local mix)`
                : `Local Solo ${subtrack.name} (affects only your mix)`
            }
            onClick={() => setSubtrackSoloed(subtrack.id, !isSubtrackSoloed)}
            onKeyDown={(e) => {
              if (e.code === "Space") e.stopPropagation();
            }}
            className={`h-6 w-6 rounded text-[11px] font-bold transition cursor-pointer ${
              isSubtrackSoloed
                ? "bg-sky-400 text-zinc-950"
                : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            S
          </button>
          {isOwner && (
            <button
              type="button"
              onClick={handleToggleArm}
              title={
                isArmed
                  ? "Disarm subtrack"
                  : `Arm ${subtrack.name} for recording`
              }
              className={`px-2 py-1 rounded text-[10px] font-bold uppercase tracking-wider flex items-center gap-1 transition cursor-pointer ${
                isArmed
                  ? "bg-rose-600 text-white shadow-sm shadow-rose-600/40"
                  : "border border-zinc-700 bg-zinc-900 text-zinc-400 hover:text-zinc-100 hover:border-zinc-500"
              }`}
            >
              <CircleDot className="h-3 w-3" />
              <span>{isArmed ? "Armed" : "Arm"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Subtrack Timeline Lane */}
      <div
        ref={laneRef}
        className={`relative flex-1 overflow-hidden ${
          isActivelyRecording ? "bg-rose-950/20" : ""
        }`}
      >
        {/* Beat Grid Background */}
        <div className="absolute inset-0 flex pointer-events-none">
          {bars.map((barIdx) => (
            <div
              key={barIdx}
              className="flex-1 border-r border-zinc-800/70 flex"
            >
              {Array.from({ length: BEATS_PER_BAR }, (_, beatIdx) => (
                <div
                  key={beatIdx}
                  className={`flex-1 ${
                    beatIdx > 0 ? "border-l border-zinc-900/90" : ""
                  }`}
                />
              ))}
            </div>
          ))}
        </div>

        {/* Live growing FreeJam recording block (local or remote via Awareness) */}
        {liveRecording && (
          <LiveRecordingBlock
            info={liveRecording}
            subtrackType={subtrack.type}
            color={color}
            loopBars={loopBars}
            bpm={bpm}
          />
        )}

        {/* Clips */}
        {clips.map((clip, i) => (
          <ClipBlock
            key={clip.id}
            muteSlot={muteSlots[i] ?? 0}
            clip={clip}
            color={color}
            loopBars={loopBars}
            isOwner={isOwner}
            isSubtrackMuted={isSubtrackMuted}
            isMutedBySubtrackSolo={isMutedByOtherSolo}
            isSelected={selectedClipIds.includes(clip.id)}
            justArrived={Boolean(recentLiveClipIds[clip.id])}
            mergeNextClip={
              isOwner ? findMergeNextClip(clip, activeLaneClips) : null
            }
            mergeAllClipIds={isOwner ? mergeAllClipIds : []}
            isMerging={isMerging}
            laneRef={laneRef}
            remoteDrag={remoteDragsByClipId[clip.id] ?? null}
            onToggleSelect={isOwner ? handleToggleSelectClip : undefined}
            onSplitClip={isOwner ? onSplitClip : undefined}
            onMergeClips={isOwner ? onMergeClips : undefined}
            onDragPreview={onDragPreview}
            onCommitMove={onCommitMoveClip}
            onCommitResize={onCommitResizeClip}
            onQuantize={onQuantizeClip}
            onRename={onRenameClip}
            onDelete={onDeleteClip}
            onToggleMute={onToggleMuteClip}
          />
        ))}
      </div>
    </div>
    </div>
  );
}
