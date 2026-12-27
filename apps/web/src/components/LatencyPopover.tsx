import { useState } from "react";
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
        type="button"
        onClick={() => setOpen((o) => !o)}
        title="Recording latency compensation"
        aria-label="Latency settings"
        className="h-9 px-2.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-xs font-mono text-zinc-300 flex items-center gap-1.5 transition cursor-pointer"
      >
        <Gauge className="h-3.5 w-3.5" />
        <span data-testid="latency-offset">{offsetMs}ms</span>
      </button>
      {open && (
        <div className="absolute left-0 sm:left-auto sm:right-0 top-11 z-40 w-[min(16rem,calc(100dvw-1.5rem))] rounded-lg border border-zinc-700 bg-zinc-900 p-3 shadow-xl text-xs text-zinc-300 space-y-2.5">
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
        </div>
      )}
    </div>
  );
}
