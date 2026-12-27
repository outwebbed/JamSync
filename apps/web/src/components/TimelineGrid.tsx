import { useEffect, useRef, type ReactNode } from "react";
import { BEATS_PER_BAR, totalLoopBeats } from "@jamsync/shared";
import { audioEngine } from "../audio/engine";
import { useLocalStore } from "../store/useLocalStore";

export const TRACK_HEADER_WIDTH_PX = 264;

interface TimelineGridProps {
  loopBars: number;
  children?: ReactNode;
  onSeekBeat?: (beat: number) => void;
}

export function TimelineGrid({
  loopBars,
  children,
  onSeekBeat,
}: TimelineGridProps) {
  const totalBeats = totalLoopBeats(loopBars);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const armedStartBeat = useLocalStore((s) => s.armedStartBeat);
  // Seeking mid-recording would misplace the take being captured.
  const seekLocked = useLocalStore(
    (s) =>
      s.recordStarting ||
      s.armedStartBeat !== null ||
      s.isRecording ||
      s.countInBeat !== null
  );

  // Smooth 60fps requestAnimationFrame playhead sweep (zero React re-renders!)
  useEffect(() => {
    let frameId = 0;
    const updatePlayhead = () => {
      const el = playheadRef.current;
      if (el) {
        const beat = audioEngine.getCurrentBeat();
        const pct = totalBeats > 0 ? (beat / totalBeats) * 100 : 0;
        el.style.left = `${pct}%`;
      }
      frameId = requestAnimationFrame(updatePlayhead);
    };
    frameId = requestAnimationFrame(updatePlayhead);
    return () => cancelAnimationFrame(frameId);
  }, [totalBeats]);

  const handleRulerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (seekLocked || !rulerRef.current) return;
    const rect = rulerRef.current.getBoundingClientRect();
    const ratio = Math.min(
      1,
      Math.max(0, (e.clientX - rect.left) / rect.width)
    );
    const targetBeat = Math.floor(ratio * totalBeats * 2) / 2;
    audioEngine.seekToBeat(targetBeat);
    onSeekBeat?.(targetBeat);
  };

  const bars = Array.from({ length: loopBars }, (_, i) => i);

  return (
    <div className="w-full max-w-full flex-1 flex flex-col overflow-auto bg-zinc-950">
      <div className="min-w-[820px] flex-1 flex flex-col">
        {/* Sticky Ruler Row */}
        <div className="sticky top-0 z-20 flex border-b border-zinc-800 bg-zinc-900/95 backdrop-blur">
          <div
            style={{ width: TRACK_HEADER_WIDTH_PX }}
            className="shrink-0 border-r border-zinc-800 px-3 py-2 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-zinc-400"
          >
            <span>Contributors & Lanes</span>
            <span className="font-mono text-zinc-500">4/4</span>
          </div>

          <div
            ref={rulerRef}
            onClick={handleRulerClick}
            data-testid="ruler"
            aria-disabled={seekLocked}
            title={
              seekLocked
                ? "Seeking is disabled while recording"
                : "Click ruler to seek local playhead"
            }
            className={`relative flex-1 h-9 select-none flex ${
              seekLocked ? "cursor-not-allowed opacity-60" : "cursor-pointer"
            }`}
          >
            {bars.map((barIdx) => (
              <div
                key={barIdx}
                className="flex-1 border-r border-zinc-700/80 relative flex"
              >
                <span className="absolute top-1 left-1.5 text-[11px] font-mono font-bold text-zinc-300 pointer-events-none">
                  {barIdx + 1}
                </span>
                {Array.from({ length: BEATS_PER_BAR }, (_, beatIdx) => (
                  <div
                    key={beatIdx}
                    className={`flex-1 h-full flex items-end pb-1 pl-1 ${
                      beatIdx > 0 ? "border-l border-zinc-800/70" : ""
                    }`}
                  >
                    {beatIdx > 0 && (
                      <span className="text-[9px] font-mono text-zinc-600 pointer-events-none">
                        {barIdx + 1}.{beatIdx + 1}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>

        {/* Tracks Area + Full-Height Playhead */}
        <div className="relative flex-1 flex flex-col">
          {/* Playhead overlay aligned strictly to the timeline column */}
          <div
            style={{ left: TRACK_HEADER_WIDTH_PX }}
            className="pointer-events-none absolute top-0 right-0 bottom-0 z-20 overflow-hidden"
          >
            <div
              ref={playheadRef}
              style={{ left: "0%" }}
              className="absolute top-0 bottom-0 w-0.5 bg-sky-400 shadow-[0_0_10px_rgba(56,189,248,0.85)] will-change-[left]"
            >
              <div className=" -ml-[5px] -mt-0.5 h-2.5 w-3 bg-sky-400 [clip-path:polygon(0_0,100%_0,50%_100%)]" />
            </div>
          </div>

          {/* Continuous recording: the bar line recording will start on */}
          {armedStartBeat !== null && (
            <div
              style={{ left: TRACK_HEADER_WIDTH_PX }}
              className="pointer-events-none absolute top-0 right-0 bottom-0 z-20 overflow-hidden"
            >
              <div
                data-testid="armed-marker"
                style={{ left: `${(armedStartBeat / totalBeats) * 100}%` }}
                className="absolute top-0 bottom-0 w-0 border-l-2 border-dashed border-rose-400 animate-pulse"
              />
            </div>
          )}

          {/* Track Rows */}
          <div className="flex-1 divide-y divide-zinc-800/80">
            {children ?? (
              <div className="flex h-48">
                <div
                  style={{ width: TRACK_HEADER_WIDTH_PX }}
                  className="shrink-0 border-r border-zinc-800 bg-zinc-900/30 p-4 text-xs text-zinc-500"
                >
                  Transport & Metronome ready. Press Play or Spacebar to hear the
                  loop clock.
                </div>
                <div className="relative flex-1 flex">
                  {bars.map((barIdx) => (
                    <div
                      key={barIdx}
                      className="flex-1 border-r border-zinc-800/60 flex"
                    >
                      {Array.from({ length: BEATS_PER_BAR }, (_, b) => (
                        <div
                          key={b}
                          className={`flex-1 ${b > 0 ? "border-l border-zinc-900" : ""}`}
                        />
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
