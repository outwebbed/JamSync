import {
  useEffect,
  useMemo,
  useState,
  type DialogHTMLAttributes,
  type RefObject,
} from "react";
import {
  BEATS_PER_BAR,
  planAppendSyncLoopToFreeJam,
  type AppendLoopPlacement,
  type AppendLoopRepeats,
  type Clip,
} from "@jamsync/shared";
import { AlertTriangle, Layers, Radio, Repeat, X } from "lucide-react";

const REPEAT_OPTIONS: readonly AppendLoopRepeats[] = [1, 2, 4];
const SECTION_PRESETS = [
  "Verse",
  "Chorus",
  "Bridge",
  "Solo Vamp",
  "Breakdown",
  "Outro",
] as const;

interface AppendLoopDialogProps {
  dialogRef: RefObject<HTMLDialogElement | null>;
  clips: Clip[];
  loopBars: number;
  bpm: number;
  onConfirmAppend: (options: {
    repeats: AppendLoopRepeats;
    placement: AppendLoopPlacement;
    sectionLabel?: string;
    switchToFreeJam: boolean;
  }) => void;
}

const lightDismissAttr = {
  closedby: "any",
} as unknown as DialogHTMLAttributes<HTMLDialogElement>;

export function AppendLoopDialog({
  dialogRef,
  clips,
  loopBars,
  bpm,
  onConfirmAppend,
}: AppendLoopDialogProps) {
  const [repeats, setRepeats] = useState<AppendLoopRepeats>(2);
  const [placementOverride, setPlacementOverride] =
    useState<AppendLoopPlacement | null>(null);
  const [sectionLabel, setSectionLabel] = useState("");
  const [switchToFreeJam, setSwitchToFreeJam] = useState(true);

  // Safari fallback for `<dialog closedby="any">`
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;

    const isOutside = (e: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom
      );
    };

    let pressedOutside = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener("pointerdown", onPointerDown);
    dialog.addEventListener("pointerup", onPointerUp);
    return () => {
      dialog.removeEventListener("pointerdown", onPointerDown);
      dialog.removeEventListener("pointerup", onPointerUp);
    };
  }, [dialogRef]);

  const plan = useMemo(
    () =>
      planAppendSyncLoopToFreeJam({
        clips,
        loopBars,
        bpm,
        repeats,
        ...(placementOverride ? { placement: placementOverride } : {}),
      }),
    [bpm, clips, loopBars, placementOverride, repeats]
  );

  const furthestBar = Math.max(
    loopBars,
    Math.ceil(plan.furthestActiveEndBeat / BEATS_PER_BAR)
  );
  const nextAppendBar = Math.floor(
    (Math.ceil(Math.max(0, plan.furthestActiveEndBeat) / BEATS_PER_BAR) *
      BEATS_PER_BAR) /
      BEATS_PER_BAR
  ) + 1;

  const canSubmit =
    plan.canApply && (plan.fittingCopies > 0 || switchToFreeJam);

  const handleSubmit = () => {
    if (!canSubmit) return;
    onConfirmAppend({
      repeats,
      placement: plan.placement,
      sectionLabel: sectionLabel.trim() || undefined,
      switchToFreeJam,
    });
    setPlacementOverride(null);
    setSectionLabel("");
    dialogRef.current?.close();
  };

  return (
    <dialog
      ref={dialogRef}
      {...lightDismissAttr}
      data-testid="append-loop-dialog"
      aria-labelledby="append-loop-title"
      onKeyDown={(e) => e.stopPropagation()}
      className="m-auto w-[min(94dvw,34rem)] max-h-[90dvh] rounded-2xl border border-zinc-800 bg-zinc-900 p-0 text-zinc-100 shadow-2xl shadow-black/70 overflow-hidden"
    >
      <div className="flex flex-col max-h-[90dvh]">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-zinc-800 px-5 py-4 bg-zinc-950/60">
          <div className="flex items-center gap-2.5">
            <span className="h-8 w-8 rounded-lg border border-emerald-500/35 bg-emerald-500/15 text-emerald-300 flex items-center justify-center shrink-0">
              <Layers className="h-4 w-4" aria-hidden="true" />
            </span>
            <div>
              <h2
                id="append-loop-title"
                className="text-sm font-bold tracking-tight text-zinc-100"
              >
                Append SyncLoop Section to FreeJam
              </h2>
              <p className="text-[11px] text-zinc-400">
                Chain your {loopBars}-bar groove into a linear FreeJam song arrangement (zero-copy audio reuse)
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            aria-label="Close append loop dialog"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 transition cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4 text-xs">
          {/* Source summary */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3 grid grid-cols-3 gap-2 text-center">
            <div>
              <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                Loop Span
              </div>
              <div className="text-sm font-mono font-semibold text-sky-300">
                {loopBars}b ({plan.loopBeats} beats)
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                Active Clips
              </div>
              <div className="text-sm font-mono font-semibold text-zinc-100">
                {plan.sourceClips.length}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                Contributors
              </div>
              <div className="text-sm font-mono font-semibold text-zinc-100">
                {plan.contributorCount}
              </div>
            </div>
          </div>

          {plan.sourceClips.length === 0 ? (
            <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-3 text-amber-200 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-300" />
              <span>
                Record at least one unmuted clip inside Bars 1–{loopBars} before
                appending this section to FreeJam.
              </span>
            </div>
          ) : (
            <>
              {/* Repeats */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Section Repeats
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {REPEAT_OPTIONS.map((count) => {
                    const active = repeats === count;
                    return (
                      <button
                        key={count}
                        type="button"
                        data-testid={`append-loop-repeats-${count}`}
                        aria-pressed={active}
                        onClick={() => setRepeats(count)}
                        className={`h-9 rounded-lg border font-mono font-semibold inline-flex items-center justify-center gap-1.5 transition cursor-pointer ${
                          active
                            ? "border-emerald-500/50 bg-emerald-500/20 text-emerald-200"
                            : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/70"
                        }`}
                      >
                        <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {count}× ({count * loopBars}b)
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Placement */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Arrangement Placement
                </div>
                <label className="flex items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/50 p-2.5 cursor-pointer hover:border-zinc-700 transition">
                  <input
                    type="radio"
                    name="append-loop-placement"
                    data-testid="append-placement-start"
                    checked={plan.placement === "start-at-bar-1"}
                    onChange={() => setPlacementOverride("start-at-bar-1")}
                    className="mt-0.5 accent-emerald-400 cursor-pointer"
                  />
                  <div>
                    <div className="font-medium text-zinc-100">
                      Start arrangement at Bar 1{" "}
                      {plan.defaultPlacement === "start-at-bar-1" && (
                        <span className="text-[10px] font-normal text-emerald-300">
                          (recommended)
                        </span>
                      )}
                    </div>
                    <p className="text-zinc-400 mt-0.5">
                      Keeps your current Bars 1–{loopBars} as pass 1 and appends{" "}
                      {Math.max(0, repeats - 1)} repeat
                      {repeats - 1 === 1 ? "" : "s"} right after it.
                    </p>
                  </div>
                </label>
                <label className="flex items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/50 p-2.5 cursor-pointer hover:border-zinc-700 transition">
                  <input
                    type="radio"
                    name="append-loop-placement"
                    data-testid="append-placement-end"
                    checked={plan.placement === "append-after-end"}
                    onChange={() => setPlacementOverride("append-after-end")}
                    className="mt-0.5 accent-emerald-400 cursor-pointer"
                  />
                  <div>
                    <div className="font-medium text-zinc-100">
                      Append after Bar {furthestBar} (starts at Bar {nextAppendBar}){" "}
                      {plan.defaultPlacement === "append-after-end" && (
                        <span className="text-[10px] font-normal text-emerald-300">
                          (recommended)
                        </span>
                      )}
                    </div>
                    <p className="text-zinc-400 mt-0.5">
                      Appends {repeats} fresh cop{repeats === 1 ? "y" : "ies"} of
                      this loop onto the end of your existing arrangement.
                    </p>
                  </div>
                </label>
              </div>

              {/* Optional section label */}
              <div className="space-y-1.5">
                <label
                  htmlFor="append-section-label"
                  className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-400"
                >
                  Section Label (optional — prefixed on appended clips)
                </label>
                <input
                  id="append-section-label"
                  data-testid="append-section-label-input"
                  type="text"
                  maxLength={20}
                  value={sectionLabel}
                  onChange={(e) => setSectionLabel(e.target.value)}
                  placeholder="e.g., Verse, Chorus, Solo Vamp…"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500/60 focus:outline-none"
                />
                <div className="flex flex-wrap gap-1">
                  {SECTION_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() =>
                        setSectionLabel((prev) => (prev === preset ? "" : preset))
                      }
                      className={`px-2 py-0.5 rounded-md border text-[10px] font-medium transition cursor-pointer ${
                        sectionLabel === preset
                          ? "border-emerald-500/50 bg-emerald-500/20 text-emerald-200"
                          : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              {/* Switch mode checkbox */}
              <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="append-switch-freejam-checkbox"
                  checked={switchToFreeJam}
                  onChange={(e) => setSwitchToFreeJam(e.target.checked)}
                  className="accent-emerald-400 cursor-pointer"
                />
                <span>Switch room to FreeJam mode immediately after appending</span>
              </label>

              {/* Result preview */}
              <div
                data-testid="append-loop-preview"
                className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-emerald-200 flex items-start gap-2"
              >
                <Radio className="h-4 w-4 shrink-0 mt-0.5 text-emerald-300" />
                <div>
                  <div className="font-semibold">
                    Result: Bars {plan.resultStartBar}–{plan.resultEndBar} ·{" "}
                    {plan.fittingCopies * plan.sourceClips.length} new clip
                    {plan.fittingCopies * plan.sourceClips.length === 1 ? "" : "s"}
                  </div>
                  <p className="text-[11px] text-emerald-100/80 mt-0.5">
                    Every contributor keeps ownership of their own appended clips; audio takes reuse existing OPFS/server hashes instantly.
                  </p>
                </div>
              </div>

              {plan.truncatedByCeiling && (
                <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-300" />
                  <span>
                    Clamped to {plan.fittingCopies} appended cop
                    {plan.fittingCopies === 1 ? "y" : "ies"} to stay within the
                    5:00 FreeJam ceiling ({plan.maxFreeJamBars} bars at {bpm} BPM).
                  </span>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3 bg-zinc-950/60">
          <form method="dialog">
            <button
              type="submit"
              className="rounded-lg border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 px-3.5 py-1.5 text-xs font-medium text-zinc-100 transition cursor-pointer"
            >
              Cancel
            </button>
          </form>
          <button
            type="button"
            data-testid="append-loop-submit"
            disabled={!canSubmit}
            onClick={handleSubmit}
            className="rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed px-4 py-1.5 text-xs font-semibold text-zinc-950 transition cursor-pointer"
          >
            {plan.fittingCopies === 0 && switchToFreeJam
              ? "Open in FreeJam"
              : switchToFreeJam
                ? "Append & Open FreeJam"
                : "Append Section"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
