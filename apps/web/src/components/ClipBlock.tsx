import { AudioWaveform, Music, Trash2 } from "lucide-react";
import { totalLoopBeats, type Clip } from "@jamsync/shared";
import { useLocalStore } from "../store/useLocalStore";

interface ClipBlockProps {
  clip: Clip;
  color: string;
  loopBars: number;
  isOwner: boolean;
  onDelete?: (clipId: string) => void;
}

const MIDI_PITCH_ORDER = [
  "C",
  "C#",
  "D",
  "D#",
  "E",
  "F",
  "F#",
  "G",
  "G#",
  "A",
  "A#",
  "B",
];

function noteToNormalizedY(note: string): number {
  const match = /^([A-G]#?)(-?\d+)$/.exec(note);
  if (!match) return 0.5;
  const idx = MIDI_PITCH_ORDER.indexOf(match[1] ?? "C");
  const octave = Number(match[2] ?? 4);
  const midiNum = (octave + 1) * 12 + Math.max(0, idx);
  // Map C3 (48) .. C6 (84) -> 1 .. 0 (higher notes nearer top)
  const clamped = Math.min(84, Math.max(48, midiNum));
  return 1 - (clamped - 48) / 36;
}

export function ClipBlock({
  clip,
  color,
  loopBars,
  isOwner,
  onDelete,
}: ClipBlockProps) {
  const isPendingNextLoop = useLocalStore(
    (s) => Boolean(s.pendingNextLoopIds[clip.id])
  );

  const totalBeats = totalLoopBeats(loopBars);
  const leftPct = (clip.startBeat / totalBeats) * 100;
  const widthPct = Math.min(
    100 - leftPct,
    Math.max(2, (clip.durationBeats / totalBeats) * 100)
  );

  return (
    <div
      style={{
        left: `${leftPct}%`,
        width: `${widthPct}%`,
        borderColor: color,
        backgroundColor: `${color}22`,
      }}
      className={`group absolute top-1 bottom-1 rounded-md border overflow-hidden select-none transition-shadow ${
        isPendingNextLoop ? "animate-pending-loop border-amber-400" : ""
      }`}
    >
      {/* Top header strip */}
      <div
        style={{ backgroundColor: `${color}38` }}
        className="h-5 px-1.5 flex items-center justify-between gap-1 text-[10px] font-medium text-zinc-100"
      >
        <span className="inline-flex items-center gap-1 truncate">
          {clip.type === "midi" ? (
            <Music className="h-2.5 w-2.5 shrink-0" />
          ) : (
            <AudioWaveform className="h-2.5 w-2.5 shrink-0" />
          )}
          <span className="truncate">
            {clip.name ?? (clip.type === "midi" ? "MIDI Take" : "Audio Take")}
          </span>
        </span>

        <div className="flex items-center gap-1 shrink-0">
          {isPendingNextLoop && (
            <span className="px-1 rounded bg-amber-400/90 text-zinc-950 font-bold text-[9px] uppercase tracking-tight">
              Next loop
            </span>
          )}
          {isOwner && onDelete && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDelete(clip.id);
              }}
              title="Delete clip"
              className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-black/40 text-zinc-200 hover:text-rose-300 transition cursor-pointer"
            >
              <Trash2 className="h-2.5 w-2.5" />
            </button>
          )}
        </div>
      </div>

      {/* Body: MIDI piano-roll notes preview */}
      <div className="relative w-full h-[calc(100%-20px)]">
        {clip.type === "midi" && clip.midiNotes && clip.midiNotes.length > 0 && (
          <div className="absolute inset-1">
            {clip.midiNotes.map((n, idx) => {
              const xPct = (n.timeBeat / Math.max(0.25, clip.durationBeats)) * 100;
              const wPct = Math.max(
                2,
                (n.durationBeats / Math.max(0.25, clip.durationBeats)) * 100
              );
              const yPct = noteToNormalizedY(n.note) * 84;
              return (
                <div
                  key={`${n.note}-${idx}`}
                  style={{
                    left: `${Math.min(98, xPct)}%`,
                    width: `${Math.min(100 - xPct, wPct)}%`,
                    top: `${yPct}%`,
                    backgroundColor: color,
                  }}
                  className="absolute h-1.5 rounded-xs opacity-90"
                />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
