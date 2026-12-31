import {
  useEffect,
  useRef,
  type DialogHTMLAttributes,
  type KeyboardEvent,
  type RefObject,
} from "react";
import type { SessionMode } from "@jamsync/shared";
import {
  AlertCircle,
  ArrowRightLeft,
  BookOpen,
  CheckCircle2,
  Clock,
  Info,
  Radio,
  Repeat,
  Sparkles,
  Users,
  X,
} from "lucide-react";

export type CollaborationModeGuideId = "syncloop" | "freejam" | "intervaljam";

export interface ModeGuideSpec {
  id: CollaborationModeGuideId;
  name: string;
  tagline: string;
  shortDesc: string;
  status: "available" | "coming-soon";
  accent: "sky" | "emerald" | "violet";
  whoHearsWhom: string;
  bestFor: string[];
  steps: Array<{ title: string; detail: string }>;
  watchOutTitle: string;
  watchOutBody: string;
}

export const COLLABORATION_MODE_GUIDES: readonly ModeGuideSpec[] = [
  {
    id: "syncloop",
    name: "SyncLoop",
    tagline: "Collaborative Loop Station (2–32 bars)",
    shortDesc:
      "Repeating shared loop where every musician hears everyone else on the next pass.",
    status: "available",
    accent: "sky",
    whoHearsWhom:
      "Everyone hears everyone (Leader & Contributors) locked on Beat 1 of the next loop pass.",
    bestFor: [
      "Tight grooves & beats",
      "Two-way call-and-response",
      "Chord loops & riffs",
      "Building song sections",
    ],
    steps: [
      {
        title: "Pick tempo & loop length",
        detail:
          "Set your shared BPM and choose 2b, 4b, 8b, 16b, or 32b in the Loop selector.",
      },
      {
        title: "Arm your lane & hit Record (R)",
        detail:
          "Choose Continuous (loops keep rolling, newer pass replaces older) or Count-in (1-bar countdown for a single take).",
      },
      {
        title: "Layer & react together on each wrap",
        detail:
          "As each musician finishes a pass, their audio or MIDI enters cleanly on the next Beat 1 with zero mid-pass glitches.",
      },
      {
        title: "Sculpt, chain to FreeJam, & mix locally",
        detail:
          "Use Grid (1/4, 1/8, 1/16) to trim, stretch-loop, or split (Shift+S) clips, click To FreeJam to chain this loop (1×, 2×, or 4×) into a linear song arrangement, and use M / S / Partners mute freely.",
      },
    ],
    watchOutTitle: "How SyncLoop handles new takes",
    watchOutBody:
      "In Continuous mode, each new loop pass automatically mutes your previous pass on the same subtrack so takes don't pile up. Add another +Audio or +MIDI lane under your track to layer multiple parts.",
  },
  {
    id: "freejam",
    name: "FreeJam",
    tagline: "Linear Multi-Track & Overdub (up to 5:00)",
    shortDesc:
      "Linear timeline (up to 5:00) for full songs, backing tracks, transitions, and long uninterrupted solos.",
    status: "available",
    accent: "emerald",
    whoHearsWhom:
      "Foundation / Leader lays down a linear timeline → Contributors listen, follow live, or rewind to Bar 1 to overdub in exact beat-locked sync.",
    bestFor: [
      "Full 3–5 min songs",
      "Song transitions & fills",
      "Backing tracks & stems",
      "Uninterrupted linear solos",
    ],
    steps: [
      {
        title: "Choose your recording segment size (Rec Seg)",
        detail:
          "Pick 1b–8b in the green Rec Seg bar to stream completed measure clips as you play (held MIDI notes sustain seamlessly across bar lines), or pick Unbounded for one continuous clip saved on Stop.",
      },
      {
        title: "Establish a linear foundation",
        detail:
          "One musician (or an imported .jamsync drum/backing track) lays down the linear groove and transitions from Bar 1 onward.",
      },
      {
        title: "Overdub in exact sync",
        detail:
          "Contributors press Play or jump back to Bar 1.1 (Shift+Space) and hit Record on their own lane to layer locked keys, guitar, or vocals over the entire song.",
      },
      {
        title: "Slice & arrange on the Grid",
        detail:
          "Use Grid (1/4, 1/8, 1/16) to drag clip edges, split (Shift+S) into sub-measure snippets, or Shift+Click multiple clips to Merge them back together.",
      },
    ],
    watchOutTitle: "Linear timeline vs. two-way live call-and-response",
    watchOutBody:
      "Because linear tracks do not loop, time-shifted live-feed auditions automatically pause while you are actively recording linearly so your takes stay locked to the canonical timeline. For full songs, let the anchor lay down the foundation (or chain sections from SyncLoop via To FreeJam) and rewind to Bar 1 between overdub passes — or use SyncLoop (and upcoming IntervalJam) for simultaneous two-way call-and-response.",
  },
  {
    id: "intervaljam",
    name: "IntervalJam",
    tagline: "NINJAM-Style 2-Way Live Improv (4b / 8b / 16b cycles)",
    shortDesc:
      "Endless two-way live jamming where everyone—including the Leader—hears everyone else delayed by 1 harmonic cycle.",
    status: "coming-soon",
    accent: "violet",
    whoHearsWhom:
      "Everyone—including the Leader—hears all other musicians live, delayed by exactly 1 full harmonic cycle so interplay stays rhythmically & harmonically locked.",
    bestFor: [
      "Cold live improv jams",
      "Jazz / funk vamps",
      "12-bar blues & lo-fi",
      "Real-time 2-way interplay",
    ],
    steps: [
      {
        title: "Agree on a repeating harmonic cycle",
        detail:
          "Pick a shared 4b, 8b, or 16b interval (for example, an 8-bar vamp or chord cycle) that everyone plays over continuously for up to 5 minutes.",
      },
      {
        title: "Start together on Interval 1",
        detail:
          "All musicians press Record without worrying about who leads. Nothing is overwritten—every cycle appends linearly to the session.",
      },
      {
        title: "React to everyone's previous cycle live",
        detail:
          "During Interval 2, every player hears everyone else's Interval 1 locked cleanly to Beat 1 and improvises in response; Interval 3 plays Interval 2, and so on.",
      },
      {
        title: "Play back or export 'As-Heard' or 'Canonical'",
        detail:
          "After jamming, toggle As-Heard Mix to audition the exact 1-interval shifted interplay you reacted to live, or export stems directly.",
      },
    ],
    watchOutTitle: "Coming soon on the JamSync roadmap",
    watchOutBody:
      "IntervalJam is tracked in our 3-mode collaboration roadmap (Issue #54) and builds on top of SyncLoop and FreeJam. Until it launches, use SyncLoop (4b–16b) for real-time two-way call-and-response.",
  },
];

interface ModeHelpDialogProps {
  dialogRef: RefObject<HTMLDialogElement | null>;
  selectedMode: CollaborationModeGuideId;
  activeSessionMode: SessionMode;
  recordBusy?: boolean;
  onSelectMode: (mode: CollaborationModeGuideId) => void;
  onSwitchSessionMode?: (mode: SessionMode) => void;
}

const lightDismissAttr = {
  closedby: "any",
} as unknown as DialogHTMLAttributes<HTMLDialogElement>;

function ModeIcon({
  mode,
  className,
}: {
  mode: CollaborationModeGuideId;
  className?: string;
}) {
  if (mode === "syncloop") return <Repeat className={className} aria-hidden="true" />;
  if (mode === "freejam") return <Radio className={className} aria-hidden="true" />;
  return <Clock className={className} aria-hidden="true" />;
}

export function ModeHelpDialog({
  dialogRef,
  selectedMode,
  activeSessionMode,
  recordBusy = false,
  onSelectMode,
  onSwitchSessionMode,
}: ModeHelpDialogProps) {
  const tabRefs = useRef<Record<CollaborationModeGuideId, HTMLButtonElement | null>>({
    syncloop: null,
    freejam: null,
    intervaljam: null,
  });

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

  const currentGuide =
    COLLABORATION_MODE_GUIDES.find((g) => g.id === selectedMode) ??
    COLLABORATION_MODE_GUIDES[0]!;

  const isViewingActive =
    currentGuide.status === "available" && currentGuide.id === activeSessionMode;

  const canSwitchToViewed =
    currentGuide.status === "available" &&
    currentGuide.id !== activeSessionMode &&
    Boolean(onSwitchSessionMode);

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const ids = COLLABORATION_MODE_GUIDES.map((g) => g.id);
    const idx = ids.indexOf(selectedMode);
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % ids.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + ids.length) % ids.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = ids.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextId = ids[nextIdx]!;
    onSelectMode(nextId);
    tabRefs.current[nextId]?.focus();
  };

  const accentBadge =
    currentGuide.accent === "sky"
      ? "border-sky-500/40 bg-sky-500/15 text-sky-300"
      : currentGuide.accent === "emerald"
        ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
        : "border-violet-500/40 bg-violet-500/15 text-violet-300";

  const accentStepNum =
    currentGuide.accent === "sky"
      ? "border-sky-500/40 bg-sky-500/15 text-sky-300"
      : currentGuide.accent === "emerald"
        ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
        : "border-violet-500/40 bg-violet-500/15 text-violet-300";

  return (
    <dialog
      ref={dialogRef}
      {...lightDismissAttr}
      data-testid="mode-help-dialog"
      aria-labelledby="mode-help-dialog-title"
      onKeyDown={(e) => e.stopPropagation()}
      className="m-auto w-[min(94dvw,44rem)] max-h-[90dvh] rounded-2xl border border-zinc-800 bg-zinc-900 p-0 text-zinc-100 shadow-2xl shadow-black/70 overflow-hidden"
    >
      <div className="flex flex-col max-h-[90dvh]">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-zinc-800 px-5 py-4 bg-zinc-950/60">
          <div className="flex items-center gap-3">
            <span
              className={`h-9 w-9 rounded-xl border flex items-center justify-center shrink-0 ${accentBadge}`}
            >
              <BookOpen className="h-5 w-5" aria-hidden="true" />
            </span>
            <div>
              <h1
                id="mode-help-dialog-title"
                className="text-base font-bold tracking-tight text-zinc-100 leading-none"
              >
                JamSync Collaboration Modes Guide
              </h1>
              <p className="mt-1 text-xs text-zinc-400">
                Choose the right jamming workflow for looping, linear overdubbing, or two-way live improv.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            aria-label="Close mode guide dialog"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 transition cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* 3-Mode Selector Tabs */}
        <div
          role="tablist"
          aria-label="JamSync collaboration modes"
          className="grid grid-cols-3 gap-1.5 border-b border-zinc-800 bg-zinc-950/40 p-2.5"
        >
          {COLLABORATION_MODE_GUIDES.map((guide) => {
            const selected = guide.id === selectedMode;
            const isActiveRoomMode =
              guide.status === "available" && guide.id === activeSessionMode;
            const activeTabStyle =
              guide.accent === "sky"
                ? "bg-sky-500/20 text-sky-200 border-sky-500/50"
                : guide.accent === "emerald"
                  ? "bg-emerald-500/20 text-emerald-200 border-emerald-500/50"
                  : "bg-violet-500/20 text-violet-200 border-violet-500/50";
            return (
              <button
                key={guide.id}
                ref={(el) => {
                  tabRefs.current[guide.id] = el;
                }}
                type="button"
                role="tab"
                id={`mode-tab-${guide.id}`}
                data-testid={`mode-help-tab-${guide.id}`}
                aria-selected={selected}
                aria-controls={`mode-panel-${guide.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => onSelectMode(guide.id)}
                onKeyDown={handleTabKeyDown}
                className={`rounded-xl border px-2.5 py-2 text-left transition cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 ${
                  selected
                    ? activeTabStyle
                    : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/70"
                }`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                    <ModeIcon mode={guide.id} className="h-3.5 w-3.5 shrink-0" />
                    <span>{guide.name}</span>
                  </span>
                  {isActiveRoomMode ? (
                    <span className="rounded-full bg-zinc-950/80 border border-current/35 px-1.5 py-0 text-[9px] font-semibold uppercase tracking-wide">
                      Active
                    </span>
                  ) : guide.status === "coming-soon" ? (
                    <span className="rounded-full bg-violet-500/15 border border-violet-500/35 px-1.5 py-0 text-[9px] font-semibold uppercase tracking-wide text-violet-300">
                      Soon
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 text-[10px] leading-snug opacity-80 line-clamp-1">
                  {guide.tagline}
                </p>
              </button>
            );
          })}
        </div>

        {/* Active Mode Guide Panel */}
        <div
          id={`mode-panel-${currentGuide.id}`}
          role="tabpanel"
          aria-labelledby={`mode-tab-${currentGuide.id}`}
          tabIndex={0}
          className="flex-1 overflow-y-auto px-5 py-4 space-y-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-400"
        >
          {/* Mode Summary Header */}
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold text-zinc-100">
                  {currentGuide.name}
                </h2>
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${accentBadge}`}
                >
                  {isViewingActive ? (
                    <>
                      <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                      <span>Currently active in this room</span>
                    </>
                  ) : currentGuide.status === "coming-soon" ? (
                    <>
                      <Sparkles className="h-3 w-3" aria-hidden="true" />
                      <span>Planned · Roadmap</span>
                    </>
                  ) : (
                    <span>Available now</span>
                  )}
                </span>
              </div>
              <p className="mt-1 text-xs text-zinc-300 leading-relaxed">
                {currentGuide.shortDesc}
              </p>
            </div>
          </div>

          {/* Who hears whom live? */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5 space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-300">
              <Users className="h-3.5 w-3.5 text-sky-400 shrink-0" aria-hidden="true" />
              <span>Who Hears Whom Live?</span>
            </div>
            <p className="text-xs text-zinc-200 leading-relaxed">
              {currentGuide.whoHearsWhom}
            </p>
            <div className="pt-1 flex flex-wrap gap-1.5">
              {currentGuide.bestFor.map((tag) => (
                <span
                  key={tag}
                  className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[10px] font-medium text-zinc-300"
                >
                  {tag}
                </span>
              ))}
            </div>
          </div>

          {/* Step-by-step guide */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              <Info className="h-3.5 w-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
              <span>How to Use {currentGuide.name} Effectively</span>
            </div>
            <ol className="space-y-2">
              {currentGuide.steps.map((step, i) => (
                <li
                  key={step.title}
                  className="flex items-start gap-3 rounded-xl border border-zinc-800/80 bg-zinc-950/50 p-3 text-xs"
                >
                  <span
                    className={`h-5 w-5 rounded-full border text-[11px] font-mono font-bold flex items-center justify-center shrink-0 mt-0.5 ${accentStepNum}`}
                  >
                    {i + 1}
                  </span>
                  <div className="min-w-0">
                    <div className="font-semibold text-zinc-100">
                      {step.title}
                    </div>
                    <p className="mt-0.5 text-zinc-400 leading-relaxed">
                      {step.detail}
                    </p>
                  </div>
                </li>
              ))}
            </ol>
          </div>

          {/* Watch Out / Honest Guidance Callout */}
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 flex items-start gap-2.5 text-xs">
            <AlertCircle
              className="h-4 w-4 text-amber-300 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="font-semibold text-amber-200">
                {currentGuide.watchOutTitle}
              </div>
              <p className="mt-0.5 text-amber-100/85 leading-relaxed">
                {currentGuide.watchOutBody}
              </p>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 px-5 py-3 bg-zinc-950/60">
          <div className="text-[11px] text-zinc-400">
            Click the <span className="font-semibold text-zinc-200">?</span> next to
            SyncLoop / FreeJam anytime to open this guide for your current mode.
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {canSwitchToViewed && (
              <button
                type="button"
                data-testid={`mode-help-switch-${currentGuide.id}`}
                disabled={recordBusy}
                onClick={() => {
                  onSwitchSessionMode?.(currentGuide.id as SessionMode);
                  dialogRef.current?.close();
                }}
                title={
                  recordBusy
                    ? "Stop recording before switching session mode"
                    : `Switch room to ${currentGuide.name} mode`
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-50 disabled:cursor-not-allowed px-3 py-1.5 text-xs font-semibold text-emerald-200 transition cursor-pointer"
              >
                <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Switch to {currentGuide.name}</span>
              </button>
            )}
            <form method="dialog">
              <button
                type="submit"
                autoFocus
                className="rounded-lg border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 px-3.5 py-1.5 text-xs font-medium text-zinc-100 transition cursor-pointer"
              >
                Close
              </button>
            </form>
          </div>
        </div>
      </div>
    </dialog>
  );
}
