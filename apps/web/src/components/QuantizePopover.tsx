import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Grid3X3, RotateCcw, X } from "lucide-react";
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
  activeGrid?: MidiQuantizeGrid;
  activeSwing?: number;
  compact?: boolean;
  onQuantize: (
    clipId: string,
    grid: MidiQuantizeGrid | null,
    swingPct?: number
  ) => void;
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
  activeGrid,
  activeSwing = 0,
  compact = false,
  onQuantize,
}: QuantizePopoverProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    width: number;
  } | null>(null);

  const updateCoords = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const margin = 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(280, Math.max(220, vw - margin * 2));
    const maxLeft = Math.max(margin, vw - width - margin);
    const left = Math.max(margin, Math.min(rect.right - width, maxLeft));
    const estHeight = 250;
    const spaceBelow = vh - rect.bottom - margin;
    const top =
      spaceBelow >= estHeight
        ? rect.bottom + 6
        : Math.max(margin, rect.top - estHeight - 6);
    setCoords({ top, left, width });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    updateCoords();
  }, [open, updateCoords]);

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
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, updateCoords]);

  const isQuantized = Boolean(activeGrid);
  const badgeText = activeGrid
    ? activeSwing > 0
      ? `${activeGrid} ~${activeSwing}%`
      : activeGrid
    : "Q";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="clip-quantize-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          activeGrid
            ? `Quantize ${clipName} (${activeGrid}${activeSwing > 0 ? `, ${activeSwing}% swing` : ""})`
            : `Quantize ${clipName}`
        }
        title={
          activeGrid
            ? `MIDI Quantize: ${activeGrid}${activeSwing > 0 ? ` · ${activeSwing}% swing` : " (straight)"} — click to adjust or revert`
            : `Quantize MIDI notes in ${clipName} (1/4, 1/8, 1/16 + swing)`
        }
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (e.code === "Space") e.stopPropagation();
        }}
        className={`inline-flex items-center gap-0.5 rounded font-mono font-semibold transition cursor-pointer ${
          compact ? "px-1 py-0 text-[9px] leading-tight" : "px-1 py-0.5 text-[9px]"
        } ${
          isQuantized || open
            ? "bg-sky-500/25 border border-sky-400/50 text-sky-200 opacity-100"
            : "opacity-90 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 hover:bg-black/40 text-zinc-200"
        }`}
      >
        <Grid3X3 className="h-2.5 w-2.5 shrink-0" />
        <span>{badgeText}</span>
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={`Quantize ${clipName}`}
            data-testid="quantize-popover"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            style={{
              top: coords.top,
              left: coords.left,
              width: coords.width,
            }}
            className="fixed z-50 rounded-xl border border-zinc-700 bg-zinc-900 p-3 shadow-2xl shadow-black/70 text-xs text-zinc-200 space-y-3"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 font-semibold text-zinc-100">
                  <Grid3X3 className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                  <span className="truncate">Quantize MIDI</span>
                </div>
                <div className="text-[10px] text-zinc-500 truncate">
                  {clipName} · {noteCount} note{noteCount === 1 ? "" : "s"}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close quantize controls"
                className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition cursor-pointer shrink-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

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
                      <div className="text-[8px] opacity-75">{preset.label}</div>
                    </button>
                  );
                })}
              </div>

              <p className="text-[10px] leading-snug text-zinc-500">
                Delays off-beat subdivisions for a natural human pocket. Non-destructive — original timing is preserved.
              </p>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
