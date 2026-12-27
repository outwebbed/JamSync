import { useCallback, useEffect, useRef, type PointerEvent } from "react";
import { Keyboard, Piano, X } from "lucide-react";
import { KEYBOARD_MAP, synthManager } from "../audio/synth";
import { useLocalStore } from "../store/useLocalStore";

export function VirtualKeyboard() {
  const activeMidiNotes = useLocalStore((s) => s.activeMidiNotes);
  const midiDeviceName = useLocalStore((s) => s.midiDeviceName);
  const setShowSynthKeyboard = useLocalStore((s) => s.setShowSynthKeyboard);
  const activePointersRef = useRef<Map<number, string>>(new Map());

  const releasePointer = useCallback((pointerId: number) => {
    const active = activePointersRef.current;
    const note = active.get(pointerId);
    if (!note) return;
    active.delete(pointerId);

    // Keep note sustaining if another touch/pointer is still holding the same key.
    for (const remainingNote of active.values()) {
      if (remainingNote === note) return;
    }
    synthManager.noteOff(note);
  }, []);

  const releaseAllPointers = useCallback(() => {
    const active = activePointersRef.current;
    if (active.size === 0) return;
    const notesToRelease = new Set(active.values());
    active.clear();
    for (const note of notesToRelease) {
      synthManager.noteOff(note);
    }
  }, []);

  const pressPointer = useCallback(
    (e: PointerEvent<HTMLButtonElement>, note: string) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      e.stopPropagation();
      const active = activePointersRef.current;
      if (active.has(e.pointerId)) {
        releasePointer(e.pointerId);
      }
      let alreadyHeld = false;
      for (const heldNote of active.values()) {
        if (heldNote === note) {
          alreadyHeld = true;
          break;
        }
      }
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic or already-ended pointers can reject capture; release handlers still fire.
      }
      active.set(e.pointerId, note);
      if (!alreadyHeld) {
        void synthManager.noteOn(note, 0.85);
      }
    },
    [releasePointer]
  );

  // Release all held touch/pointer entries on blur, tab hide, or unmount so no
  // stale pointer ID can later suppress noteOff() after returning to the app.
  useEffect(() => {
    const onBlur = () => releaseAllPointers();
    const onVisibilityChange = () => {
      if (document.hidden) releaseAllPointers();
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      releaseAllPointers();
    };
  }, [releaseAllPointers]);

  const whiteKeys = KEYBOARD_MAP.filter((k) => !k.isSharp);
  const blackKeyPositions: Record<string, number> = {
    "C#4": 0,
    "D#4": 1,
    "F#4": 3,
    "G#4": 4,
    "A#4": 5,
  };
  const blackKeys = KEYBOARD_MAP.filter((k) => k.isSharp);

  return (
    <div className="w-full max-w-full border-t border-zinc-800 bg-zinc-900/95 backdrop-blur px-3 sm:px-4 py-3">
      <div className="max-w-3xl mx-auto">
        <div className="flex items-center justify-between gap-2 mb-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-violet-300">
              <Piano className="h-3.5 w-3.5 shrink-0" />
              Built-in PolySynth (C4–C5)
            </span>
            <span className="hidden sm:inline-flex items-center gap-1 text-zinc-400">
              <Keyboard className="h-3.5 w-3.5" />
              Keys: <span className="font-mono text-zinc-300">A W S E D F T G Y H U J K</span>
            </span>
            {midiDeviceName && (
              <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px]">
                MIDI: {midiDeviceName}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setShowSynthKeyboard(false)}
            className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 cursor-pointer"
            title="Hide synth keyboard"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Piano Keyboard */}
        <div
          onContextMenu={(e) => e.preventDefault()}
          className="relative h-28 select-none touch-none"
        >
          {/* White keys */}
          <div className="grid grid-cols-8 h-full gap-1">
            {whiteKeys.map((spec) => {
              const active = activeMidiNotes.includes(spec.note);
              return (
                <button
                  key={spec.note}
                  type="button"
                  data-note={spec.note}
                  onPointerDown={(e) => pressPointer(e, spec.note)}
                  onPointerUp={(e) => {
                    e.stopPropagation();
                    releasePointer(e.pointerId);
                  }}
                  onPointerCancel={(e) => {
                    e.stopPropagation();
                    releasePointer(e.pointerId);
                  }}
                  onLostPointerCapture={(e) => {
                    releasePointer(e.pointerId);
                  }}
                  onContextMenu={(e) => e.preventDefault()}
                  className={`relative rounded-b-lg border flex flex-col items-center justify-end pb-2 transition cursor-pointer ${
                    active
                      ? "bg-violet-300 border-violet-400 text-zinc-950 translate-y-0.5"
                      : "bg-zinc-100 hover:bg-zinc-200 border-zinc-400 text-zinc-800"
                  }`}
                >
                  <span className="text-[11px] font-bold font-mono uppercase">
                    {spec.key}
                  </span>
                  <span className="text-[10px] opacity-60">{spec.note}</span>
                </button>
              );
            })}
          </div>

          {/* Black keys positioned over white key boundaries */}
          {blackKeys.map((spec) => {
            const whiteIdx = blackKeyPositions[spec.note] ?? 0;
            const leftPct = ((whiteIdx + 1) / whiteKeys.length) * 100;
            const active = activeMidiNotes.includes(spec.note);
            return (
              <button
                key={spec.note}
                type="button"
                data-note={spec.note}
                style={{ left: `${leftPct}%` }}
                onPointerDown={(e) => pressPointer(e, spec.note)}
                onPointerUp={(e) => {
                  e.stopPropagation();
                  releasePointer(e.pointerId);
                }}
                onPointerCancel={(e) => {
                  e.stopPropagation();
                  releasePointer(e.pointerId);
                }}
                onLostPointerCapture={(e) => {
                  releasePointer(e.pointerId);
                }}
                onContextMenu={(e) => e.preventDefault()}
                className={`absolute top-0 -translate-x-1/2 w-[8.5%] h-[62%] z-10 rounded-b-md border flex flex-col items-center justify-end pb-1.5 transition cursor-pointer ${
                  active
                    ? "bg-violet-500 border-violet-300 text-white"
                    : "bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-zinc-200 shadow-lg"
                }`}
              >
                <span className="text-[10px] font-mono font-bold uppercase">
                  {spec.key}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
