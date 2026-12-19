import { BEATS_PER_BAR, type Clip, type Subtrack } from "@jamsync/shared";
import { CircleDot, Mic, Piano } from "lucide-react";
import { useLocalStore } from "../store/useLocalStore";
import { ClipBlock } from "./ClipBlock";
import { TRACK_HEADER_WIDTH_PX } from "./TimelineGrid";

interface SubtrackLaneProps {
  subtrack: Subtrack;
  clips: Clip[];
  color: string;
  loopBars: number;
  isOwner: boolean;
  isRemoteRecordingOnLane?: boolean;
  onDeleteClip?: (clipId: string) => void;
}

export function SubtrackLane({
  subtrack,
  clips,
  color,
  loopBars,
  isOwner,
  isRemoteRecordingOnLane = false,
  onDeleteClip,
}: SubtrackLaneProps) {
  const armedSubtrackId = useLocalStore((s) => s.armedSubtrackId);
  const setArmedSubtrackId = useLocalStore((s) => s.setArmedSubtrackId);
  const isRecording = useLocalStore((s) => s.isRecording);
  const countInBeat = useLocalStore((s) => s.countInBeat);

  const isArmed = isOwner && armedSubtrackId === subtrack.id;
  const isActivelyRecording =
    (isArmed && (isRecording || countInBeat !== null)) ||
    isRemoteRecordingOnLane;

  const bars = Array.from({ length: loopBars }, (_, i) => i);

  const handleToggleArm = () => {
    if (!isOwner) return;
    if (isRecording || countInBeat !== null) return;
    setArmedSubtrackId(isArmed ? null : subtrack.id);
  };

  return (
    <div className="flex h-16 border-t border-zinc-800/60 bg-zinc-950/60 hover:bg-zinc-900/30 transition-colors">
      {/* Subtrack Left Header */}
      <div
        style={{ width: TRACK_HEADER_WIDTH_PX }}
        className="shrink-0 border-r border-zinc-800 pl-6 pr-3 py-1.5 flex items-center justify-between gap-2 bg-zinc-900/35"
      >
        <div className="flex items-center gap-2 min-w-0">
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
              {subtrack.type} • {clips.length} clip{clips.length === 1 ? "" : "s"}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {isActivelyRecording && (
            <span className="h-2 w-2 rounded-full bg-rose-500 animate-ping" />
          )}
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
        {clips.map((clip) => (
          <ClipBlock
            key={clip.id}
            clip={clip}
            color={color}
            loopBars={loopBars}
            isOwner={isOwner}
            onDelete={onDeleteClip}
          />
        ))}
      </div>
    </div>
  );
}
