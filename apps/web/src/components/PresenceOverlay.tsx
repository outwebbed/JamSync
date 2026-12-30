import {
  BEATS_PER_BAR,
  FREEJAM_SEGMENT_OPTIONS,
  TIMELINE_SNAP_BEATS_BY_GRID,
  TIMELINE_SNAP_GRIDS,
  formatBarBeat,
  formatFreeJamSegmentLabel,
  type FreeJamSegmentBars,
  type LiveRecordingAwareness,
  type PartnerMuteMode,
  type SessionMode,
  type TimelineSnapGrid,
  type UserAwareness,
} from "@jamsync/shared";
import {
  Grid3X3,
  Headphones,
  Layers,
  MoveHorizontal,
  Radio,
  Users,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useLocalStore } from "../store/useLocalStore";

interface PresenceOverlayProps {
  users: UserAwareness[];
  currentUserId: string;
  partnerClipIds: string[];
  sessionMode?: SessionMode;
  onFollowLivePeer?: (liveRecording: LiveRecordingAwareness) => void;
}

const PARTNER_MUTE_OPTIONS: {
  mode: PartnerMuteMode;
  label: string;
  title: string;
  activeClass: string;
}[] = [
  {
    mode: "off",
    label: "Off",
    title: "Hear all partner recordings (past & new)",
    activeClass: "bg-zinc-700 text-zinc-100",
  },
  {
    mode: "all",
    label: "Mute All",
    title: "Tier A: Mute all sibling contributors (past & future) — hear only your tracks",
    activeClass: "bg-amber-500 text-zinc-950",
  },
  {
    mode: "future",
    label: "Mute New",
    title: "Tier B: Keep existing partner recordings audible, mute any newly added ones",
    activeClass: "bg-sky-500 text-zinc-950",
  },
  {
    mode: "past",
    label: "Mute Old",
    title: "Tier C: Mute existing partner recordings, allow only newly added ones",
    activeClass: "bg-violet-500 text-white",
  },
];

function formatCutoffTime(epochMs: number | null): string | null {
  if (epochMs === null) return null;
  try {
    return new Date(epochMs).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return null;
  }
}

export function PresenceOverlay({
  users,
  currentUserId,
  partnerClipIds,
  sessionMode = "syncloop",
  onFollowLivePeer,
}: PresenceOverlayProps) {
  const partnerMuteMode = useLocalStore((s) => s.partnerMuteMode);
  const partnerMuteCutoffAt = useLocalStore((s) => s.partnerMuteCutoffAt);
  const partnerMuteBaselineClipIds = useLocalStore(
    (s) => s.partnerMuteBaselineClipIds
  );
  const setPartnerMuteMode = useLocalStore((s) => s.setPartnerMuteMode);
  const snapBeats = useLocalStore((s) => s.snapBeats);
  const setSnapBeats = useLocalStore((s) => s.setSnapBeats);
  const freeJamSegmentBars = useLocalStore((s) => s.freeJamSegmentBars);
  const setFreeJamSegmentBars = useLocalStore((s) => s.setFreeJamSegmentBars);
  const recordBusy = useLocalStore(
    (s) =>
      s.recordStarting ||
      s.isRecording ||
      s.countInBeat !== null ||
      s.armedStartBeat !== null
  );

  // Deduplicate by userId (in case of rapid reconnect)
  const uniqueUsers = Array.from(
    new Map(users.map((u) => [u.userId, u])).values()
  );

  const baselineCount = Object.keys(partnerMuteBaselineClipIds).length;
  const cutoffLabel = formatCutoffTime(partnerMuteCutoffAt);

  return (
    <div className="w-full max-w-full border-b border-zinc-800/80 bg-zinc-900/50 px-3 sm:px-4 py-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="inline-flex items-center gap-1.5 text-zinc-400 font-medium mr-1">
          <Users className="h-3.5 w-3.5 text-sky-400" />
          <span>{uniqueUsers.length} online</span>
        </span>

        {uniqueUsers.map((user) => {
          const isMe = user.userId === currentUserId;
          return (
            <div
              key={user.userId}
              style={{ borderColor: `${user.color}66` }}
              className="inline-flex items-center gap-1.5 rounded-full border bg-zinc-950/80 px-2.5 py-0.5 text-zinc-200"
            >
              <span
                style={{ backgroundColor: user.color }}
                className="h-2 w-2 rounded-full shrink-0"
              />
              <span className="font-medium">
                {user.name}
                {isMe ? " (You)" : ""}
              </span>

              {user.isRecording && (
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-rose-400">
                  <Radio className="h-3 w-3 animate-pulse" />
                  <span>REC</span>
                  <span className="w-8 h-1.5 rounded-full bg-zinc-800 overflow-hidden inline-block">
                    <span
                      style={{
                        width: `${Math.min(100, Math.max(10, user.inputLevel * 100))}%`,
                      }}
                      className="block h-full bg-rose-400 transition-[width] duration-75"
                    />
                  </span>
                </span>
              )}

              {!isMe &&
                sessionMode === "freejam" &&
                user.liveRecording &&
                user.liveRecording.mode === "freejam" &&
                onFollowLivePeer && (
                  <button
                    type="button"
                    data-testid="follow-live-btn"
                    onClick={() => onFollowLivePeer(user.liveRecording!)}
                    onKeyDown={(e) => {
                      if (e.code === "Space") e.stopPropagation();
                    }}
                    title={`Jump your local playhead to ${user.name}'s trailing live feed (Bar ${Math.floor(user.liveRecording.currentBeat / BEATS_PER_BAR) + 1}) without affecting anyone else`}
                    className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 hover:bg-emerald-500/35 border border-emerald-400/50 px-2 py-0.5 text-[10px] font-semibold text-emerald-200 transition cursor-pointer"
                  >
                    <Headphones className="h-2.5 w-2.5 shrink-0" />
                    <span>
                      Follow Live · Bar{" "}
                      {Math.floor(user.liveRecording.currentBeat / BEATS_PER_BAR) + 1}
                    </span>
                  </button>
                )}

              {!user.isRecording && user.draggingClip && (
                <span className="inline-flex items-center gap-1 text-[10px] font-mono text-sky-300">
                  <MoveHorizontal className="h-3 w-3" />
                  <span>{formatBarBeat(user.draggingClip.previewStartBeat)}</span>
                </span>
              )}
            </div>
          );
        })}
      </div>

      {/* Right: FreeJam Segment Length (FreeJam only) + Local Snap Grid + Partner Mute */}
      <div className="flex items-center gap-2 flex-wrap max-w-full">
        {sessionMode === "freejam" && (
          <div
            data-testid="freejam-segment-group"
            className="inline-flex flex-wrap items-center gap-1 max-w-full rounded-md border border-emerald-500/35 bg-zinc-950/80 p-0.5"
            role="group"
            aria-label="FreeJam recording segment length"
            title={
              recordBusy
                ? "Stop recording to change FreeJam recording segment length"
                : "Length of each recorded clip segment in FreeJam mode (1b–8b per clip, or Unbounded for one continuous clip). Use Grid to snap clip drags, resizes, and splits."
            }
          >
            <span className="inline-flex items-center gap-1 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
              <Layers className="h-3 w-3 text-emerald-400" aria-hidden="true" />
              <span>Rec Seg</span>
            </span>
            {FREEJAM_SEGMENT_OPTIONS.map((seg: FreeJamSegmentBars) => {
              const active = freeJamSegmentBars === seg;
              const label = formatFreeJamSegmentLabel(seg);
              return (
                <button
                  key={String(seg)}
                  type="button"
                  data-testid={`freejam-segment-${seg}`}
                  aria-pressed={active}
                  disabled={recordBusy}
                  title={
                    seg === "unbounded"
                      ? "Record continuously as one single clip published when you press Stop (auto-splits only before the 25 MB P2P audio ceiling)"
                      : `Trailing live feed: publishes each completed ${seg}-measure segment immediately as you play so collaborators hear and see it fill in live`
                  }
                  onClick={() => setFreeJamSegmentBars(seg)}
                  onKeyDown={(e) => {
                    if (e.code === "Space") e.stopPropagation();
                  }}
                  className={`px-2 py-0.5 rounded text-[11px] font-mono font-medium transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                    active
                      ? "bg-emerald-500 text-zinc-950 font-semibold"
                      : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/70"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}

        <div
          data-testid="grid-snap-group"
          className="inline-flex flex-wrap items-center gap-1 max-w-full rounded-md border border-zinc-800 bg-zinc-950/80 p-0.5"
          role="group"
          aria-label="Clip drag and resize snap grid"
          title="Snap grid for dragging, resizing, and splitting clips (Shift+G)"
        >
          <span className="inline-flex items-center gap-1 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            <Grid3X3 className="h-3 w-3 text-sky-400" aria-hidden="true" />
            <span>Grid</span>
          </span>
          {TIMELINE_SNAP_GRIDS.map((grid: TimelineSnapGrid) => {
            const beats = TIMELINE_SNAP_BEATS_BY_GRID[grid];
            const active = snapBeats === beats;
            return (
              <button
                key={grid}
                type="button"
                data-testid={`grid-snap-${grid}`}
                aria-pressed={active}
                title={`Snap clip move & resize to ${grid} measure (${beats} beat${beats === 1 ? "" : "s"})`}
                onClick={() => setSnapBeats(beats)}
                onKeyDown={(e) => {
                  if (e.code === "Space") e.stopPropagation();
                }}
                className={`px-2 py-0.5 rounded text-[11px] font-mono font-medium transition cursor-pointer ${
                  active
                    ? "bg-sky-500 text-zinc-950 font-semibold"
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/70"
                }`}
              >
                {grid}
              </button>
            );
          })}
        </div>

        <div
          className="inline-flex flex-wrap items-center gap-1 max-w-full rounded-md border border-zinc-800 bg-zinc-950/80 p-0.5"
          role="group"
          aria-label="Partner mute mode"
          title="Cycle local partner mute mode (Shift+P)"
        >
          <span className="inline-flex items-center gap-1 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            {partnerMuteMode === "off" ? (
              <Volume2 className="h-3 w-3" />
            ) : (
              <VolumeX className="h-3 w-3 text-amber-400" />
            )}
            <span>Partners</span>
          </span>
          {PARTNER_MUTE_OPTIONS.map((opt) => {
            const active = partnerMuteMode === opt.mode;
            return (
              <button
                key={opt.mode}
                type="button"
                aria-pressed={active}
                title={opt.title}
                onClick={() => setPartnerMuteMode(opt.mode, partnerClipIds)}
                className={`px-2 py-0.5 rounded text-[11px] font-medium transition cursor-pointer ${
                  active
                    ? opt.activeClass
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/70"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {(partnerMuteMode === "future" || partnerMuteMode === "past") &&
          cutoffLabel && (
            <span className="text-[10px] font-mono text-zinc-500">
              since {cutoffLabel} · {baselineCount} old
            </span>
          )}
      </div>
    </div>
  );
}
