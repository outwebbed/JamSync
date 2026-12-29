import {
  useEffect,
  useRef,
  useState,
  type DialogHTMLAttributes,
  type RefObject,
} from "react";
import {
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
  FileArchive,
  Upload,
  X,
} from "lucide-react";
import {
  exportProjectArchive,
  parseProjectFile,
  triggerBlobDownload,
  type ParsedProjectBundle,
} from "../sync/projectArchive";

export type ImportOwnershipMode = "claim" | "preserve";

interface ProjectTransferDialogProps {
  dialogRef: RefObject<HTMLDialogElement | null>;
  roomId: string;
  isPrivateRoom: boolean;
  meta: SessionMeta;
  tracks: ContributorTrack[];
  subtracks: Subtrack[];
  clips: Clip[];
  onImportBundle: (options: {
    bundle: ParsedProjectBundle;
    ownershipMode: ImportOwnershipMode;
    applyTempoAndLoop: boolean;
  }) => Promise<{ importedClips: number; importedAudio: number }>;
}

const lightDismissAttr = {
  closedby: "any",
} as unknown as DialogHTMLAttributes<HTMLDialogElement>;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ProjectTransferDialog({
  dialogRef,
  roomId,
  isPrivateRoom,
  meta,
  tracks,
  subtracks,
  clips,
  onImportBundle,
}: ProjectTransferDialogProps) {
  const [tab, setTab] = useState<"export" | "import">("export");

  // Export state
  const [includeMutedTakes, setIncludeMutedTakes] = useState(false);
  const [includeAudio, setIncludeAudio] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<{
    kind: "ok" | "warn" | "error";
    text: string;
  } | null>(null);

  // Import state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const parseRequestIdRef = useRef(0);
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [parsedBundle, setParsedBundle] = useState<ParsedProjectBundle | null>(
    null
  );
  const [selectedFileName, setSelectedFileName] = useState<string | null>(null);
  const [ownershipMode, setOwnershipMode] =
    useState<ImportOwnershipMode>("claim");
  const [applyTempoAndLoop, setApplyTempoAndLoop] = useState(clips.length === 0);
  const [importError, setImportError] = useState<string | null>(null);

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

  const activeClipCount = clips.filter((c) => !c.muted).length;
  const mutedClipCount = clips.length - activeClipCount;
  const exportClipCount = includeMutedTakes ? clips.length : activeClipCount;
  const exportAudioClipCount = clips.filter(
    (c) => c.type === "audio" && (includeMutedTakes || !c.muted)
  ).length;

  const handleClose = () => {
    dialogRef.current?.close();
  };

  const handleExport = async () => {
    setExporting(true);
    setExportNotice(null);
    try {
      const res = await exportProjectArchive({
        roomId,
        isPrivateRoom,
        meta,
        tracks,
        subtracks,
        clips,
        includeMutedTakes,
        includeAudio,
      });
      triggerBlobDownload(res.blob, res.filename);
      if (res.missingAudioHashes.length > 0) {
        setExportNotice({
          kind: "warn",
          text: `Saved ${res.filename} (${formatBytes(res.totalBytes)}), but ${res.missingAudioHashes.length} audio take${res.missingAudioHashes.length === 1 ? " was" : "s were"} still fetching and omitted.`,
        });
      } else {
        setExportNotice({
          kind: "ok",
          text: `Saved ${res.filename} (${formatBytes(res.totalBytes)} · ${res.clipCount} clip${res.clipCount === 1 ? "" : "s"}${includeAudio ? `, ${res.audioCount} audio file${res.audioCount === 1 ? "" : "s"}` : ""}).`,
        });
      }
    } catch (err) {
      setExportNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to export project.",
      });
    } finally {
      setExporting(false);
    }
  };

  const handleFilePicked = async (file: File | null) => {
    if (!file || parsing || importing) return;
    const reqId = ++parseRequestIdRef.current;
    setParsing(true);
    setImportError(null);
    setParsedBundle(null);
    setSelectedFileName(file.name);
    setApplyTempoAndLoop(clips.length === 0);
    try {
      const parsed = await parseProjectFile(file);
      if (parseRequestIdRef.current !== reqId) return;
      setParsedBundle(parsed);
    } catch (err) {
      if (parseRequestIdRef.current !== reqId) return;
      setImportError(
        err instanceof Error ? err.message : "Could not read project file."
      );
    } finally {
      if (parseRequestIdRef.current === reqId) {
        setParsing(false);
      }
    }
  };

  const handleConfirmImport = async () => {
    if (!parsedBundle) return;
    setImporting(true);
    setImportError(null);
    try {
      await onImportBundle({
        bundle: parsedBundle,
        ownershipMode,
        applyTempoAndLoop,
      });
      setParsedBundle(null);
      setSelectedFileName(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      dialogRef.current?.close();
    } catch (err) {
      setImportError(
        err instanceof Error ? err.message : "Failed to import project."
      );
    } finally {
      setImporting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      {...lightDismissAttr}
      aria-labelledby="project-transfer-title"
      onKeyDown={(e) => e.stopPropagation()}
      className="m-auto w-[min(94dvw,34rem)] max-h-[90dvh] rounded-2xl border border-zinc-800 bg-zinc-900 p-0 text-zinc-100 shadow-2xl shadow-black/70 overflow-hidden"
    >
      <div className="flex flex-col max-h-[90dvh]">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-zinc-800 px-5 py-4 bg-zinc-950/60">
          <div className="flex items-center gap-2.5">
            <span className="h-8 w-8 rounded-lg bg-sky-500/15 border border-sky-500/30 text-sky-400 flex items-center justify-center shrink-0">
              <FileArchive className="h-4 w-4" />
            </span>
            <div>
              <h2
                id="project-transfer-title"
                className="text-sm font-bold tracking-tight text-zinc-100"
              >
                JamSync Project Backup & Import
              </h2>
              <p className="text-[11px] text-zinc-400">
                Portable <span className="font-mono">.jamsync</span> bundle with
                MIDI & OPFS audio takes
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            aria-label="Close project dialog"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 transition cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="grid grid-cols-2 gap-1 border-b border-zinc-800 bg-zinc-950/40 p-2">
          <button
            type="button"
            data-testid="project-tab-export"
            onClick={() => setTab("export")}
            className={`h-8 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer ${
              tab === "export"
                ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/60"
            }`}
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export Project</span>
          </button>
          <button
            type="button"
            data-testid="project-tab-import"
            onClick={() => setTab("import")}
            className={`h-8 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer ${
              tab === "import"
                ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/60"
            }`}
          >
            <Upload className="h-3.5 w-3.5" />
            <span>Import Project</span>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {tab === "export" ? (
            <>
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 grid grid-cols-3 gap-2 text-center">
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                    Tempo / Mode
                  </div>
                  <div className="text-sm font-mono font-semibold text-zinc-100">
                    {meta.bpm} BPM ·{" "}
                    {parseSessionMode(meta.mode) === "freejam"
                      ? "FreeJam"
                      : `${meta.loopBars}b`}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                    Tracks / Lanes
                  </div>
                  <div className="text-sm font-mono font-semibold text-zinc-100">
                    {tracks.length} / {subtracks.length}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                    Selected Clips
                  </div>
                  <div className="text-sm font-mono font-semibold text-sky-300">
                    {exportClipCount}{" "}
                    <span className="text-[10px] text-zinc-500 font-normal">
                      ({exportAudioClipCount} audio)
                    </span>
                  </div>
                </div>
              </div>

              <div className="space-y-2.5">
                <label className="flex items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/50 p-3 cursor-pointer hover:border-zinc-700 transition">
                  <input
                    type="checkbox"
                    checked={!includeMutedTakes}
                    onChange={(e) => setIncludeMutedTakes(!e.target.checked)}
                    className="mt-0.5 accent-sky-400 cursor-pointer"
                  />
                  <div className="text-xs">
                    <div className="font-medium text-zinc-100">
                      Active takes only{" "}
                      <span className="text-[10px] font-normal text-zinc-400">
                        (recommended)
                      </span>
                    </div>
                    <p className="text-zinc-400 mt-0.5">
                      Skips {mutedClipCount} muted/older pass
                      {mutedClipCount === 1 ? "" : "es"} from Continuous
                      recording to keep archive size small.
                    </p>
                  </div>
                </label>

                <label className="flex items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/50 p-3 cursor-pointer hover:border-zinc-700 transition">
                  <input
                    type="checkbox"
                    checked={includeAudio}
                    onChange={(e) => setIncludeAudio(e.target.checked)}
                    className="mt-0.5 accent-sky-400 cursor-pointer"
                  />
                  <div className="text-xs">
                    <div className="font-medium text-zinc-100">
                      Bundle microphone audio recordings (.jamsync)
                    </div>
                    <p className="text-zinc-400 mt-0.5">
                      Packs raw audio takes alongside MIDI and layout in a
                      self-contained archive. Uncheck to save a lightweight{" "}
                      <span className="font-mono">.jamsync.json</span>{" "}
                      (MIDI & structure only).
                    </p>
                  </div>
                </label>
              </div>

              {exportNotice && (
                <div
                  className={`rounded-xl border px-3 py-2.5 text-xs flex items-start gap-2 ${
                    exportNotice.kind === "error"
                      ? "border-rose-500/40 bg-rose-500/10 text-rose-200"
                      : exportNotice.kind === "warn"
                        ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
                        : "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                  }`}
                >
                  {exportNotice.kind === "ok" ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  )}
                  <span>{exportNotice.text}</span>
                </div>
              )}

              <button
                type="button"
                data-testid="project-export-submit"
                disabled={exporting}
                onClick={handleExport}
                className="w-full h-10 rounded-xl bg-sky-500 hover:bg-sky-400 disabled:opacity-60 text-zinc-950 font-semibold text-sm flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <Download className="h-4 w-4" />
                <span>
                  {exporting
                    ? "Packaging project…"
                    : includeAudio
                      ? "Download .jamsync Project"
                      : "Download .jamsync.json (MIDI Only)"}
                </span>
              </button>
            </>
          ) : (
            <>
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (parsing || importing) return;
                  const file = e.dataTransfer.files?.[0] ?? null;
                  void handleFilePicked(file);
                }}
                className="rounded-xl border-2 border-dashed border-zinc-700 hover:border-sky-500/60 bg-zinc-950/60 p-5 text-center transition"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".jamsync,.zip,.json,application/zip,application/json"
                  data-testid="project-import-file-input"
                  onChange={(e) =>
                    void handleFilePicked(e.target.files?.[0] ?? null)
                  }
                  className="hidden"
                />
                <Upload className="h-6 w-6 text-zinc-400 mx-auto mb-2" />
                <div className="text-xs text-zinc-200 font-medium">
                  {selectedFileName
                    ? selectedFileName
                    : "Drop a .jamsync or .jamsync.json file here"}
                </div>
                <p className="text-[11px] text-zinc-500 mt-1">
                  All audio takes are SHA-256 verified before entering OPFS
                </p>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={parsing || importing}
                  className="mt-3 px-3 py-1.5 rounded-lg border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-zinc-100 transition cursor-pointer"
                >
                  {parsing ? "Verifying archive…" : "Choose File"}
                </button>
              </div>

              {importError && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200 flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{importError}</span>
                </div>
              )}

              {parsedBundle && (
                <div className="space-y-3">
                  <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3.5 text-xs space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-emerald-300 flex items-center gap-1.5">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Verified project from{" "}
                        <span className="font-mono">
                          {parsedBundle.manifest.sourceRoomId}
                        </span>
                      </span>
                      <span className="font-mono text-zinc-300">
                        {parsedBundle.manifest.meta.bpm} BPM ·{" "}
                        {parseSessionMode(parsedBundle.manifest.meta.mode) ===
                        "freejam"
                          ? "FreeJam"
                          : `${parsedBundle.manifest.meta.loopBars}b`}
                      </span>
                    </div>
                    <div className="text-zinc-400">
                      {parsedBundle.manifest.tracks.length} track
                      {parsedBundle.manifest.tracks.length === 1 ? "" : "s"} ·{" "}
                      {parsedBundle.manifest.subtracks.length} lane
                      {parsedBundle.manifest.subtracks.length === 1 ? "" : "s"}{" "}
                      · {parsedBundle.manifest.clips.length} clip
                      {parsedBundle.manifest.clips.length === 1 ? "" : "s"} ·{" "}
                      {parsedBundle.audioBlobs.size} verified audio file
                      {parsedBundle.audioBlobs.size === 1 ? "" : "s"} (
                      {formatBytes(parsedBundle.totalAudioBytes)})
                    </div>
                    {parsedBundle.missingAudioHashes.length > 0 && (
                      <div className="text-amber-300 flex items-center gap-1.5 pt-1">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        <span>
                          {parsedBundle.missingAudioHashes.length} audio clip
                          {parsedBundle.missingAudioHashes.length === 1
                            ? " is"
                            : "s are"}{" "}
                          not bundled (will show &ldquo;fetching…&rdquo; unless
                          cached locally or held by a peer).
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="space-y-2">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                      Track Ownership
                    </div>
                    <label className="flex items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/50 p-2.5 cursor-pointer">
                      <input
                        type="radio"
                        name="import-ownership"
                        checked={ownershipMode === "claim"}
                        onChange={() => setOwnershipMode("claim")}
                        className="mt-0.5 accent-sky-400 cursor-pointer"
                      />
                      <div className="text-xs">
                        <div className="font-medium text-zinc-100">
                          Import lanes into my track (editable)
                        </div>
                        <p className="text-zinc-400">
                          You can immediately drag, rename, mute, and delete all
                          imported clips.
                        </p>
                      </div>
                    </label>
                    <label className="flex items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/50 p-2.5 cursor-pointer">
                      <input
                        type="radio"
                        name="import-ownership"
                        checked={ownershipMode === "preserve"}
                        onChange={() => setOwnershipMode("preserve")}
                        className="mt-0.5 accent-sky-400 cursor-pointer"
                      />
                      <div className="text-xs">
                        <div className="font-medium text-zinc-100">
                          Preserve original contributor tracks (read-only)
                        </div>
                        <p className="text-zinc-400">
                          Keeps separate color-coded tracks for playback and
                          local Mute/Solo.
                        </p>
                      </div>
                    </label>

                    <label className="flex items-center gap-2 pt-1 text-xs text-zinc-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={applyTempoAndLoop}
                        onChange={(e) => setApplyTempoAndLoop(e.target.checked)}
                        className="accent-sky-400 cursor-pointer"
                      />
                      <span>
                        Apply project BPM ({parsedBundle.manifest.meta.bpm}) &{" "}
                        {parseSessionMode(parsedBundle.manifest.meta.mode) ===
                        "freejam"
                          ? "FreeJam mode"
                          : `SyncLoop (${parsedBundle.manifest.meta.loopBars} bars)`}
                      </span>
                    </label>
                  </div>

                  <button
                    type="button"
                    data-testid="project-import-submit"
                    disabled={importing}
                    onClick={handleConfirmImport}
                    className="w-full h-10 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 text-zinc-950 font-semibold text-sm flex items-center justify-center gap-2 transition cursor-pointer"
                  >
                    <Upload className="h-4 w-4" />
                    <span>
                      {importing
                        ? "Importing into room…"
                        : `Import ${parsedBundle.manifest.clips.length} Clip${parsedBundle.manifest.clips.length === 1 ? "" : "s"} into Room`}
                    </span>
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
