import { useRef } from "react";
import { BEATS_PER_BAR, type Clip, type Subtrack } from "@jamsync/shared";
import { CircleDot, Mic, Piano, Sparkles } from "lucide-react";
import { useLocalStore } from "../store/useLocalStore";
import { ClipBlock, type RemoteDragInfo } from "./ClipBlock";
import { TakeSelector } from "./TakeSelector";
import { TRACK_HEADER_WIDTH_PX } from "./TimelineGrid";

interface SubtrackLaneProps {
  subtrack: Subtrack;
  clips: Clip[];
  color: string;
  loopBars: number;
  isOwner: boolean;
  isRemoteRecordingOnLane?: boolean;
  remoteDragsByClipId?: Record<string, RemoteDragInfo>;
  onDragPreview?: (clipId: string, previewStartBeat: number | null) => void;
  onCommitMoveClip?: (clipId: string, newStartBeat: number) => void;
  onDeleteClip?: (clipId: string) => void;
  onToggleMuteClip?: (clipId: string, muted: boolean) => void;
  onSetClipsMuted?: (changes: Record<string, boolean>) => void;
  onAddSampleMidiClip?: (subtrackId: string) => void;
}

export function SubtrackLane({
  subtrack,
  clips,
  color,
  loopBars,
  isOwner,
  isRemoteRecordingOnLane = false,
  remoteDragsByClipId = {},
  onDragPreview,
  onCommitMoveClip,
  onDeleteClip,
  onToggleMuteClip,
  onSetClipsMuted,
  onAddSampleMidiClip,
}: SubtrackLaneProps) {
  const laneRef = useRef<HTMLDivElement | null>(null);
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

  const isArmed = isOwner && armedSubtrackId === subtrack.id;
  const isActivelyRecording =
    (isArmed && (isRecording || countInBeat !== null)) ||
    isRemoteRecordingOnLane;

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
    if (!isOwner) return;
    if (recordStarting || isRecording || countInBeat !== null || armedStartBeat !== null)
      return;
    setArmedSubtrackId(isArmed ? null : subtrack.id);
  };

  return (
    <div
      data-testid="subtrack-lane"
      data-subtrack-muted={isSubtrackMuted ? "true" : "false"}
      style={{ minHeight: laneMinHeight }}
      className="flex border-t border-zinc-800/60 bg-zinc-950/60 hover:bg-zinc-900/30 transition-colors"
    >
      {/* Subtrack Left Header */}
      <div
        style={{ width: TRACK_HEADER_WIDTH_PX }}
        className="shrink-0 border-r border-zinc-800 pl-4 pr-2.5 py-1.5 flex items-center justify-between gap-2 bg-zinc-900/35"
      >
        <div
          className={`flex items-center gap-2 min-w-0 transition-opacity ${
            isSubtrackMuted ? "opacity-55" : ""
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
          <div className="min-w-0">
            <div className="text-xs font-medium text-zinc-200 truncate">
              {subtrack.name}
            </div>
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
              className="relative mx-1.5 inline-flex h-2 w-2 shrink-0 items-center justify-center"
              aria-hidden="true"
            >
              <span className="absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75 animate-ping" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-500" />
            </span>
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
            laneRef={laneRef}
            remoteDrag={remoteDragsByClipId[clip.id] ?? null}
            onDragPreview={onDragPreview}
            onCommitMove={onCommitMoveClip}
            onDelete={onDeleteClip}
            onToggleMute={onToggleMuteClip}
          />
        ))}
      </div>
    </div>
  );
}
