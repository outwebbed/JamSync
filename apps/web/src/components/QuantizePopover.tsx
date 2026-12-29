import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  Grid3X3,
  Loader2,
  Merge,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  Scissors,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  MAX_QUANTIZE_SWING,
  MIDI_QUANTIZE_GRIDS,
  MIN_QUANTIZE_SWING,
  type MidiQuantizeGrid,
} from "@jamsync/shared";

interface QuantizePopoverProps {
  clipId: string;
  clipName: string;
  noteCount: number;
  canQuantize?: boolean;
  activeGrid?: MidiQuantizeGrid;
  activeSwing?: number;
  muted?: boolean;
  compact?: boolean;
  anchorLeft?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onQuantize?: (
    clipId: string,
    grid: MidiQuantizeGrid | null,
    swingPct?: number
  ) => void;
  onRename?: () => void;
  onResetLength?: () => void;
  splitPlayheadLabel?: string;
  onSplitAtPlayhead?: () => void;
  splitHalfLabel?: string;
  onSplitInHalf?: () => void;
  mergeNextLabel?: string;
  onMergeWithNext?: () => void;
  mergeAllCount?: number;
  onMergeAllOnLane?: () => void;
  isMerging?: boolean;
  onToggleMute?: () => void;
  onDelete?: () => void;
}

const GRID_META: Record<MidiQuantizeGrid, { label: string; sub: string }> = {
  "1/4": { label: "1/4", sub: "Quarter" },
  "1/8": { label: "1/8", sub: "Eighth" },
  "1/16": { label: "1/16", sub: "Sixteenth" },
};

const SWING_PRESETS: Array<{ pct: number; label: string }> = [
  { pct: 0, label: "Straight" },
  { pct: 25, label: "Light" },
  { pct: 50, label: "MPC" },
  { pct: 66, label: "Triplet" },
];

function describeSwing(pct: number): string {
  if (pct <= 0) return "Straight";
  if (pct < 35) return "Light";
  if (pct < 58) return "MPC";
  if (pct < 70) return "Triplet";
  return "Heavy";
}

export function QuantizePopover({
  clipId,
  clipName,
  noteCount,
  canQuantize = true,
  activeGrid,
  activeSwing = 0,
  muted = false,
  compact = false,
  anchorLeft = false,
  open: controlledOpen,
  onOpenChange,
  onQuantize,
  onRename,
  onResetLength,
  splitPlayheadLabel,
  onSplitAtPlayhead,
  splitHalfLabel,
  onSplitInHalf,
  mergeNextLabel,
  onMergeWithNext,
  mergeAllCount = 0,
  onMergeAllOnLane,
  isMerging = false,
  onToggleMute,
  onDelete,
}: QuantizePopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(open) : next;
      if (!isControlled) {
        setUncontrolledOpen(resolved);
      }
      onOpenChange?.(resolved);
    },
    [isControlled, onOpenChange, open]
  );

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const focusedOnOpenRef = useRef(false);
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
  } | null>(null);

  const showQuantize = canQuantize && Boolean(onQuantize);

  const closePopover = useCallback(
    (restoreFocus: boolean) => {
      setOpen(false);
      if (restoreFocus) {
        triggerRef.current?.focus();
      }
    },
    [setOpen]
  );

  const updateCoords = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const margin = 12;
    const gap = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(280, Math.max(220, vw - margin * 2));
    const maxLeft = Math.max(margin, vw - width - margin);
    const left = Math.max(margin, Math.min(rect.right - width, maxLeft));

    const maxViewportHeight = Math.max(120, vh - margin * 2);
    const measuredHeight = popoverRef.current?.scrollHeight ?? 0;
    const estHeight = measuredHeight > 0 ? measuredHeight : showQuantize ? 340 : 180;
    const desiredHeight = Math.min(maxViewportHeight, estHeight);
    const spaceBelow = Math.max(0, vh - rect.bottom - gap - margin);
    const spaceAbove = Math.max(0, rect.top - gap - margin);

    let top: number;
    let maxHeight: number;
    if (spaceBelow >= desiredHeight) {
      top = rect.bottom + gap;
      maxHeight = Math.min(maxViewportHeight, vh - top - margin);
    } else if (spaceAbove >= desiredHeight) {
      top = Math.max(margin, rect.top - gap - desiredHeight);
      maxHeight = Math.min(maxViewportHeight, rect.top - gap - top);
    } else if (spaceBelow >= spaceAbove && spaceBelow >= 160) {
      top = rect.bottom + gap;
      maxHeight = spaceBelow;
    } else if (spaceAbove >= 160) {
      top = margin;
      maxHeight = spaceAbove;
    } else {
      top = margin;
      maxHeight = maxViewportHeight;
    }

    maxHeight = Math.max(120, Math.min(maxViewportHeight, maxHeight));
    top = Math.max(margin, Math.min(top, vh - margin - maxHeight));

    setCoords((prev) =>
      prev &&
      prev.top === top &&
      prev.left === left &&
      prev.width === width &&
      prev.maxHeight === maxHeight
        ? prev
        : { top, left, width, maxHeight }
    );
  }, [showQuantize]);

  useLayoutEffect(() => {
    if (!open) {
      focusedOnOpenRef.current = false;
      setCoords(null);
      return;
    }
    updateCoords();
  }, [open, updateCoords]);

  // Once the portaled panel mounts, re-measure with its actual scrollHeight and
  // move focus onto the close button so Tab navigates through the dialog.
  useLayoutEffect(() => {
    if (!open || !coords) return;
    updateCoords();
    if (!focusedOnOpenRef.current && closeBtnRef.current) {
      focusedOnOpenRef.current = true;
      closeBtnRef.current.focus();
    }
  }, [open, coords, updateCoords]);

  // Capture-phase outside click + Escape handling + native Space guard so Space
  // activates focused buttons inside the portaled dialog instead of toggling playback.
  useEffect(() => {
    if (!open) return;
    const onReposition = () => updateCoords();
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node | null;
      if (
        (popoverRef.current && popoverRef.current.contains(target)) ||
        (triggerRef.current && triggerRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closePopover(true);
      }
    };
    const popoverEl = popoverRef.current;
    const onDialogNativeKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        e.stopPropagation();
      }
    };

    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    popoverEl?.addEventListener("keydown", onDialogNativeKeyDown);
    return () => {
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      popoverEl?.removeEventListener("keydown", onDialogNativeKeyDown);
    };
  }, [open, coords, updateCoords, closePopover, setOpen]);

  const isQuantized = showQuantize && Boolean(activeGrid);
  const hasSplitActions = Boolean(onSplitAtPlayhead || onSplitInHalf);
  const hasMergeActions = Boolean(
    onMergeWithNext || (onMergeAllOnLane && mergeAllCount >= 2)
  );
  const hasSegmentTools = hasSplitActions || hasMergeActions;
  const hasActions = Boolean(onRename || onToggleMute || onDelete);

  const ariaLabel = showQuantize
    ? activeGrid
      ? `Clip actions and quantize for ${clipName} (${activeGrid}${activeSwing > 0 ? `, ${activeSwing}% swing` : ""})`
      : `Clip actions and quantize for ${clipName}`
    : `Clip actions for ${clipName}`;

  const titleText = showQuantize
    ? activeGrid
      ? `Clip menu · Quantized ${activeGrid}${activeSwing > 0 ? ` · ${activeSwing}% swing` : " (straight)"}`
      : `Clip actions & MIDI quantize for ${clipName}`
    : `Clip actions for ${clipName}`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={showQuantize ? "clip-quantize-btn" : "clip-actions-btn"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={titleText}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (e.code === "Space") e.stopPropagation();
        }}
        className={`absolute z-30 inline-flex items-center justify-center rounded border transition cursor-pointer shadow-sm shadow-black/50 ${
          compact ? "top-px h-3.5 w-4" : "top-0.5 h-4 w-5"
        } ${anchorLeft ? "left-0.5" : "right-0.5"} ${
          isQuantized || open
            ? "bg-zinc-950/95 border-sky-400/70 text-sky-200 opacity-100"
            : "bg-zinc-950/85 border-zinc-700/80 text-zinc-200 opacity-90 hover:opacity-100 hover:bg-zinc-900 hover:border-zinc-500 focus-visible:opacity-100"
        }`}
      >
        <MoreHorizontal className="h-3 w-3 shrink-0" />
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={
              showQuantize ? `Quantize and actions for ${clipName}` : `Actions for ${clipName}`
            }
            data-testid="quantize-popover"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.code === "Space") {
                e.stopPropagation();
                e.nativeEvent.stopPropagation();
              }
            }}
            style={{
              top: coords.top,
              left: coords.left,
              width: coords.width,
              maxHeight: coords.maxHeight,
            }}
            className="fixed z-50 overflow-y-auto overscroll-contain rounded-xl border border-zinc-700 bg-zinc-900 p-3 shadow-2xl shadow-black/70 text-xs text-zinc-200 space-y-3"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 font-semibold text-zinc-100">
                  {showQuantize && (
                    <Grid3X3 className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                  )}
                  <span className="truncate">
                    {showQuantize ? "Clip & Quantize" : "Clip Actions"}
                  </span>
                </div>
                <div className="text-[10px] text-zinc-500 truncate">
                  {clipName}
                  {showQuantize
                    ? ` · ${noteCount} note${noteCount === 1 ? "" : "s"}`
                    : ""}
                </div>
              </div>
              <button
                ref={closeBtnRef}
                type="button"
                data-testid="quantize-close-btn"
                onClick={() => closePopover(true)}
                onKeyDown={(e) => {
                  if (e.code === "Space") {
                    e.stopPropagation();
                    e.nativeEvent.stopPropagation();
                  }
                }}
                aria-label="Close clip controls"
                className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-sky-400 transition cursor-pointer shrink-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {showQuantize && onQuantize && (
              <>
                {/* Grid division selector */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-zinc-400 font-semibold">
                    <span>Grid Division</span>
                    {isQuantized && (
                      <button
                        type="button"
                        data-testid="quantize-revert-btn"
                        onClick={() => onQuantize(clipId, null)}
                        onKeyDown={(e) => {
                          if (e.code === "Space") e.stopPropagation();
                        }}
                        className="inline-flex items-center gap-1 normal-case tracking-normal font-medium text-amber-300 hover:text-amber-200 cursor-pointer"
                      >
                        <RotateCcw className="h-2.5 w-2.5" />
                        <span>Revert original</span>
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-4 gap-1.5">
                    <button
                      type="button"
                      data-testid="quantize-grid-off"
                      aria-pressed={!isQuantized}
                      onClick={() => onQuantize(clipId, null)}
                      onKeyDown={(e) => {
                        if (e.code === "Space") e.stopPropagation();
                      }}
                      className={`rounded-lg border px-1.5 py-1.5 text-center transition cursor-pointer ${
                        !isQuantized
                          ? "border-sky-500/60 bg-sky-500/20 text-sky-200"
                          : "border-zinc-800 bg-zinc-950/70 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                      }`}
                    >
                      <div className="font-mono font-bold text-[11px]">Off</div>
                      <div className="text-[9px] opacity-75">Raw</div>
                    </button>

                    {MIDI_QUANTIZE_GRIDS.map((grid) => {
                      const selected = activeGrid === grid;
                      return (
                        <button
                          key={grid}
                          type="button"
                          data-testid={`quantize-grid-${grid}`}
                          aria-pressed={selected}
                          onClick={() => onQuantize(clipId, grid, activeSwing)}
                          onKeyDown={(e) => {
                            if (e.code === "Space") e.stopPropagation();
                          }}
                          className={`rounded-lg border px-1.5 py-1.5 text-center transition cursor-pointer ${
                            selected
                              ? "border-sky-500/60 bg-sky-500/20 text-sky-200"
                              : "border-zinc-800 bg-zinc-950/70 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                          }`}
                        >
                          <div className="font-mono font-bold text-[11px]">
                            {GRID_META[grid].label}
                          </div>
                          <div className="text-[9px] opacity-75">
                            {GRID_META[grid].sub}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Swing / Humanize Feel */}
                <div className="space-y-2 border-t border-zinc-800 pt-2.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="uppercase tracking-wider text-zinc-400 font-semibold">
                      Swing Feel
                    </span>
                    <span className="font-mono text-zinc-200 tabular-nums">
                      {isQuantized
                        ? `${activeSwing}% · ${describeSwing(activeSwing)}`
                        : "Select a grid first"}
                    </span>
                  </div>

                  <input
                    type="range"
                    data-testid="quantize-swing-slider"
                    aria-label="Quantize swing percentage"
                    min={MIN_QUANTIZE_SWING}
                    max={MAX_QUANTIZE_SWING}
                    step={1}
                    disabled={!isQuantized}
                    value={isQuantized ? activeSwing : 0}
                    onChange={(e) => {
                      if (!activeGrid) return;
                      onQuantize(clipId, activeGrid, Number(e.target.value));
                    }}
                    className="w-full accent-violet-400 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  />

                  <div className="grid grid-cols-4 gap-1">
                    {SWING_PRESETS.map((preset) => {
                      const selected = isQuantized && activeSwing === preset.pct;
                      return (
                        <button
                          key={preset.pct}
                          type="button"
                          data-testid={`quantize-swing-${preset.pct}`}
                          disabled={!isQuantized}
                          aria-pressed={selected}
                          onClick={() => {
                            if (!activeGrid) return;
                            onQuantize(clipId, activeGrid, preset.pct);
                          }}
                          onKeyDown={(e) => {
                            if (e.code === "Space") e.stopPropagation();
                          }}
                          className={`rounded-md border px-1 py-1 text-center transition ${
                            !isQuantized
                              ? "border-zinc-800/70 bg-zinc-950/40 text-zinc-600 cursor-not-allowed"
                              : selected
                                ? "border-violet-500/60 bg-violet-500/20 text-violet-200 cursor-pointer"
                                : "border-zinc-800 bg-zinc-950/70 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 cursor-pointer"
                          }`}
                        >
                          <div className="font-mono text-[10px] font-semibold">
                            {preset.pct}%
                          </div>
                          <div className="text-[8px] opacity-75">
                            {preset.label}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  <p className="text-[10px] leading-snug text-zinc-500">
                    Delays off-beat subdivisions for a natural human pocket.
                    Non-destructive — original timing is preserved.
                  </p>
                </div>
              </>
            )}

            {/* Split & Merge Segment Tools */}
            {hasSegmentTools && (
              <div
                className={`space-y-1.5 ${
                  showQuantize ? "border-t border-zinc-800 pt-2.5" : ""
                }`}
              >
                <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-zinc-400 font-semibold">
                  <span>Split &amp; Merge</span>
                  <span className="font-mono normal-case text-zinc-500">
                    Shift+Click multi-select
                  </span>
                </div>

                {hasSplitActions && (
                  <div
                    className={`grid gap-1.5 ${
                      onSplitAtPlayhead && onSplitInHalf
                        ? "grid-cols-2"
                        : "grid-cols-1"
                    }`}
                  >
                    {onSplitAtPlayhead && (
                      <button
                        type="button"
                        data-testid="clip-split-playhead-btn"
                        disabled={isMerging}
                        onClick={() => {
                          onSplitAtPlayhead();
                          closePopover(true);
                        }}
                        onKeyDown={(e) => {
                          if (e.code === "Space") e.stopPropagation();
                        }}
                        title="Split clip at current playhead position (Shift+S)"
                        className="inline-flex items-center justify-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2 py-1.5 text-[11px] font-medium text-sky-200 hover:bg-sky-500/20 disabled:opacity-50 transition cursor-pointer"
                      >
                        <Scissors className="h-3 w-3 shrink-0" />
                        <span className="truncate">
                          {splitPlayheadLabel
                            ? `Split @ ${splitPlayheadLabel}`
                            : "Split @ Playhead"}
                        </span>
                      </button>
                    )}
                    {onSplitInHalf && (
                      <button
                        type="button"
                        data-testid="clip-split-half-btn"
                        disabled={isMerging}
                        onClick={() => {
                          onSplitInHalf();
                          closePopover(true);
                        }}
                        onKeyDown={(e) => {
                          if (e.code === "Space") e.stopPropagation();
                        }}
                        title="Split clip evenly in half on the active snap grid"
                        className="inline-flex items-center justify-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950/70 px-2 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-sky-500/50 hover:bg-zinc-800 disabled:opacity-50 transition cursor-pointer"
                      >
                        <Scissors className="h-3 w-3 shrink-0" />
                        <span className="truncate">
                          {splitHalfLabel
                            ? `Split Half (${splitHalfLabel})`
                            : "Split Half"}
                        </span>
                      </button>
                    )}
                  </div>
                )}

                {hasMergeActions && (
                  <div
                    className={`grid gap-1.5 ${
                      onMergeWithNext && onMergeAllOnLane && mergeAllCount >= 2
                        ? "grid-cols-2"
                        : "grid-cols-1"
                    }`}
                  >
                    {onMergeWithNext && (
                      <button
                        type="button"
                        data-testid="clip-merge-next-btn"
                        disabled={isMerging}
                        onClick={() => {
                          onMergeWithNext();
                          closePopover(true);
                        }}
                        onKeyDown={(e) => {
                          if (e.code === "Space") e.stopPropagation();
                        }}
                        title="Combine this segment with the immediately following segment on this lane"
                        className="inline-flex items-center justify-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2 py-1.5 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/20 disabled:opacity-50 transition cursor-pointer"
                      >
                        {isMerging ? (
                          <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                        ) : (
                          <Merge className="h-3 w-3 shrink-0" />
                        )}
                        <span className="truncate">
                          {mergeNextLabel ?? "Merge + Next"}
                        </span>
                      </button>
                    )}
                    {onMergeAllOnLane && mergeAllCount >= 2 && (
                      <button
                        type="button"
                        data-testid="clip-merge-all-btn"
                        disabled={isMerging}
                        onClick={() => {
                          onMergeAllOnLane();
                          closePopover(true);
                        }}
                        onKeyDown={(e) => {
                          if (e.code === "Space") e.stopPropagation();
                        }}
                        title={`Combine all ${mergeAllCount} active segments on this subtrack into one clip`}
                        className="inline-flex items-center justify-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950/70 px-2 py-1.5 text-[11px] font-medium text-emerald-300 hover:border-emerald-500/50 hover:bg-zinc-800 disabled:opacity-50 transition cursor-pointer"
                      >
                        {isMerging ? (
                          <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                        ) : (
                          <Merge className="h-3 w-3 shrink-0" />
                        )}
                        <span className="truncate">
                          Merge All ({mergeAllCount})
                        </span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Optional Restore Full Length action when clip is trimmed or stretch-looped */}
            {onResetLength && (
              <div
                className={
                  showQuantize || hasSegmentTools
                    ? "border-t border-zinc-800 pt-2.5"
                    : ""
                }
              >
                <button
                  type="button"
                  data-testid="clip-reset-length-btn"
                  onClick={() => {
                    onResetLength();
                    closePopover(true);
                  }}
                  onKeyDown={(e) => {
                    if (e.code === "Space") e.stopPropagation();
                  }}
                  aria-label={`Restore original length for ${clipName}`}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5 text-[11px] font-medium text-sky-200 hover:bg-sky-500/20 transition cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3 shrink-0" />
                  <span>Restore Original Length</span>
                </button>
              </div>
            )}

            {/* Clip Actions (always reachable even on narrow short takes) */}
            {hasActions && (
              <div
                className={`grid grid-cols-3 gap-1.5 ${
                  showQuantize || hasSegmentTools || onResetLength
                    ? "border-t border-zinc-800 pt-2.5"
                    : ""
                }`}
              >
                {onRename && (
                  <button
                    type="button"
                    data-testid="clip-rename-btn"
                    onClick={() => {
                      setOpen(false);
                      onRename();
                    }}
                    onKeyDown={(e) => {
                      if (e.code === "Space") e.stopPropagation();
                    }}
                    aria-label={`Rename ${clipName}`}
                    className="inline-flex items-center justify-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-zinc-700 hover:bg-zinc-800 transition cursor-pointer"
                  >
                    <Pencil className="h-3 w-3 shrink-0" />
                    <span>Rename</span>
                  </button>
                )}
                {onToggleMute && (
                  <button
                    type="button"
                    data-testid="clip-mute-btn"
                    onClick={() => {
                      onToggleMute();
                      closePopover(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.code === "Space") e.stopPropagation();
                    }}
                    aria-label={muted ? `Unmute ${clipName}` : `Mute ${clipName}`}
                    className={`inline-flex items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition cursor-pointer ${
                      muted
                        ? "border-amber-500/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
                        : "border-zinc-800 bg-zinc-950/70 text-zinc-200 hover:border-zinc-700 hover:bg-zinc-800"
                    }`}
                  >
                    {muted ? (
                      <VolumeX className="h-3 w-3 shrink-0" />
                    ) : (
                      <Volume2 className="h-3 w-3 shrink-0" />
                    )}
                    <span>{muted ? "Unmute" : "Mute"}</span>
                  </button>
                )}
                {onDelete && (
                  <button
                    type="button"
                    data-testid="clip-delete-btn"
                    onClick={() => {
                      setOpen(false);
                      onDelete();
                    }}
                    onKeyDown={(e) => {
                      if (e.code === "Space") e.stopPropagation();
                    }}
                    aria-label={`Delete ${clipName}`}
                    className="inline-flex items-center justify-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-rose-500/50 hover:bg-rose-500/15 hover:text-rose-200 transition cursor-pointer"
                  >
                    <Trash2 className="h-3 w-3 shrink-0" />
                    <span>Delete</span>
                  </button>
                )}
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  );
}
