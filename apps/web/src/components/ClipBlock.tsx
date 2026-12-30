import {
  useEffect,
  useSyncExternalStore,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import {
  AudioWaveform,
  GripVertical,
  Loader2,
  Music,
  Radio,
  Repeat,
  VolumeX,
} from "lucide-react";
import {
  clampClipStartBeat,
  computeClipMidpointSplitBeat,
  computeClipSplitBeat,
  computeResizedClipBounds,
  expandMidiClipNotes,
  formatBarBeat,
  getClipFirstCycleBeats,
  getClipLoopCycleBeats,
  getClipLoopStartBeats,
  getClipSourceDurationBeats,
  getClipSourceOffsetBeats,
  isClipMutedByPartnerMode,
  isClipResized,
  totalLoopBeats,
  type Clip,
  type ClipResizePatch,
  type MidiQuantizeGrid,
} from "@jamsync/shared";
import { clipAudio } from "../audio/clipAudio";
import { resolveClipPlaybackBadge } from "../audio/clipDecodeStatus";
import { audioEngine } from "../audio/engine";
import { useLocalStore } from "../store/useLocalStore";
import { QuantizePopover } from "./QuantizePopover";

export interface RemoteDragInfo {
  previewStartBeat: number;
  previewDurationBeats?: number;
  previewSourceOffsetBeats?: number;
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
  isSelected?: boolean;
  justArrived?: boolean;
  mergeNextClip?: Clip | null;
  mergeAllClipIds?: string[];
  isMerging?: boolean;
  laneRef: RefObject<HTMLDivElement | null>;
  remoteDrag?: RemoteDragInfo | null;
  onToggleSelect?: (clipId: string) => void;
  onSplitClip?: (clipId: string, splitBeat: number) => void;
  onMergeClips?: (clipIds: string[]) => void;
  onDragPreview?: (
    clipId: string,
    previewStartBeat: number | null,
    previewDurationBeats?: number,
    previewSourceOffsetBeats?: number
  ) => void;
  onCommitMove?: (clipId: string, newStartBeat: number) => void;
  onCommitResize?: (clipId: string, patch: ClipResizePatch) => void;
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

function formatCompactBeats(beats: number): string {
  const rounded = Math.round(beats * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function formatRepeatFactor(displayDurationBeats: number, cycleBeats: number): string {
  const ratio = displayDurationBeats / Math.max(0.25, cycleBeats);
  const rounded = Math.round(ratio * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}x` : `${rounded.toFixed(1)}x`;
}

function WaveformCanvas({
  peaks,
  color,
  sourceOffsetBeats,
  sourceLoopStartBeats,
  sourceDurationBeats,
  displayDurationBeats,
}: {
  peaks: number[];
  color: string;
  sourceOffsetBeats: number;
  sourceLoopStartBeats: number;
  sourceDurationBeats: number;
  displayDurationBeats: number;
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

      const safeSourceDur = Math.max(0.25, sourceDurationBeats);
      const safeOffset = Math.max(0, Math.min(safeSourceDur - 0.25, sourceOffsetBeats));
      const safeLoopStart = Math.max(0, Math.min(safeSourceDur - 0.25, sourceLoopStartBeats));
      const firstCycleBeats = Math.max(0.25, safeSourceDur - safeOffset);
      const repeatCycleBeats = Math.max(0.25, safeSourceDur - safeLoopStart);
      const safeDisplayDur = Math.max(0.25, displayDurationBeats);

      // Scale bar resolution proportionally with rendered width so trimmed & looped waveforms stay crisp.
      const barCount = Math.max(12, Math.min(256, Math.round(width / 3.2)));
      const step = width / barCount;
      const barWidth = Math.max(1.2, step * 0.68);

      ctx.fillStyle = color;
      ctx.globalAlpha = 0.9;

      for (let i = 0; i < barCount; i++) {
        const beatInClip = ((i + 0.5) / barCount) * safeDisplayDur;
        const sourceBeat =
          beatInClip < firstCycleBeats
            ? safeOffset + beatInClip
            : safeLoopStart + ((beatInClip - firstCycleBeats) % repeatCycleBeats);
        const peakIdx = Math.min(
          peaks.length - 1,
          Math.max(0, Math.floor((sourceBeat / safeSourceDur) * peaks.length))
        );
        const amp = Math.min(1, Math.max(0.04, peaks[peakIdx] ?? 0));
        const barHalfHeight = Math.max(1.5, amp * (height * 0.44));
        const x = i * step + (step - barWidth) / 2;
        ctx.fillRect(x, midY - barHalfHeight, barWidth, barHalfHeight * 2);
      }

      // Draw subtle dashed loop-seam dividers when stretched beyond the first pass.
      if (safeDisplayDur > firstCycleBeats + 1e-3) {
        ctx.globalAlpha = 0.7;
        ctx.strokeStyle = "#f4f4f5";
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        let seamCount = 0;
        for (
          let seamBeat = firstCycleBeats;
          seamBeat < safeDisplayDur - 1e-3 && seamCount < 256;
          seamBeat += repeatCycleBeats, seamCount += 1
        ) {
          const seamX = Math.round((seamBeat / safeDisplayDur) * width) + 0.5;
          ctx.beginPath();
          ctx.moveTo(seamX, 0);
          ctx.lineTo(seamX, height);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }

      ctx.restore();
    };

    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [
    peaks,
    color,
    sourceOffsetBeats,
    sourceLoopStartBeats,
    sourceDurationBeats,
    displayDurationBeats,
  ]);

  return <canvas ref={canvasRef} className="w-full h-full block" />;
}

export function ClipBlock({
  clip,
  color,
  loopBars,
  isOwner,
  isSubtrackMuted = false,
  isMutedBySubtrackSolo = false,
  isSelected = false,
  justArrived = false,
  mergeNextClip = null,
  mergeAllClipIds = [],
  isMerging = false,
  laneRef,
  remoteDrag = null,
  onToggleSelect,
  onSplitClip,
  onMergeClips,
  onDragPreview,
  onCommitMove,
  onCommitResize,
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
  const isLiveAuditioning = useSyncExternalStore(
    audioEngine.subscribeLiveAuditions,
    () => audioEngine.isClipLiveAuditioning(clip.id)
  );

  const [localDragStartBeat, setLocalDragStartBeat] = useState<number | null>(
    null
  );
  const [localResizePreview, setLocalResizePreview] =
    useState<ClipResizePatch | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const announcementTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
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

  useEffect(() => {
    return () => {
      if (announcementTimerRef.current !== null) {
        clearTimeout(announcementTimerRef.current);
      }
    };
  }, []);

  const announce = (text: string) => {
    setLiveAnnouncement(text);
    if (announcementTimerRef.current !== null) {
      clearTimeout(announcementTimerRef.current);
    }
    announcementTimerRef.current = setTimeout(() => {
      setLiveAnnouncement("");
    }, 1200);
  };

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

  const resizeOriginRef = useRef<{
    edge: "left" | "right";
    pointerId: number;
    startClientX: number;
    laneWidth: number;
    initialStartBeat: number;
    initialDurationBeats: number;
    initialSourceOffsetBeats: number;
    sourceDurationBeats: number;
    lastPatch: ClipResizePatch;
    moved: boolean;
  } | null>(null);

  const canQuantizeClip =
    clip.type === "midi" &&
    (clip.midiNotes?.length ?? 0) > 0 &&
    Boolean(onQuantize);
  const canResizeClip =
    isOwner && !clip.muted && !editingName && Boolean(onCommitResize);
  const canResetLength = canResizeClip && isClipResized(clip);
  const hasActionsMenu =
    isOwner &&
    !editingName &&
    Boolean(canQuantizeClip || canResetLength || onRename || onToggleMute || onDelete);

  const totalBeats = totalLoopBeats(loopBars);
  const sourceDurationBeats = getClipSourceDurationBeats(clip);
  const committedSourceOffsetBeats = getClipSourceOffsetBeats(clip);

  const isLocallyResizing = localResizePreview !== null;
  const safeRemoteStart =
    remoteDrag !== null && Number.isFinite(remoteDrag.previewStartBeat)
      ? Math.min(
          Math.max(0, totalBeats - 0.25),
          Math.max(0, remoteDrag.previewStartBeat)
        )
      : null;
  const safeRemoteDuration =
    remoteDrag !== null &&
    typeof remoteDrag.previewDurationBeats === "number" &&
    Number.isFinite(remoteDrag.previewDurationBeats)
      ? Math.min(
          Math.max(0.25, totalBeats - (safeRemoteStart ?? clip.startBeat)),
          Math.max(0.25, remoteDrag.previewDurationBeats)
        )
      : null;
  const safeRemoteOffset =
    remoteDrag !== null &&
    typeof remoteDrag.previewSourceOffsetBeats === "number" &&
    Number.isFinite(remoteDrag.previewSourceOffsetBeats)
      ? Math.min(
          Math.max(0, sourceDurationBeats - 0.25),
          Math.max(0, remoteDrag.previewSourceOffsetBeats)
        )
      : null;

  const isRemoteResizing =
    !isLocallyResizing &&
    localDragStartBeat === null &&
    safeRemoteDuration !== null;

  const displayStartBeat =
    localResizePreview?.startBeat ??
    localDragStartBeat ??
    safeRemoteStart ??
    clip.startBeat;
  const displayDurationBeats = Math.min(
    Math.max(0.25, totalBeats - displayStartBeat),
    Math.max(
      0.25,
      localResizePreview?.durationBeats ??
        (isRemoteResizing ? safeRemoteDuration! : clip.durationBeats)
    )
  );
  const displaySourceOffsetBeats =
    localResizePreview?.sourceOffsetBeats ??
    (isRemoteResizing && safeRemoteOffset !== null
      ? safeRemoteOffset
      : committedSourceOffsetBeats);

  const isBeingDragged =
    localDragStartBeat !== null ||
    isLocallyResizing ||
    remoteDrag !== null;
  const audioPlaybackBadge = resolveClipPlaybackBadge({
    clipType: clip.type,
    muted: Boolean(clip.muted),
    isLocallyMuted,
    isPlaying,
    clipAudioStatus: audioStatus,
    decodeState,
    isPendingNextLoop: isPendingNextLoop && !isBeingDragged,
  });

  const committedLeftPct = (clip.startBeat / totalBeats) * 100;
  const committedWidthPct = Math.min(
    100,
    Math.max(1.5, (clip.durationBeats / totalBeats) * 100)
  );
  const displayLeftPct = (displayStartBeat / totalBeats) * 100;
  const displayWidthPct = Math.min(
    100 - displayLeftPct,
    Math.max(1.5, (displayDurationBeats / totalBeats) * 100)
  );

  const displaySourceLoopStartBeats =
    Math.abs(displaySourceOffsetBeats - committedSourceOffsetBeats) > 1e-4
      ? displaySourceOffsetBeats
      : getClipLoopStartBeats(clip);

  const firstCycleBeats = getClipFirstCycleBeats({
    durationBeats: displayDurationBeats,
    sourceOffsetBeats: displaySourceOffsetBeats,
    sourceDurationBeats,
  });
  const cycleBeats = getClipLoopCycleBeats({
    durationBeats: displayDurationBeats,
    sourceOffsetBeats: displaySourceOffsetBeats,
    sourceLoopStartBeats: displaySourceLoopStartBeats,
    sourceDurationBeats,
  });
  const isSelfLooped = displayDurationBeats > firstCycleBeats + 1e-3;
  const repeatLabel = isSelfLooped
    ? formatRepeatFactor(displayDurationBeats, cycleBeats)
    : null;

  const [livePlayheadSplitBeat, setLivePlayheadSplitBeat] = useState<
    number | null
  >(null);

  useEffect(() => {
    if (!menuOpen || !isOwner || clip.muted || !onSplitClip) {
      setLivePlayheadSplitBeat(null);
      return;
    }
    const refresh = () => {
      const next = computeClipSplitBeat(
        clip,
        audioEngine.getCurrentBeat(),
        snapBeats
      );
      setLivePlayheadSplitBeat((prev) => (prev === next ? prev : next));
    };
    refresh();
    const timer = window.setInterval(refresh, 100);
    return () => window.clearInterval(timer);
  }, [clip, isOwner, menuOpen, onSplitClip, snapBeats]);

  const handleResetLength = () => {
    if (!onCommitResize) return;
    const restoredDuration = Number(
      Math.min(sourceDurationBeats, totalBeats).toFixed(4)
    );
    const clampedStart = clampClipStartBeat(
      clip.startBeat,
      restoredDuration,
      loopBars,
      snapBeats
    );
    onCommitResize(clip.id, {
      startBeat: clampedStart,
      durationBeats: restoredDuration,
      sourceOffsetBeats: 0,
      sourceDurationBeats,
    });
    announce(
      `${clipDisplayName} restored to full ${formatCompactBeats(restoredDuration)} beat length`
    );
  };

  const handleResizePointerDown = (
    edge: "left" | "right",
    e: PointerEvent<HTMLButtonElement>
  ) => {
    if (!canResizeClip || e.button !== 0) return;
    e.stopPropagation();
    const laneEl = laneRef.current;
    if (!laneEl) return;
    const laneRect = laneEl.getBoundingClientRect();
    if (laneRect.width <= 0) return;

    e.currentTarget.setPointerCapture(e.pointerId);
    const initialPatch: ClipResizePatch = {
      startBeat: clip.startBeat,
      durationBeats: clip.durationBeats,
      sourceOffsetBeats: committedSourceOffsetBeats,
      sourceDurationBeats,
    };
    resizeOriginRef.current = {
      edge,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      laneWidth: laneRect.width,
      initialStartBeat: clip.startBeat,
      initialDurationBeats: clip.durationBeats,
      initialSourceOffsetBeats: committedSourceOffsetBeats,
      sourceDurationBeats,
      lastPatch: initialPatch,
      moved: false,
    };
    setLocalResizePreview(initialPatch);
    onDragPreview?.(
      clip.id,
      initialPatch.startBeat,
      initialPatch.durationBeats,
      initialPatch.sourceOffsetBeats
    );
  };

  const handleResizePointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const origin = resizeOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;
    e.stopPropagation();

    const dx = e.clientX - origin.startClientX;
    if (Math.abs(dx) > 3) {
      origin.moved = true;
    }
    const deltaBeats = (dx / origin.laneWidth) * totalBeats;
    const nextPatch = computeResizedClipBounds({
      edge: origin.edge,
      startBeat: origin.initialStartBeat,
      durationBeats: origin.initialDurationBeats,
      sourceOffsetBeats: origin.initialSourceOffsetBeats,
      sourceDurationBeats: origin.sourceDurationBeats,
      deltaBeats,
      loopBars,
      gridSize: snapBeats,
    });

    if (
      nextPatch.startBeat !== origin.lastPatch.startBeat ||
      nextPatch.durationBeats !== origin.lastPatch.durationBeats ||
      nextPatch.sourceOffsetBeats !== origin.lastPatch.sourceOffsetBeats
    ) {
      origin.moved = true;
      origin.lastPatch = nextPatch;
      setLocalResizePreview(nextPatch);
      onDragPreview?.(
        clip.id,
        nextPatch.startBeat,
        nextPatch.durationBeats,
        nextPatch.sourceOffsetBeats
      );
    }
  };

  const finishResize = (
    e: PointerEvent<HTMLButtonElement>,
    commit: boolean
  ) => {
    const origin = resizeOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;
    e.stopPropagation();

    resizeOriginRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const finalPatch = origin.lastPatch;
    setLocalResizePreview(null);
    onDragPreview?.(clip.id, null);

    // Invariant 2: only commit to Y.Doc & reschedule audio on pointerup!
    const changed =
      Math.abs(finalPatch.startBeat - origin.initialStartBeat) > 1e-4 ||
      Math.abs(finalPatch.durationBeats - origin.initialDurationBeats) > 1e-4 ||
      Math.abs(
        finalPatch.sourceOffsetBeats - origin.initialSourceOffsetBeats
      ) > 1e-4;
    if (commit && changed) {
      onCommitResize?.(clip.id, finalPatch);
      const nextCycle = getClipLoopCycleBeats(finalPatch);
      const looped = finalPatch.durationBeats > nextCycle + 1e-3;
      announce(
        `${clipDisplayName} resized to ${formatCompactBeats(finalPatch.durationBeats)} beats${looped ? `, self-looping ${formatRepeatFactor(finalPatch.durationBeats, nextCycle)}` : ""}`
      );
    }
  };

  const handleResizeKeyDown = (
    edge: "left" | "right",
    e: KeyboardEvent<HTMLButtonElement>
  ) => {
    if (!canResizeClip || !onCommitResize) return;
    if (e.code === "Space") {
      e.stopPropagation();
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    e.stopPropagation();
    const deltaBeats = e.key === "ArrowRight" ? snapBeats : -snapBeats;
    const nextPatch = computeResizedClipBounds({
      edge,
      startBeat: clip.startBeat,
      durationBeats: clip.durationBeats,
      sourceOffsetBeats: committedSourceOffsetBeats,
      sourceDurationBeats,
      deltaBeats,
      loopBars,
      gridSize: snapBeats,
    });
    const changed =
      Math.abs(nextPatch.startBeat - clip.startBeat) > 1e-4 ||
      Math.abs(nextPatch.durationBeats - clip.durationBeats) > 1e-4 ||
      Math.abs(nextPatch.sourceOffsetBeats - committedSourceOffsetBeats) > 1e-4;
    if (changed) {
      onCommitResize(clip.id, nextPatch);
      announce(
        `${clipDisplayName} resized to ${formatCompactBeats(nextPatch.durationBeats)} beats`
      );
    }
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!isOwner || e.button !== 0 || editingName || resizeOriginRef.current) return;
    // Ignore clicks on action buttons, resize handles, or inline rename inputs
    if ((e.target as HTMLElement).closest("button, input")) return;

    // Shift+Click or Ctrl/Cmd+Click toggles multi-selection for merging clips
    if ((e.shiftKey || e.ctrlKey || e.metaKey) && !clip.muted && onToggleSelect) {
      e.preventDefault();
      e.stopPropagation();
      sequenceDraggedRef.current = true;
      onToggleSelect(clip.id);
      return;
    }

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
    if (!hasActionsMenu || sequenceDraggedRef.current || e.shiftKey || e.ctrlKey || e.metaKey) return;
    if ((e.target as HTMLElement).closest("button, input")) return;
    e.stopPropagation();
    setMenuOpen(true);
  };

  return (
    <>
      <div className="sr-only" aria-live="polite">
        {liveAnnouncement}
      </div>

      {/* Dashed ghost outline at the old committed position while dragging or resizing */}
      {isBeingDragged && (
        <div
          style={{
            left: `${committedLeftPct}%`,
            width: `${Math.min(100 - committedLeftPct, committedWidthPct)}%`,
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
              ? "Drag to move · Drag edges to trim/loop · Double-click for split, merge & quantize · Shift+Click to multi-select"
              : "Drag to move · Drag edges to trim/loop · Double-click for split, merge & settings · Shift+Click to multi-select"
            : undefined
        }
        data-clip-id={clip.id}
        data-selected={isSelected ? "true" : "false"}
        data-start-beat={clip.startBeat}
        data-duration-beats={clip.durationBeats}
        data-source-offset-beats={committedSourceOffsetBeats}
        data-source-duration-beats={sourceDurationBeats}
        data-self-looped={isSelfLooped ? "true" : "false"}
        data-audio={audioStatus}
        data-decode-phase={decodeState?.phase ?? "idle"}
        data-decode-progress={decodeState?.progress ?? 0}
        data-audio-hash={clip.audioHash}
        data-muted={clip.muted ? "true" : "false"}
        data-live-feed={isLiveAuditioning ? "true" : "false"}
        data-freejam-stream={clip.freeJamStreamId ?? ""}
        data-quantize-grid={clip.quantizeGrid ?? "off"}
        data-quantize-swing={clip.quantizeSwing ?? 0}
        style={{
          left: `${displayLeftPct}%`,
          width: `${displayWidthPct}%`,
          ...(clip.muted
            ? { top: "auto", bottom: 2 + muteSlot * 17, height: 16 }
            : {}),
          borderColor: color,
          backgroundColor: `${color}22`,
        }}
        className={`group absolute ${clip.muted ? "" : "top-1 bottom-1"} rounded-md border select-none transition-shadow ${
          isOwner ? "cursor-grab active:cursor-grabbing" : "cursor-default"
        } ${
          isSelected
            ? "z-20 ring-2 ring-emerald-400 shadow-lg shadow-emerald-500/20"
            : isBeingDragged
              ? "z-20 shadow-xl ring-2 ring-white/40 opacity-95"
              : clip.muted
                ? `z-30 ${isLocallyMuted ? "opacity-45 grayscale-[35%]" : "opacity-60"}`
                : isLocallyMuted
                  ? "z-10 hover:z-20 focus-within:z-20 opacity-45 grayscale-[35%]"
                  : "z-10 hover:z-20 focus-within:z-20"
        } ${
          isPendingNextLoop && !isBeingDragged
            ? "animate-pending-loop border-amber-400"
            : isLiveAuditioning && !isBeingDragged
              ? "animate-live-feed border-emerald-400"
              : justArrived && !isBeingDragged
                ? "animate-clip-arrive"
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
              {isLocallyResizing && (
                <span
                  data-testid="clip-resize-preview-badge"
                  className="px-1 rounded bg-sky-400 text-zinc-950 font-mono font-bold text-[9px] tabular-nums"
                >
                  {formatCompactBeats(displayDurationBeats)}b
                  {repeatLabel ? ` · ↻ ${repeatLabel}` : ""}
                </span>
              )}
              {!isLocallyResizing && localDragStartBeat !== null && (
                <span className="px-1 rounded bg-sky-400 text-zinc-950 font-mono font-bold text-[9px]">
                  → {formatBarBeat(localDragStartBeat)}
                </span>
              )}
              {!isLocallyResizing && localDragStartBeat === null && remoteDrag && (
                <span className="px-1 rounded bg-zinc-950/80 text-zinc-100 font-mono text-[9px]">
                  {remoteDrag.userName} → {formatBarBeat(remoteDrag.previewStartBeat)}
                  {remoteDrag.previewDurationBeats !== undefined
                    ? ` (${formatCompactBeats(remoteDrag.previewDurationBeats)}b)`
                    : ""}
                </span>
              )}
              {!isLocallyResizing && !clip.muted && repeatLabel && (
                <span
                  data-testid="clip-loop-badge"
                  title={`Self-looping ${formatCompactBeats(cycleBeats)}-beat segment across ${formatCompactBeats(displayDurationBeats)} beats`}
                  className="inline-flex items-center gap-0.5 px-1 rounded bg-zinc-950/80 border border-emerald-400/40 text-emerald-200 font-mono text-[9px] tabular-nums"
                >
                  <Repeat className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                  <span>{repeatLabel}</span>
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
              {isLiveAuditioning && !isBeingDragged && !isLocallyMuted && (
                <span
                  data-testid="clip-live-feed-badge"
                  title="Playing now in your trailing FreeJam live feed"
                  className="inline-flex items-center gap-0.5 px-1 rounded bg-emerald-400/90 text-zinc-950 font-bold text-[9px] uppercase tracking-tight"
                >
                  <Radio className="h-2.5 w-2.5 animate-pulse shrink-0" aria-hidden="true" />
                  <span>Live Feed</span>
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
              <WaveformCanvas
                peaks={clip.peaks ?? []}
                color={color}
                sourceOffsetBeats={displaySourceOffsetBeats}
                sourceLoopStartBeats={displaySourceLoopStartBeats}
                sourceDurationBeats={sourceDurationBeats}
                displayDurationBeats={displayDurationBeats}
              />
            )}

            {clip.type === "midi" &&
              clip.midiNotes &&
              clip.midiNotes.length > 0 && (() => {
                const pitchBounds = computeClipPitchBounds(clip.midiNotes);
                const expandedNotes = expandMidiClipNotes(
                  {
                    startBeat: displayStartBeat,
                    durationBeats: displayDurationBeats,
                    sourceOffsetBeats: displaySourceOffsetBeats,
                    sourceLoopStartBeats: displaySourceLoopStartBeats,
                    sourceDurationBeats,
                    midiNotes: clip.midiNotes,
                  },
                  loopBars
                );
                const seamPcts: number[] = [];
                if (displayDurationBeats > firstCycleBeats + 1e-3) {
                  for (
                    let seam = firstCycleBeats;
                    seam < displayDurationBeats - 1e-3 && seamPcts.length < 256;
                    seam += cycleBeats
                  ) {
                    seamPcts.push((seam / displayDurationBeats) * 100);
                  }
                }
                return (
                  <div className="absolute inset-1">
                    {seamPcts.map((pct, idx) => (
                      <div
                        key={`seam-${idx}`}
                        aria-hidden="true"
                        style={{ left: `${pct}%` }}
                        className="pointer-events-none absolute inset-y-0 border-l border-dashed border-zinc-200/60"
                      />
                    ))}
                    {expandedNotes.map((ev, idx) => {
                      const safeDur = Math.max(0.25, displayDurationBeats);
                      const xPct = (ev.clipRelativeBeat / safeDur) * 100;
                      const noteDur = Math.min(
                        ev.remainingBeats,
                        ev.note.durationBeats
                      );
                      const wPct = Math.max(2, (noteDur / safeDur) * 100);
                      const yPct = noteToNormalizedY(ev.note.note, pitchBounds) * 82;
                      return (
                        <div
                          key={`${ev.note.note}-${ev.iteration}-${idx}`}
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

        {/* Left & Right DAW Edge Resize Handles (owner-only, non-destructive trim & stretch-loop) */}
        {canResizeClip && (
          <>
            <button
              type="button"
              data-testid="clip-resize-left"
              aria-label={`Trim or restore start of ${clipDisplayName}. Drag or use Left and Right arrow keys.`}
              title="Drag left edge to trim or restore start (snaps to active Grid)"
              onPointerDown={(e) => handleResizePointerDown("left", e)}
              onPointerMove={handleResizePointerMove}
              onPointerUp={(e) => finishResize(e, true)}
              onPointerCancel={(e) => finishResize(e, false)}
              onLostPointerCapture={(e) => finishResize(e, false)}
              onKeyDown={(e) => handleResizeKeyDown("left", e)}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              style={{ touchAction: "none", WebkitUserSelect: "none", userSelect: "none" }}
              className={`absolute left-0 top-0 bottom-0 w-2.5 z-30 cursor-ew-resize flex items-center justify-start pl-0.5 transition-opacity focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-sky-400 ${
                isLocallyResizing ? "opacity-100" : "opacity-0 group-hover:opacity-100"
              }`}
            >
              <span
                aria-hidden="true"
                className="h-5 w-1 rounded-full bg-zinc-100/85 shadow-sm"
              />
            </button>
            <button
              type="button"
              data-testid="clip-resize-right"
              aria-label={`Resize or stretch-loop end of ${clipDisplayName}. Drag or use Left and Right arrow keys.`}
              title="Drag right edge to trim, restore original length, or stretch past end to self-loop"
              onPointerDown={(e) => handleResizePointerDown("right", e)}
              onPointerMove={handleResizePointerMove}
              onPointerUp={(e) => finishResize(e, true)}
              onPointerCancel={(e) => finishResize(e, false)}
              onLostPointerCapture={(e) => finishResize(e, false)}
              onKeyDown={(e) => handleResizeKeyDown("right", e)}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              style={{ touchAction: "none", WebkitUserSelect: "none", userSelect: "none" }}
              className={`absolute right-0 ${
                hasActionsMenu ? "top-5" : "top-0"
              } bottom-0 w-2.5 z-30 cursor-ew-resize flex items-center justify-end pr-0.5 transition-opacity focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-sky-400 ${
                isLocallyResizing ? "opacity-100" : "opacity-0 group-hover:opacity-100"
              }`}
            >
              <span
                aria-hidden="true"
                className="h-5 w-1 rounded-full bg-zinc-100/85 shadow-sm"
              />
            </button>
          </>
        )}

        {/* Always-reachable owner clip menu trigger rendered outside the clipped header */}
        {hasActionsMenu && (() => {
          const playheadSplitBeat =
            menuOpen && isOwner && !clip.muted && onSplitClip
              ? livePlayheadSplitBeat
              : null;
          const halfSplitBeat =
            isOwner && !clip.muted && onSplitClip
              ? computeClipMidpointSplitBeat(clip, snapBeats)
              : null;
          return (
            <QuantizePopover
              clipId={clip.id}
              clipName={clipDisplayName}
              noteCount={clip.midiNotes?.length ?? 0}
              canQuantize={canQuantizeClip}
              activeGrid={clip.quantizeGrid}
              activeSwing={clip.quantizeSwing ?? 0}
              muted={Boolean(clip.muted)}
              compact={Boolean(clip.muted)}
              anchorLeft={displayLeftPct < 3 && displayWidthPct < 6}
              open={menuOpen}
              onOpenChange={setMenuOpen}
              onQuantize={onQuantize}
              onRename={onRename ? startRename : undefined}
              onResetLength={canResetLength ? handleResetLength : undefined}
              splitPlayheadLabel={
                playheadSplitBeat !== null
                  ? formatBarBeat(playheadSplitBeat)
                  : undefined
              }
              onSplitAtPlayhead={
                playheadSplitBeat !== null && onSplitClip
                  ? () => {
                      const currentSplitBeat = computeClipSplitBeat(
                        clip,
                        audioEngine.getCurrentBeat(),
                        snapBeats
                      );
                      if (currentSplitBeat === null) {
                        useLocalStore
                          .getState()
                          .setStatusMessage(
                            "Playhead is no longer inside this clip to split."
                          );
                        return;
                      }
                      onSplitClip(clip.id, currentSplitBeat);
                    }
                  : undefined
              }
              splitHalfLabel={
                halfSplitBeat !== null ? formatBarBeat(halfSplitBeat) : undefined
              }
              onSplitInHalf={
                halfSplitBeat !== null && onSplitClip
                  ? () => onSplitClip(clip.id, halfSplitBeat)
                  : undefined
              }
              mergeNextLabel={mergeNextClip ? "Merge + Next" : undefined}
              onMergeWithNext={
                isOwner && !clip.muted && mergeNextClip && onMergeClips
                  ? () => onMergeClips([clip.id, mergeNextClip.id])
                  : undefined
              }
              mergeAllCount={
                isOwner && !clip.muted ? mergeAllClipIds.length : 0
              }
              onMergeAllOnLane={
                isOwner && !clip.muted && mergeAllClipIds.length >= 2 && onMergeClips
                  ? () => onMergeClips(mergeAllClipIds)
                  : undefined
              }
              isMerging={isMerging}
              onToggleMute={
                onToggleMute
                  ? () => onToggleMute(clip.id, !clip.muted)
                  : undefined
              }
              onDelete={onDelete ? () => onDelete(clip.id) : undefined}
            />
          );
        })()}
      </div>
    </>
  );
}
