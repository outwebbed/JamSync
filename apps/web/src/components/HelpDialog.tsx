import { useEffect, type DialogHTMLAttributes, type RefObject } from "react";
import type { SessionMode } from "@jamsync/shared";
import {
  ArrowUpRight,
  BookOpen,
  Clock,
  HelpCircle,
  Keyboard,
  Lightbulb,
  Radio,
  Repeat,
  X,
} from "lucide-react";
import { QUICK_TIPS, SHORTCUT_SECTIONS } from "../shortcuts";
import {
  COLLABORATION_MODE_GUIDES,
  type CollaborationModeGuideId,
} from "./ModeHelpDialog";

interface HelpDialogProps {
  dialogRef: RefObject<HTMLDialogElement | null>;
  shortcutsEnabled: boolean;
  onToggleShortcutsEnabled: () => void;
  activeSessionMode?: SessionMode;
  onOpenModeHelp?: (mode: CollaborationModeGuideId) => void;
}

const lightDismissAttr = {
  closedby: "any",
} as unknown as DialogHTMLAttributes<HTMLDialogElement>;

function KeyCombo({ keys }: { keys: string[] }) {
  if (keys.length > 4) {
    return (
      <kbd className="inline-flex items-center rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-zinc-200 shadow-inner">
        {keys.join(" ")}
      </kbd>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 shrink-0">
      {keys.map((k, i) => (
        <span key={`${k}-${i}`} className="inline-flex items-center gap-1">
          {i > 0 && <span className="text-[10px] text-zinc-400">+</span>}
          <kbd className="inline-flex min-w-[22px] items-center justify-center rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-zinc-100 shadow-inner">
            {k}
          </kbd>
        </span>
      ))}
    </span>
  );
}

export function HelpDialog({
  dialogRef,
  shortcutsEnabled,
  onToggleShortcutsEnabled,
  activeSessionMode = "syncloop",
  onOpenModeHelp,
}: HelpDialogProps) {
  // Fallback for browsers without native <dialog closedby="any"> support (e.g., Safari).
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

  return (
    <dialog
      ref={dialogRef}
      {...lightDismissAttr}
      data-testid="help-dialog"
      aria-labelledby="help-dialog-title"
      onKeyDown={(event) => {
        if (event.key !== "?") event.stopPropagation();
      }}
      className="m-auto w-[min(94dvw,44rem)] max-h-[90dvh] rounded-2xl border border-zinc-800 bg-zinc-900 p-0 text-zinc-100 shadow-2xl shadow-black/70 overflow-hidden"
    >
      <div className="flex flex-col max-h-[90dvh]">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-zinc-800 px-5 py-4 bg-zinc-950/60">
          <div className="flex items-center gap-3">
            <span className="h-9 w-9 rounded-xl border border-sky-500/35 bg-sky-500/15 text-sky-300 flex items-center justify-center shrink-0">
              <HelpCircle className="h-5 w-5" aria-hidden="true" />
            </span>
            <div>
              <h1
                id="help-dialog-title"
                className="text-base font-bold tracking-tight text-zinc-100 leading-none"
              >
                Keyboard Shortcuts &amp; Quick Tips
              </h1>
              <p className="mt-1 text-xs text-zinc-400">
                All transport &amp; mix toggles are designed to stay clear of the QWERTY synth keys.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            aria-label="Close help dialog"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 transition cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* User-controlled shortcuts toggle (WCAG 2.1.4 character key shortcuts) */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/80 px-5 py-2.5 bg-zinc-900 text-xs">
          <div className="min-w-0">
            <div className="font-medium text-zinc-100">
              Global keyboard shortcuts
            </div>
            <p className="text-[11px] text-zinc-400">
              Turn off to prevent accidental triggers (e.g., speech input). The Help button stays accessible.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={shortcutsEnabled}
            data-testid="toggle-shortcuts-switch"
            onClick={onToggleShortcutsEnabled}
            className={`inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 ${
              shortcutsEnabled
                ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                : "border-zinc-700 bg-zinc-950 text-zinc-300 hover:bg-zinc-800"
            }`}
          >
            <span
              aria-hidden="true"
              className={`h-2 w-2 rounded-full ${
                shortcutsEnabled ? "bg-emerald-400" : "bg-zinc-500"
              }`}
            />
            <span>{shortcutsEnabled ? "Enabled" : "Disabled"}</span>
          </button>
        </div>

        {/* Scrollable body (focusable region so keyboard users can scroll on every browser) */}
        <div
          tabIndex={0}
          role="region"
          aria-label="Keyboard shortcuts and quick tips"
          className="flex-1 overflow-y-auto px-5 py-4 space-y-5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-400"
        >
          {/* Clickable Collaboration Mode Guides */}
          {onOpenModeHelp && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-emerald-300">
                  <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Collaboration Mode Guides</span>
                </div>
                <span className="text-[11px] text-zinc-400">
                  Click any mode for step-by-step instructions
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {COLLABORATION_MODE_GUIDES.map((guide) => {
                  const isActive =
                    guide.status === "available" &&
                    guide.id === activeSessionMode;
                  const borderAccent = isActive
                    ? guide.accent === "sky"
                      ? "border-sky-500/50 bg-sky-500/10"
                      : "border-emerald-500/50 bg-emerald-500/10"
                    : "border-zinc-800/90 bg-zinc-950/60 hover:border-zinc-700 hover:bg-zinc-900/90";
                  return (
                    <button
                      key={guide.id}
                      type="button"
                      data-testid={`help-mode-card-${guide.id}`}
                      onClick={() => {
                        dialogRef.current?.close();
                        onOpenModeHelp(guide.id);
                      }}
                      className={`group rounded-xl border p-3 text-left transition cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 ${borderAccent}`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-100">
                          {guide.id === "syncloop" ? (
                            <Repeat className="h-3.5 w-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                          ) : guide.id === "freejam" ? (
                            <Radio className="h-3.5 w-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
                          ) : (
                            <Clock className="h-3.5 w-3.5 text-violet-400 shrink-0" aria-hidden="true" />
                          )}
                          <span>{guide.name}</span>
                        </span>
                        {isActive ? (
                          <span className="rounded-full bg-zinc-950/90 border border-emerald-500/40 px-1.5 py-0 text-[9px] font-semibold uppercase text-emerald-300">
                            Active
                          </span>
                        ) : guide.status === "coming-soon" ? (
                          <span className="rounded-full bg-violet-500/15 border border-violet-500/35 px-1.5 py-0 text-[9px] font-semibold uppercase text-violet-300">
                            Soon
                          </span>
                        ) : (
                          <ArrowUpRight
                            className="h-3.5 w-3.5 text-zinc-500 group-hover:text-zinc-200 transition shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </div>
                      <p className="mt-1.5 text-[11px] text-zinc-400 leading-snug">
                        {guide.shortDesc}
                      </p>
                      <span className="mt-2 inline-flex items-center gap-1 text-[10px] font-semibold text-sky-300 group-hover:text-sky-200">
                        <span>Open guide</span>
                        <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Shortcuts sections */}
          <div className="space-y-4">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-sky-400">
              <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Keyboard Shortcuts</span>
            </div>

            {SHORTCUT_SECTIONS.map((section) => (
              <div key={section.title} className="space-y-1.5">
                <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  {section.title}
                </h2>
                <div className="rounded-xl border border-zinc-800/90 bg-zinc-950/60 divide-y divide-zinc-800/70">
                  {section.items.map((item) => (
                    <div
                      key={item.id}
                      className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <span className="font-medium text-zinc-100">
                          {item.label}
                        </span>
                        <span className="text-zinc-400"> — {item.description}</span>
                      </div>
                      <div className="inline-flex items-center gap-1.5 shrink-0">
                        <KeyCombo keys={item.keys} />
                        {item.altKeys && (
                          <>
                            <span className="text-[10px] text-zinc-400">or</span>
                            <KeyCombo keys={item.altKeys} />
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {/* Quick Tips */}
          <div className="space-y-2 border-t border-zinc-800/80 pt-4">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-amber-300">
              <Lightbulb className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Quick Tips</span>
            </div>
            <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {QUICK_TIPS.map((tip) => (
                <li
                  key={tip.title}
                  className="rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-3 text-xs"
                >
                  <div className="font-semibold text-zinc-100">{tip.title}</div>
                  <p className="mt-1 text-zinc-400 leading-relaxed">{tip.body}</p>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-zinc-800 px-5 py-3 bg-zinc-950/60">
          <span className="text-[11px] text-zinc-400">
            {shortcutsEnabled ? (
              <>
                Press{" "}
                <kbd className="rounded border border-zinc-700 bg-zinc-900 px-1 py-0.5 font-mono text-[10px] text-zinc-200">
                  ?
                </kbd>{" "}
                anytime to toggle this guide.
              </>
            ) : (
              "Global shortcuts are currently disabled. Click Help anytime to re-enable."
            )}
          </span>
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
    </dialog>
  );
}
