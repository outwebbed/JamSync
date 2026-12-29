import {
  useEffect,
  useState,
  type DialogHTMLAttributes,
  type RefObject,
} from "react";
import {
  computeFreeJamExportBars,
  formatElapsedClock,
  loopDurationSeconds,
  parseSessionMode,
  type Clip,
  type ContributorTrack,
  type SessionMeta,
  type Subtrack,
} from "@jamsync/shared";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileAudio,
  Layers,
  X,
} from "lucide-react";
import {
  exportSessionAudio,
  triggerAudioDownload,
  type AudioExportFormat,
  type AudioExportScope,
  type ExportRepeats,
  type Mp3Bitrate,
} from "../audio/offlineExport";
import { useLocalStore } from "../store/useLocalStore";

interface AudioExportDialogProps {
  dialogRef: RefObject<HTMLDialogElement | null>;
  roomId: string;
  isPrivateRoom: boolean;
  userId: string;
  meta: SessionMeta;
  tracks: ContributorTrack[];
  subtracks: Subtrack[];
  clips: Clip[];
}

const lightDismissAttr = {
  closedby: "any",
} as unknown as DialogHTMLAttributes<HTMLDialogElement>;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AudioExportDialog({
  dialogRef,
  roomId,
  isPrivateRoom,
  userId,
  meta,
  tracks,
  subtracks,
  clips,
}: AudioExportDialogProps) {
  const localMixerOverrides = useLocalStore((s) => s.localMixerOverrides);
  const localSubtrackMutes = useLocalStore((s) => s.localSubtrackMutes);
  const localSubtrackSolos = useLocalStore((s) => s.localSubtrackSolos);
  const partnerMuteMode = useLocalStore((s) => s.partnerMuteMode);
  const partnerMuteBaselineClipIds = useLocalStore(
    (s) => s.partnerMuteBaselineClipIds
  );

  const [scope, setScope] = useState<AudioExportScope>("mix");
  const [format, setFormat] = useState<AudioExportFormat>("wav");
  const [mp3Bitrate, setMp3Bitrate] = useState<Mp3Bitrate>(192);
  const [repeats, setRepeats] = useState<ExportRepeats>(1);
  const [respectLocalMixer, setRespectLocalMixer] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState<{ stage: string; pct: number } | null>(
    null
  );
  const [notice, setNotice] = useState<{
    kind: "ok" | "warn" | "error";
    text: string;
  } | null>(null);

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
      if (pressedOutside && isOutside(e) && !exporting) {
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
  }, [dialogRef, exporting]);

  const handleClose = () => {
    if (!exporting) dialogRef.current?.close();
  };

  const sessionMode = parseSessionMode(meta.mode);
  const isFreeJam = sessionMode === "freejam";
  const freeJamExportBars = isFreeJam
    ? computeFreeJamExportBars(meta.bpm, clips)
    : meta.loopBars;
  const freeJamDurationLabel = formatElapsedClock(
    loopDurationSeconds(freeJamExportBars, meta.bpm)
  );

  const handleExport = async () => {
    setExporting(true);
    setNotice(null);
    setProgress({ stage: "Preparing render…", pct: 4 });
    try {
      const result = await exportSessionAudio({
        roomId,
        isPrivateRoom,
        bpm: meta.bpm,
        loopBars: meta.loopBars,
        sessionMode,
        tracks,
        subtracks,
        clips,
        currentUserId: userId,
        localMixerOverrides,
        localSubtrackMutes,
        localSubtrackSolos,
        partnerMuteMode,
        partnerMuteBaselineClipIds,
        scope,
        format,
        mp3Bitrate,
        repeats,
        respectLocalMixer,
        onProgress: (stage, pct) => setProgress({ stage, pct }),
      });

      triggerAudioDownload(result.blob, result.filename);

      if (result.skippedAudioCount > 0) {
        setNotice({
          kind: "warn",
          text: `Saved ${result.filename} (${formatBytes(result.totalBytes)}), but ${result.skippedAudioCount} audio clip${result.skippedAudioCount === 1 ? " was" : "s were"} still fetching and skipped.`,
        });
      } else {
        setNotice({
          kind: "ok",
          text: `Saved ${result.filename} (${formatBytes(result.totalBytes)} · ${result.fileCount} audio file${result.fileCount === 1 ? "" : "s"}).`,
        });
      }
    } catch (err) {
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Audio export failed.",
      });
    } finally {
      setExporting(false);
      setProgress(null);
    }
  };

  const activeClipCount = clips.filter((c) => !c.muted).length;

  return (
    <dialog
      ref={dialogRef}
      {...lightDismissAttr}
      aria-labelledby="audio-export-title"
      onCancel={(e) => {
        if (exporting) e.preventDefault();
      }}
      onKeyDown={(e) => e.stopPropagation()}
      className="m-auto w-[min(94dvw,34rem)] max-h-[90dvh] rounded-2xl border border-zinc-800 bg-zinc-900 p-0 text-zinc-100 shadow-2xl shadow-black/70 overflow-hidden"
    >
      <div className="flex flex-col max-h-[90dvh]">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-zinc-800 px-5 py-4 bg-zinc-950/60">
          <div className="flex items-center gap-2.5">
            <span className="h-8 w-8 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 flex items-center justify-center shrink-0">
              <FileAudio className="h-4 w-4" />
            </span>
            <div>
              <h2
                id="audio-export-title"
                className="text-sm font-bold tracking-tight text-zinc-100"
              >
                Export Audio (WAV / MP3)
              </h2>
              <p className="text-[11px] text-zinc-400">
                Offline render at 48 kHz · {meta.bpm} BPM ·{" "}
                {isFreeJam
                  ? `FreeJam ${freeJamExportBars} bars (${freeJamDurationLabel})`
                  : `${meta.loopBars} bars`}{" "}
                ({activeClipCount} active clip{activeClipCount === 1 ? "" : "s"})
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            disabled={exporting}
            aria-label="Close audio export dialog"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40 transition cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* Scope */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              What to Export
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                data-testid="audio-export-scope-mix"
                aria-pressed={scope === "mix"}
                disabled={exporting}
                onClick={() => setScope("mix")}
                className={`rounded-xl border p-3 text-left transition cursor-pointer ${
                  scope === "mix"
                    ? "border-emerald-500/50 bg-emerald-500/10 text-zinc-100"
                    : "border-zinc-800 bg-zinc-950/50 text-zinc-400 hover:border-zinc-700"
                }`}
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <FileAudio className="h-3.5 w-3.5 text-emerald-400" />
                  <span>Master Mix</span>
                </div>
                <p className="text-[11px] text-zinc-400 mt-1">
                  Single stereo mixdown file ready to listen or share.
                </p>
              </button>

              <button
                type="button"
                data-testid="audio-export-scope-stems"
                aria-pressed={scope === "stems"}
                disabled={exporting}
                onClick={() => setScope("stems")}
                className={`rounded-xl border p-3 text-left transition cursor-pointer ${
                  scope === "stems"
                    ? "border-emerald-500/50 bg-emerald-500/10 text-zinc-100"
                    : "border-zinc-800 bg-zinc-950/50 text-zinc-400 hover:border-zinc-700"
                }`}
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <Layers className="h-3.5 w-3.5 text-sky-400" />
                  <span>All Tracks & Subtracks</span>
                </div>
                <p className="text-[11px] text-zinc-400 mt-1">
                  ZIP bundle with Master Mix, per-track mixes, and every lane
                  stem.
                </p>
              </button>
            </div>
          </div>

          {/* Format & Bitrate */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Format
              </div>
              <div className="grid grid-cols-2 gap-1 rounded-xl border border-zinc-800 bg-zinc-950/60 p-1">
                {(["wav", "mp3"] as const).map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    data-testid={`audio-export-format-${fmt}`}
                    aria-pressed={format === fmt}
                    disabled={exporting}
                    onClick={() => setFormat(fmt)}
                    className={`h-8 rounded-lg text-xs font-semibold uppercase transition cursor-pointer ${
                      format === fmt
                        ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {fmt}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                {isFreeJam ? "Timeline Span" : "Loop Passes"}
              </div>
              {isFreeJam ? (
                <div className="h-10 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 flex items-center justify-between text-xs font-mono text-emerald-300">
                  <span>Linear 1×</span>
                  <span>
                    {freeJamExportBars}b · {freeJamDurationLabel}
                  </span>
                </div>
              ) : (
                <div className="grid grid-cols-3 gap-1 rounded-xl border border-zinc-800 bg-zinc-950/60 p-1">
                  {([1, 2, 4] as const).map((n) => (
                    <button
                      key={n}
                      type="button"
                      aria-pressed={repeats === n}
                      disabled={exporting}
                      onClick={() => setRepeats(n)}
                      className={`h-8 rounded-lg text-xs font-mono font-semibold transition cursor-pointer ${
                        repeats === n
                          ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {n}×
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {format === "mp3" && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-xs">
                <span className="text-zinc-300 font-medium">MP3 Bitrate</span>
                <div className="flex items-center gap-1">
                  {([128, 192, 320] as const).map((kbps) => (
                    <button
                      key={kbps}
                      type="button"
                      aria-pressed={mp3Bitrate === kbps}
                      disabled={exporting}
                      onClick={() => setMp3Bitrate(kbps)}
                      className={`px-2 py-1 rounded-md font-mono text-[11px] transition cursor-pointer ${
                        mp3Bitrate === kbps
                          ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {kbps}k
                    </button>
                  ))}
                </div>
              </div>
              <p className="text-[10px] text-zinc-500 px-1">
                MP3 encoding uses LAME via{" "}
                <a
                  href="./THIRD-PARTY-NOTICES.txt"
                  target="_blank"
                  rel="noreferrer"
                  className="text-sky-400 hover:underline"
                >
                  @breezystack/lamejs (LGPL-3.0 notices &amp; source)
                </a>
                .
              </p>
            </div>
          )}

          <label className="flex items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/50 p-3 cursor-pointer hover:border-zinc-700 transition">
            <input
              type="checkbox"
              checked={respectLocalMixer}
              disabled={exporting}
              onChange={(e) => setRespectLocalMixer(e.target.checked)}
              className="mt-0.5 accent-emerald-400 cursor-pointer"
            />
            <div className="text-xs">
              <div className="font-medium text-zinc-100">
                Respect my local mix (volume, mute, solo, partner mute)
              </div>
              <p className="text-zinc-400 mt-0.5">
                Uncheck to export all active clips raw at 100% unity gain for
                mixing in an external DAW.
              </p>
            </div>
          </label>

          {/* Persistent live status region for screen-reader stage & result announcements */}
          <div role="status" aria-live="polite" className="sr-only">
            {progress ? `${progress.stage} ${progress.pct}%` : notice?.text ?? ""}
          </div>

          {progress && (
            <div className="space-y-1.5 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="text-zinc-300 truncate">{progress.stage}</span>
                <span className="font-mono text-sky-300 tabular-nums">
                  {progress.pct}%
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
                <div
                  style={{ width: `${Math.min(100, Math.max(4, progress.pct))}%` }}
                  className="h-full bg-emerald-400 transition-[width] duration-150"
                />
              </div>
            </div>
          )}

          {notice && (
            <div
              className={`rounded-xl border px-3 py-2.5 text-xs flex items-start gap-2 ${
                notice.kind === "error"
                  ? "border-rose-500/40 bg-rose-500/10 text-rose-200"
                  : notice.kind === "warn"
                    ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
                    : "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
              }`}
            >
              {notice.kind === "ok" ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              )}
              <span>{notice.text}</span>
            </div>
          )}

          <button
            type="button"
            data-testid="audio-export-submit"
            disabled={exporting || activeClipCount === 0}
            onClick={handleExport}
            className="w-full h-10 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-sm flex items-center justify-center gap-2 transition cursor-pointer"
          >
            <Download className="h-4 w-4" />
            <span>
              {exporting
                ? "Rendering…"
                : scope === "mix"
                  ? `Export Master Mix (.${format})`
                  : `Export All Tracks & Stems (.zip of .${format})`}
            </span>
          </button>
        </div>
      </div>
    </dialog>
  );
}
