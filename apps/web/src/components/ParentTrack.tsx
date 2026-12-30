import type {
  Clip,
  ClipResizePatch,
  ContributorTrack,
  MidiQuantizeGrid,
  Subtrack,
} from "@jamsync/shared";
import {
  ChevronDown,
  ChevronRight,
  Mic,
  Piano,
  Radio,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useLocalStore } from "../store/useLocalStore";
import type { RemoteDragInfo } from "./ClipBlock";
import { ContributorAvatar } from "./ContributorAvatar";
import type { LiveRecordingOverlayInfo } from "./LiveRecordingBlock";
import { SubtrackLane } from "./SubtrackLane";
import { TRACK_HEADER_WIDTH_PX } from "./TimelineGrid";

interface ParentTrackProps {
  track: ContributorTrack;
  subtracks: Subtrack[];
  clipsBySubtrack: Record<string, Clip[]>;
  loopBars: number;
  bpm: number;
  isOwner: boolean;
  isRecordingRemote?: boolean;
  remoteArmedSubtrackId?: string | null;
  remoteInputLevel?: number;
  liveRecordingsBySubtrack?: Record<string, LiveRecordingOverlayInfo>;
  recentLiveClipIds?: Record<string, boolean>;
  remoteDragsByClipId?: Record<string, RemoteDragInfo>;
  onToggleExpand: (trackId: string) => void;
  onAddSubtrack: (trackId: string, type: "audio" | "midi") => void;
  onRenameSubtrack?: (subtrackId: string, name: string) => void;
  onDeleteSubtrack?: (subtrackId: string) => void;
  onDragPreview?: (
    clipId: string,
    previewStartBeat: number | null,
    previewDurationBeats?: number,
    previewSourceOffsetBeats?: number
  ) => void;
  onCommitMoveClip: (clipId: string, newStartBeat: number) => void;
  onCommitResizeClip?: (clipId: string, patch: ClipResizePatch) => void;
  onQuantizeClip?: (
    clipId: string,
    grid: MidiQuantizeGrid | null,
    swingPct?: number
  ) => void;
  onRenameClip?: (clipId: string, name: string) => void;
  onDeleteClip: (clipId: string) => void;
  onToggleMuteClip?: (clipId: string, muted: boolean) => void;
  onSetClipsMuted?: (changes: Record<string, boolean>) => void;
  onAddSampleMidiClip?: (subtrackId: string) => void;
  isMerging?: boolean;
  onSplitClip?: (clipId: string, splitBeat: number) => void;
  onMergeClips?: (clipIds: string[]) => void;
}

export function ParentTrack({
  track,
  subtracks,
  clipsBySubtrack,
  loopBars,
  bpm,
  isOwner,
  isRecordingRemote = false,
  remoteArmedSubtrackId = null,
  remoteInputLevel = 0,
  liveRecordingsBySubtrack = {},
  recentLiveClipIds = {},
  remoteDragsByClipId = {},
  onToggleExpand,
  onAddSubtrack,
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
}: ParentTrackProps) {
  const localMixer = useLocalStore((s) => s.localMixerOverrides[track.id]);
  const setLocalMixerOverride = useLocalStore((s) => s.setLocalMixerOverride);
  const localSubtrackMutes = useLocalStore((s) => s.localSubtrackMutes);
  const localSubtrackSolos = useLocalStore((s) => s.localSubtrackSolos);
  const localIsRecording = useLocalStore((s) => s.isRecording);
  const localCountInBeat = useLocalStore((s) => s.countInBeat);
  const localInputLevel = useLocalStore((s) => s.recordingInputLevel);
  const localInputClipped = useLocalStore((s) => s.recordingInputClipped);
  const partnerMuteMode = useLocalStore((s) => s.partnerMuteMode);

  const volume = localMixer?.volume ?? track.volume;
  const muted = localMixer?.muted ?? track.muted;
  const solo = localMixer?.solo ?? track.solo;
  const isPartnerMuted = !isOwner && partnerMuteMode !== "off";
  const partnerMuteBadge =
    partnerMuteMode === "all"
      ? "All muted"
      : partnerMuteMode === "future"
        ? "New muted"
        : partnerMuteMode === "past"
          ? "Old muted"
          : null;

  const showRecordingBadge = (isOwner && localIsRecording) || isRecordingRemote;
  const activeLevel = isOwner ? localInputLevel : remoteInputLevel;
  const showInputClipped = isOwner && localIsRecording && localInputClipped;
  const meterBarColor = showInputClipped
    ? "bg-rose-500"
    : activeLevel >= 0.75
      ? "bg-amber-400"
      : "bg-emerald-400";

  const totalClips = subtracks.reduce(
    (sum, st) => sum + (clipsBySubtrack[st.id]?.length ?? 0),
    0
  );
  const mutedSubtrackCount = subtracks.reduce(
    (sum, st) => sum + (localSubtrackMutes[st.id] ? 1 : 0),
    0
  );
  const soloedSubtrackCount = subtracks.reduce(
    (sum, st) => sum + (localSubtrackSolos[st.id] ? 1 : 0),
    0
  );

  return (
    <section className="bg-zinc-950">
      {/* Parent Contributor Header Row */}
      <div className="flex min-h-16 bg-zinc-900/75">
        <div
          style={{
            width: TRACK_HEADER_WIDTH_PX,
            borderLeftColor: track.color,
          }}
          className="sticky left-0 z-[25] shrink-0 border-r border-zinc-800 border-l-4 bg-zinc-900 px-2.5 py-2 flex flex-col justify-center gap-1"
        >
          <div className="flex items-center justify-between gap-1.5">
            <button
              type="button"
              onClick={() => onToggleExpand(track.id)}
              className="flex items-center gap-1.5 min-w-0 text-left cursor-pointer group"
            >
              {track.isExpanded ? (
                <ChevronDown className="h-4 w-4 text-zinc-400 group-hover:text-zinc-200 shrink-0" />
              ) : (
                <ChevronRight className="h-4 w-4 text-zinc-400 group-hover:text-zinc-200 shrink-0" />
              )}
              <span
                style={{ backgroundColor: track.color }}
                className="h-2.5 w-2.5 rounded-full shrink-0"
              />
              <span className="text-sm font-semibold text-zinc-100 truncate">
                {track.name}
              </span>
              {isOwner && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 font-medium shrink-0">
                  You
                </span>
              )}
              <ContributorAvatar
                color={track.color}
                seed={track.id}
                isRecording={
                  showRecordingBadge || (isOwner && localCountInBeat !== null)
                }
              />
            </button>

            {/* Local Mute & Solo (Invariant 1: never hijacks other users) */}
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                data-testid="track-mute-btn"
                aria-pressed={muted}
                aria-label={muted ? `Unmute ${track.name}` : `Mute ${track.name}`}
                onClick={() =>
                  setLocalMixerOverride(track.id, { muted: !muted })
                }
                onKeyDown={(e) => {
                  if (e.code === "Space") e.stopPropagation();
                }}
                title="Local Mute (affects only your mix)"
                className={`h-6 w-6 rounded text-[11px] font-bold transition cursor-pointer ${
                  muted
                    ? "bg-amber-500 text-zinc-950"
                    : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                M
              </button>
              <button
                type="button"
                data-testid="track-solo-btn"
                aria-pressed={solo}
                aria-label={solo ? `Unsolo ${track.name}` : `Solo ${track.name}`}
                onClick={() => setLocalMixerOverride(track.id, { solo: !solo })}
                onKeyDown={(e) => {
                  if (e.code === "Space") e.stopPropagation();
                }}
                title="Local Solo (affects only your mix)"
                className={`h-6 w-6 rounded text-[11px] font-bold transition cursor-pointer ${
                  solo
                    ? "bg-sky-400 text-zinc-950"
                    : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                S
              </button>
            </div>
          </div>

          {/* Volume + Owner Subtrack Adders */}
          <div className="flex items-center justify-between gap-2 pl-5">
            <div className="flex items-center gap-1.5 flex-1">
              <Volume2 className="h-3 w-3 text-zinc-500 shrink-0" />
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={volume}
                onChange={(e) =>
                  setLocalMixerOverride(track.id, {
                    volume: Number(e.target.value),
                  })
                }
                title={`Local Volume: ${Math.round(volume * 100)}%`}
                className="w-20 accent-zinc-300 cursor-pointer"
              />
            </div>

            {isOwner && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onAddSubtrack(track.id, "audio")}
                  title="Add Audio Subtrack"
                  className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-[10px] font-medium text-zinc-200 inline-flex items-center gap-0.5 cursor-pointer"
                >
                  <Mic className="h-2.5 w-2.5" />
                  <span>+Audio</span>
                </button>
                <button
                  type="button"
                  onClick={() => onAddSubtrack(track.id, "midi")}
                  title="Add MIDI Synth Subtrack"
                  className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-[10px] font-medium text-zinc-200 inline-flex items-center gap-0.5 cursor-pointer"
                >
                  <Piano className="h-2.5 w-2.5" />
                  <span>+MIDI</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Parent Timeline Summary Strip */}
        <div className="flex-1 px-3 flex items-center justify-between gap-3 bg-zinc-900/40">
          <div className="flex items-center gap-2 text-xs text-zinc-500">
            <span>
              {subtracks.length} lane{subtracks.length === 1 ? "" : "s"} •{" "}
              {totalClips} clip{totalClips === 1 ? "" : "s"}
              {!track.isExpanded && totalClips > 0 && " (collapsed)"}
            </span>
            {isPartnerMuted && partnerMuteBadge && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-[10px] font-medium text-amber-300">
                <VolumeX className="h-2.5 w-2.5" />
                <span>{partnerMuteBadge}</span>
              </span>
            )}
            {mutedSubtrackCount > 0 && (
              <span
                title="One or more subtracks are locally muted"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-[10px] font-medium text-amber-300"
              >
                <VolumeX className="h-2.5 w-2.5" />
                <span>
                  {mutedSubtrackCount} lane{mutedSubtrackCount === 1 ? "" : "s"}{" "}
                  muted
                </span>
              </span>
            )}
            {soloedSubtrackCount > 0 && (
              <span
                title="One or more subtracks are locally soloed"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-[10px] font-medium text-sky-300"
              >
                <span>
                  {soloedSubtrackCount} lane
                  {soloedSubtrackCount === 1 ? "" : "s"} soloed
                </span>
              </span>
            )}
          </div>

          {showRecordingBadge && (
            <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-rose-500/20 border border-rose-500/40 text-rose-300 text-xs font-medium">
              <Radio className="h-3.5 w-3.5 animate-pulse" />
              <span>Recording...</span>
              <div className="w-14 h-1.5 rounded-full bg-zinc-900 overflow-hidden">
                <div
                  style={{
                    width: `${Math.min(100, Math.max(8, activeLevel * 100))}%`,
                  }}
                  className={`h-full ${meterBarColor} transition-[width] duration-75`}
                />
              </div>
              {showInputClipped && (
                <span
                  data-testid="input-clip-indicator"
                  title="Microphone input peaked at 0 dBFS — consider lowering input gain"
                  className="px-1.5 py-0.25 rounded bg-rose-600 text-white text-[9px] font-bold uppercase tracking-wider"
                >
                  CLIP
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Collapsible Subtrack Lanes */}
      {track.isExpanded && (
        <div>
          {subtracks.map((subtrack) => (
            <SubtrackLane
              key={subtrack.id}
              subtrack={subtrack}
              clips={clipsBySubtrack[subtrack.id] ?? []}
              color={track.color}
              loopBars={loopBars}
              bpm={bpm}
              isOwner={isOwner}
              canDeleteSubtrack={isOwner && subtracks.length > 1}
              isRemoteRecordingOnLane={
                isRecordingRemote && remoteArmedSubtrackId === subtrack.id
              }
              liveRecording={liveRecordingsBySubtrack[subtrack.id] ?? null}
              recentLiveClipIds={recentLiveClipIds}
              remoteDragsByClipId={remoteDragsByClipId}
              onRenameSubtrack={onRenameSubtrack}
              onDeleteSubtrack={onDeleteSubtrack}
              onDragPreview={onDragPreview}
              onCommitMoveClip={onCommitMoveClip}
              onCommitResizeClip={onCommitResizeClip}
              onQuantizeClip={onQuantizeClip}
              onRenameClip={onRenameClip}
              onDeleteClip={onDeleteClip}
              onToggleMuteClip={onToggleMuteClip}
              onSetClipsMuted={onSetClipsMuted}
              onAddSampleMidiClip={onAddSampleMidiClip}
              isMerging={isMerging}
              onSplitClip={onSplitClip}
              onMergeClips={onMergeClips}
            />
          ))}
        </div>
      )}
    </section>
  );
}
