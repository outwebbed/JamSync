import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type PointerEvent,
} from "react";
import {
  ChevronLeft,
  ChevronRight,
  Keyboard,
  Piano,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  KEYBOARD_LAYOUTS,
  KEYBOARD_VIEW_SIZES,
  MAX_KEYBOARD_OCTAVE_SHIFT,
  MIN_KEYBOARD_OCTAVE_SHIFT,
  getKeyboardKeys,
  midiNumberToNoteName,
  type KeyboardKeySpec,
  type KeyboardViewSize,
} from "../audio/keyboardLayout";
import { externalBridge } from "../audio/midiBridge";
import { synthManager } from "../audio/synth";
import { useLocalStore } from "../store/useLocalStore";

const CONTAINER_MAX_WIDTH: Record<KeyboardViewSize, string> = {
  13: "max-w-3xl",
  26: "max-w-5xl",
  39: "max-w-7xl",
  52: "max-w-full",
  65: "max-w-full",
};

const MIN_WHITE_KEY_PX: Record<KeyboardViewSize, number> = {
  13: 40,
  26: 36,
  39: 32,
  52: 28,
  65: 26,
};

interface PositionedBlackKey {
  spec: KeyboardKeySpec;
  leftPct: number;
}

export function VirtualKeyboard() {
  const activeMidiNotes = useLocalStore((s) => s.activeMidiNotes);
  const midiDeviceName = useLocalStore((s) => s.midiDeviceName);
  const setShowSynthKeyboard = useLocalStore((s) => s.setShowSynthKeyboard);
  const keyboardKeyCount = useLocalStore((s) => s.keyboardKeyCount);
  const setKeyboardKeyCount = useLocalStore((s) => s.setKeyboardKeyCount);
  const keyboardOctaveShift = useLocalStore((s) => s.keyboardOctaveShift);
  const setKeyboardOctaveShift = useLocalStore((s) => s.setKeyboardOctaveShift);
  const bridge = useSyncExternalStore(
    externalBridge.subscribe,
    externalBridge.getSnapshot
  );

  const activePointersRef = useRef<Map<number, string>>(new Map());
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);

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

  // Roving-tabindex fallback for browsers without native HTML `focusgroup`.
  useEffect(() => {
    const bar = toolbarRef.current;
    if (!bar || "focusGroup" in HTMLElement.prototype) return;

    const getItems = () =>
      Array.from(bar.querySelectorAll<HTMLButtonElement>("button"));

    const items = getItems();
    items.forEach((btn, idx) => {
      btn.tabIndex = idx === 0 ? 0 : -1;
    });

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLButtonElement | null;
      const currentItems = getItems();
      if (!target || !currentItems.includes(target)) return;
      currentItems.forEach((btn) => {
        btn.tabIndex = btn === target ? 0 : -1;
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const currentItems = getItems();
      const activeIdx = currentItems.indexOf(
        document.activeElement as HTMLButtonElement
      );
      if (activeIdx === -1) return;

      const rtl = getComputedStyle(bar).direction === "rtl";
      let nextIdx: number | null = null;
      if (e.key === "ArrowRight") {
        nextIdx =
          (activeIdx + (rtl ? -1 : 1) + currentItems.length) %
          currentItems.length;
      } else if (e.key === "ArrowLeft") {
        nextIdx =
          (activeIdx + (rtl ? 1 : -1) + currentItems.length) %
          currentItems.length;
      } else if (e.key === "Home") {
        nextIdx = 0;
      } else if (e.key === "End") {
        nextIdx = currentItems.length - 1;
      }

      if (nextIdx !== null) {
        e.preventDefault();
        const nextBtn = currentItems[nextIdx];
        if (nextBtn) {
          currentItems.forEach((btn) => {
            btn.tabIndex = btn === nextBtn ? 0 : -1;
          });
          nextBtn.focus();
        }
      }
    };

    bar.addEventListener("focusin", onFocusIn);
    bar.addEventListener("keydown", onKeyDown);
    return () => {
      bar.removeEventListener("focusin", onFocusIn);
      bar.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const layout = KEYBOARD_LAYOUTS[keyboardKeyCount];
  const allKeys = useMemo(
    () => getKeyboardKeys(keyboardKeyCount, keyboardOctaveShift),
    [keyboardKeyCount, keyboardOctaveShift]
  );

  const { whiteKeys, blackKeys } = useMemo(() => {
    const whites: KeyboardKeySpec[] = [];
    const blackRaw: Array<{ spec: KeyboardKeySpec; boundaryIndex: number }> = [];
    let whiteCount = 0;
    for (const spec of allKeys) {
      if (spec.isSharp) {
        blackRaw.push({ spec, boundaryIndex: whiteCount });
      } else {
        whites.push(spec);
        whiteCount += 1;
      }
    }
    const positionedBlacks: PositionedBlackKey[] = blackRaw.map(
      ({ spec, boundaryIndex }) => ({
        spec,
        leftPct: (boundaryIndex / Math.max(1, whites.length)) * 100,
      })
    );
    return { whiteKeys: whites, blackKeys: positionedBlacks };
  }, [allKeys]);

  // Center the active QWERTY home note (C4 at shift 0, shifting with octave)
  // inside the horizontal scroller when switching key count or octave shift so
  // wide 39/52/65-key views open focused on the playable register.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (scroller.scrollWidth <= scroller.clientWidth) {
      scroller.scrollLeft = 0;
      return;
    }
    const anchorNote = midiNumberToNoteName(60 + keyboardOctaveShift * 12);
    const targetKey =
      scroller.querySelector<HTMLElement>(`[data-note="${anchorNote}"]`) ??
      scroller.querySelector<HTMLElement>('[data-note="C4"]');
    if (!targetKey) return;
    const targetLeft =
      targetKey.offsetLeft +
      targetKey.offsetWidth / 2 -
      scroller.clientWidth / 2;
    scroller.scrollLeft = Math.max(0, targetLeft);
  }, [keyboardKeyCount, keyboardOctaveShift]);

  const blackWidthPct = (0.62 / Math.max(1, whiteKeys.length)) * 100;
  const minKeybedWidthPx = whiteKeys.length * MIN_WHITE_KEY_PX[keyboardKeyCount];
  const isDense = keyboardKeyCount >= 52;
  const isCompact = keyboardKeyCount >= 39;
  const homeANote = midiNumberToNoteName(60 + keyboardOctaveShift * 12);
  const canShiftDown = keyboardOctaveShift > MIN_KEYBOARD_OCTAVE_SHIFT;
  const canShiftUp = keyboardOctaveShift < MAX_KEYBOARD_OCTAVE_SHIFT;

  const stopSpace = (e: React.KeyboardEvent) => {
    if (e.code === "Space") e.stopPropagation();
  };

  return (
    <div
      data-testid="virtual-keyboard"
      data-key-count={keyboardKeyCount}
      data-octave-shift={keyboardOctaveShift}
      className="w-full max-w-full border-t border-zinc-800 bg-zinc-900/95 backdrop-blur px-3 sm:px-4 py-2.5"
    >
      <div className={`${CONTAINER_MAX_WIDTH[keyboardKeyCount]} mx-auto`}>
        {/* Header + Controls Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-violet-300">
              <Piano className="h-3.5 w-3.5 shrink-0" />
              <span>PolySynth</span>
              <span
                data-testid="keyboard-range-label"
                className="px-1.5 py-0.5 rounded bg-zinc-800/90 border border-zinc-700/80 font-mono text-[10px] text-zinc-200"
              >
                {layout.rangeLabel} · {keyboardKeyCount} keys
              </span>
            </span>
            <span className="hidden lg:inline-flex items-center gap-1 text-zinc-400">
              <Keyboard className="h-3.5 w-3.5 shrink-0" />
              <span>
                <span className="font-mono text-zinc-300">Z–M / 1–6</span> low ·{" "}
                <span className="font-mono text-zinc-300">A–K / W–U</span> mid ·{" "}
                <span className="font-mono text-zinc-300">L–\ / O–[</span> high ·{" "}
                <span className="font-mono text-zinc-300">- / =</span> oct
              </span>
            </span>
            {midiDeviceName && (
              <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px]">
                MIDI In: {midiDeviceName}
              </span>
            )}
            {bridge.bridgeActive && (
              <button
                type="button"
                data-testid="keyboard-polysynth-mute-toggle"
                aria-pressed={bridge.muteLocalSynth}
                onClick={() =>
                  externalBridge.setMuteLocalSynth(!bridge.muteLocalSynth)
                }
                onKeyDown={stopSpace}
                title={
                  bridge.muteLocalSynth
                    ? "Built-in PolySynth tones are muted while VST Bridge is active so they don't stack over your VST — click to unmute"
                    : "Built-in PolySynth tones are audible alongside VST Bridge — click to mute"
                }
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-medium transition cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-400 ${
                  bridge.muteLocalSynth
                    ? "bg-emerald-500/15 border-emerald-500/35 text-emerald-200 hover:bg-emerald-500/25"
                    : "bg-sky-500/15 border-sky-500/35 text-sky-200 hover:bg-sky-500/25"
                }`}
              >
                {bridge.muteLocalSynth ? (
                  <VolumeX className="h-3 w-3 shrink-0" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                )}
                <span>
                  {bridge.midiOutputName
                    ? `${bridge.midiOutputName} · `
                    : "VST Bridge · "}
                  Mute PolySynth
                </span>
                <span
                  aria-hidden="true"
                  className="rounded px-1 text-[10px] font-mono uppercase bg-black/25"
                >
                  {bridge.muteLocalSynth ? "On" : "Off"}
                </span>
              </button>
            )}
          </div>

          <div
            ref={toolbarRef}
            role="toolbar"
            aria-label="Synth keyboard controls"
            aria-controls="synth-keybed"
            {...({ focusgroup: "toolbar wrap" } as Record<string, string>)}
            className="flex flex-wrap items-center gap-1.5"
          >
            {/* Key count selector: 13 / 26 / 39 / 52 / 65 */}
            <div
              role="group"
              aria-label="Keyboard key count"
              className="inline-flex items-center rounded-md border border-zinc-800 bg-zinc-950/80 p-0.5 gap-0.5"
            >
              {KEYBOARD_VIEW_SIZES.map((size) => {
                const selected = keyboardKeyCount === size;
                return (
                  <button
                    key={size}
                    type="button"
                    data-testid={`keyboard-size-${size}`}
                    aria-pressed={selected}
                    aria-label={`${size} keys view (${KEYBOARD_LAYOUTS[size].rangeLabel})`}
                    title={`${size} keys (${KEYBOARD_LAYOUTS[size].rangeLabel})`}
                    onClick={() => setKeyboardKeyCount(size)}
                    onKeyDown={stopSpace}
                    className="min-w-[26px] min-h-[24px] px-1.5 rounded text-[11px] font-mono font-semibold border border-transparent text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-violet-400 aria-pressed:bg-violet-500/25 aria-pressed:text-violet-100 aria-pressed:border-violet-400/70 transition cursor-pointer"
                  >
                    {size}
                  </button>
                );
              })}
            </div>

            <span
              role="separator"
              aria-orientation="vertical"
              className="h-4 border-l border-zinc-700/80 mx-0.5"
            />

            {/* QWERTY Octave Shift (- / =) */}
            <div
              role="group"
              aria-label="QWERTY octave shift"
              className="inline-flex items-center rounded-md border border-zinc-800 bg-zinc-950/80 p-0.5 gap-0.5"
            >
              <button
                type="button"
                data-testid="keyboard-oct-down"
                aria-label="Shift QWERTY keyboard down one octave (-)"
                aria-disabled={!canShiftDown}
                title="Octave down (-)"
                onClick={() => {
                  if (!canShiftDown) return;
                  setKeyboardOctaveShift(keyboardOctaveShift - 1);
                }}
                onKeyDown={stopSpace}
                className="min-w-[24px] min-h-[24px] inline-flex items-center justify-center rounded text-zinc-300 hover:text-white hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-violet-400 aria-disabled:opacity-35 aria-disabled:cursor-not-allowed transition cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <span
                data-testid="keyboard-oct-label"
                title={`QWERTY key A plays ${homeANote} (press - or = to shift octave)`}
                className="px-1 font-mono text-[10px] font-semibold text-zinc-300 tabular-nums select-none"
              >
                A={homeANote}
              </span>
              <button
                type="button"
                data-testid="keyboard-oct-up"
                aria-label="Shift QWERTY keyboard up one octave (=)"
                aria-disabled={!canShiftUp}
                title="Octave up (=)"
                onClick={() => {
                  if (!canShiftUp) return;
                  setKeyboardOctaveShift(keyboardOctaveShift + 1);
                }}
                onKeyDown={stopSpace}
                className="min-w-[24px] min-h-[24px] inline-flex items-center justify-center rounded text-zinc-300 hover:text-white hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-violet-400 aria-disabled:opacity-35 aria-disabled:cursor-not-allowed transition cursor-pointer"
              >
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <span
              role="separator"
              aria-orientation="vertical"
              className="h-4 border-l border-zinc-700/80 mx-0.5"
            />

            <button
              type="button"
              onClick={() => setShowSynthKeyboard(false)}
              onKeyDown={stopSpace}
              aria-label="Hide synth keyboard"
              className="min-w-[24px] min-h-[24px] inline-flex items-center justify-center p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-violet-400 cursor-pointer"
              title="Hide synth keyboard"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Scrollable Multi-Octave Piano Keybed */}
        <div
          ref={scrollerRef}
          id="synth-keybed"
          className="keyboard-scroller overflow-x-auto pb-1"
        >
          <div
            onContextMenu={(e) => e.preventDefault()}
            style={{ minWidth: `${minKeybedWidthPx}px` }}
            className="relative h-28 w-full select-none touch-pan-x"
          >
            {/* White keys (gap-0 ensures black key boundary percentages are sub-pixel exact across all 65 keys) */}
            <div
              style={{
                gridTemplateColumns: `repeat(${whiteKeys.length}, minmax(0, 1fr))`,
              }}
              className="grid h-full gap-0"
            >
              {whiteKeys.map((spec) => {
                const active = activeMidiNotes.includes(spec.note);
                const isMiddleC = spec.note === "C4";
                const isOctaveC = spec.note.startsWith("C") && !spec.isSharp;
                const showNoteLabel = !isDense || isOctaveC;

                return (
                  <button
                    key={spec.note}
                    type="button"
                    data-note={spec.note}
                    data-key={spec.key || undefined}
                    aria-label={
                      spec.keyLabel
                        ? `${spec.note} (key ${spec.keyLabel})`
                        : spec.note
                    }
                    title={
                      spec.keyLabel
                        ? `${spec.note} · Key ${spec.keyLabel}`
                        : spec.note
                    }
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
                    className={`relative rounded-b-md border flex flex-col items-center justify-end pb-1.5 transition cursor-pointer ${
                      active
                        ? "bg-violet-300 border-violet-400 text-zinc-950 translate-y-0.5"
                        : isMiddleC
                          ? "bg-violet-50 hover:bg-violet-100 border-violet-300 text-zinc-900"
                          : "bg-zinc-100 hover:bg-zinc-200 border-zinc-400 text-zinc-800"
                    }`}
                  >
                    {spec.keyLabel && (
                      <span
                        className={`font-bold font-mono leading-none ${
                          isDense
                            ? "text-[9px]"
                            : isCompact
                              ? "text-[10px]"
                              : "text-[11px]"
                        } ${active ? "text-zinc-950" : "text-violet-700"}`}
                      >
                        {spec.keyLabel}
                      </span>
                    )}
                    {showNoteLabel && (
                      <span
                        className={`leading-tight mt-0.5 ${
                          isDense ? "text-[8px]" : "text-[9px]"
                        } ${
                          isMiddleC
                            ? "font-bold text-violet-700"
                            : "opacity-60"
                        }`}
                      >
                        {spec.note}
                      </span>
                    )}
                    {isMiddleC && (
                      <span
                        aria-hidden="true"
                        className="absolute bottom-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-violet-500"
                      />
                    )}
                  </button>
                );
              })}
            </div>

            {/* Black keys positioned accurately over white-key boundaries */}
            {blackKeys.map(({ spec, leftPct }) => {
              const active = activeMidiNotes.includes(spec.note);
              return (
                <button
                  key={spec.note}
                  type="button"
                  data-note={spec.note}
                  data-key={spec.key || undefined}
                  aria-label={
                    spec.keyLabel
                      ? `${spec.note} (key ${spec.keyLabel})`
                      : spec.note
                  }
                  title={
                    spec.keyLabel
                      ? `${spec.note} · Key ${spec.keyLabel}`
                      : spec.note
                  }
                  style={{
                    left: `${leftPct}%`,
                    width: `${blackWidthPct}%`,
                  }}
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
                  className={`absolute top-0 -translate-x-1/2 h-[62%] z-10 rounded-b border flex flex-col items-center justify-end pb-1 transition cursor-pointer ${
                    active
                      ? "bg-violet-500 border-violet-300 text-white"
                      : "bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-zinc-200 shadow-lg"
                  }`}
                >
                  {spec.keyLabel && (
                    <span
                      className={`font-mono font-bold leading-none ${
                        isDense
                          ? "text-[8px]"
                          : isCompact
                            ? "text-[9px]"
                            : "text-[10px]"
                      }`}
                    >
                      {spec.keyLabel}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
