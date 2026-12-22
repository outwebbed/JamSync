import { useEffect, useRef, useState } from "react";
import { formatBarBeat, type Clip } from "@jamsync/shared";
import { Trash2 } from "lucide-react";

interface TakeSelectorProps {
  laneName: string;
  clips: Clip[];
  onSetClipsMuted: (changes: Record<string, boolean>) => void;
  onDelete: (clipId: string) => void;
}

const BUTTON =
  "px-1.5 py-0.5 rounded border border-zinc-700 hover:bg-zinc-800 cursor-pointer";

/**
 * Lane-header list of every take. Stacked or very short blocks on the timeline
 * can hide their own controls; these are always reachable.
 */
export function TakeSelector({
  laneName,
  clips,
  onSetClipsMuted,
  onDelete,
}: TakeSelectorProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const takes = [...clips].sort(
    (a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)
  );

  return (
    <span ref={rootRef} className="relative inline-block">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        // Space activates the button rather than toggling the transport.
        onKeyDown={(e) => {
          if (e.code === "Space") e.stopPropagation();
        }}
        aria-expanded={open}
        className="uppercase underline decoration-dotted underline-offset-2 text-zinc-300 hover:text-zinc-100 cursor-pointer"
      >
        Takes ({clips.length})
      </button>
      {open && (
        <ul
          aria-label={`Takes on ${laneName}`}
          className="absolute left-0 top-5 z-40 w-72 max-h-56 overflow-y-auto rounded-md border border-zinc-700 bg-zinc-900 p-1 shadow-xl normal-case tracking-normal text-[11px] text-zinc-300"
        >
          {takes.map((clip) => {
            const name = clip.name ?? "Take";
            return (
              <li key={clip.id} className="flex items-center gap-1 px-1 py-0.5">
                <span
                  className={`flex-1 min-w-0 truncate ${clip.muted ? "text-zinc-500" : ""}`}
                >
                  {name} · {formatBarBeat(clip.startBeat)}
                </span>
                <button
                  type="button"
                  aria-pressed={Boolean(clip.muted)}
                  aria-label={`${clip.muted ? "Unmute" : "Mute"} ${name}`}
                  onClick={() => onSetClipsMuted({ [clip.id]: !clip.muted })}
                  className={`${BUTTON} w-14 ${clip.muted ? "text-amber-300" : ""}`}
                >
                  {clip.muted ? "Muted" : "Mute"}
                </button>
                <button
                  type="button"
                  aria-label={`Solo ${name}`}
                  title="Play only this take on this lane"
                  onClick={() =>
                    onSetClipsMuted(
                      Object.fromEntries(
                        clips.map((c) => [c.id, c.id !== clip.id])
                      )
                    )
                  }
                  className={BUTTON}
                >
                  Solo
                </button>
                <button
                  type="button"
                  aria-label={`Delete ${name}`}
                  onClick={() => onDelete(clip.id)}
                  className={`${BUTTON} hover:text-rose-300`}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </span>
  );
}
