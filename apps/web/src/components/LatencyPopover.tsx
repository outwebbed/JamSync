import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Gauge } from "lucide-react";
import {
  calibrateLatency,
  getLatencyOffsetMs,
  getReportedLatencySec,
  setLatencyOffsetMs,
} from "../audio/latency";
import { useLocalStore } from "../store/useLocalStore";

/** Small settings popover: manual latency nudge + "Calibrate latency". */
export function LatencyPopover() {
  const [open, setOpen] = useState(false);
  const [offsetMs, setOffsetMs] = useState(getLatencyOffsetMs);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [popoverCoords, setPopoverCoords] = useState<{
    top: number;
    left: number;
    width: number;
  } | null>(null);

  const updatePopoverCoords = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const margin = 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(256, Math.max(200, vw - margin * 2));
    const maxLeft = Math.max(margin, vw - width - margin);
    // Prefer right-aligned with trigger on desktop; clamp strictly within viewport on mobile.
    const left = Math.max(margin, Math.min(rect.right - width, maxLeft));
    const top = Math.max(margin, Math.min(rect.bottom + 8, Math.max(margin, vh - 220)));
    setPopoverCoords({ top, left, width });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverCoords(null);
      return;
    }
    updatePopoverCoords();
  }, [open, updatePopoverCoords]);

  useEffect(() => {
    if (!open) return;
    const onReposition = () => updatePopoverCoords();
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, updatePopoverCoords]);
  const recordingBusy = useLocalStore(
    (s) =>
      s.recordStarting ||
      s.isRecording ||
      s.armedStartBeat !== null ||
      s.countInBeat !== null
  );

  const nudge = (delta: number) => {
    setOffsetMs(setLatencyOffsetMs(offsetMs + delta));
    setNote(null);
  };

  const calibrate = async () => {
    setBusy(true);
    setNote("Playing clicks… keep the mic near the speakers.");
    try {
      const r = await calibrateLatency();
      setOffsetMs(r.offsetMs);
      setNote(`Round trip ${r.roundTripMs} ms, offset set to ${r.offsetMs} ms.`);
    } catch (err) {
      setNote(err instanceof Error ? err.message : "Calibration failed.");
    } finally {
      setBusy(false);
    }
  };

  const reportedMs = Math.round(getReportedLatencySec() * 1000);

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        title="Recording latency compensation"
        aria-label="Latency settings"
        aria-expanded={open}
        className="h-9 px-1.5 2xl:px-2 shrink-0 whitespace-nowrap rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-xs font-mono text-zinc-300 flex items-center gap-1 2xl:gap-1.5 transition cursor-pointer"
      >
        <Gauge className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span data-testid="latency-offset">{offsetMs}ms</span>
      </button>
      {open &&
        popoverCoords &&
        createPortal(
          <div
            data-testid="latency-popover"
            style={{
              top: popoverCoords.top,
              left: popoverCoords.left,
              width: popoverCoords.width,
            }}
            className="fixed z-50 rounded-lg border border-zinc-700 bg-zinc-900 p-3 shadow-xl text-xs text-zinc-300 space-y-2.5"
          >
            <div className="font-semibold text-zinc-100">Recording latency</div>
            <div className="text-zinc-500">
              Browser reports {reportedMs} ms. Recorded audio is shifted earlier
              by that plus this offset.
            </div>
            <div className="flex items-center gap-1.5">
              {[-10, -1].map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => nudge(d)}
                  className="px-2 py-1 rounded border border-zinc-700 hover:bg-zinc-800 font-mono cursor-pointer"
                >
                  {d}
                </button>
              ))}
              <span className="flex-1 text-center font-mono text-zinc-100">
                {offsetMs} ms
              </span>
              {[1, 10].map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => nudge(d)}
                  className="px-2 py-1 rounded border border-zinc-700 hover:bg-zinc-800 font-mono cursor-pointer"
                >
                  +{d}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={calibrate}
              disabled={busy || recordingBusy}
              className="w-full px-2 py-1.5 rounded border border-sky-500/50 bg-sky-500/15 text-sky-300 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer"
            >
              {busy ? "Calibrating…" : "Calibrate latency"}
            </button>
            {note && <div className="text-zinc-400">{note}</div>}
          </div>,
          document.body
        )}
    </div>
  );
}
