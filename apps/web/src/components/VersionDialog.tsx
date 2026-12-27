import { useEffect, type DialogHTMLAttributes, type RefObject } from "react";
import { ArrowRight, ExternalLink, GitCommitHorizontal, Tag, X } from "lucide-react";

interface VersionDialogProps {
  dialogRef: RefObject<HTMLDialogElement | null>;
}

const lightDismissAttr = {
  closedby: "any",
} as unknown as DialogHTMLAttributes<HTMLDialogElement>;

export function VersionDialog({ dialogRef }: VersionDialogProps) {
  const info = __RELEASE_INFO__;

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

  const handleClose = () => {
    dialogRef.current?.close();
  };

  return (
    <dialog
      ref={dialogRef}
      {...lightDismissAttr}
      aria-labelledby="version-dialog-title"
      onKeyDown={(event) => event.stopPropagation()}
      className="m-auto w-[min(94dvw,36rem)] max-h-[90dvh] rounded-2xl border border-zinc-800 bg-zinc-900 p-0 text-zinc-100 shadow-2xl shadow-black/70 overflow-hidden"
    >
      <div className="flex flex-col max-h-[90dvh]">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-zinc-800 px-5 py-4 bg-zinc-950/60">
          <div className="flex items-center gap-3">
            <img
              src="./jamsync-logo.png"
              alt=""
              className="h-10 w-10 rounded-xl object-contain shrink-0 drop-shadow-sm"
            />
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h1
                  id="version-dialog-title"
                  className="text-lg font-bold tracking-tight text-zinc-100 leading-none"
                >
                  JamSync
                </h1>
                <span className="inline-flex items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-xs font-mono font-semibold text-sky-300">
                  <Tag className="h-3 w-3" />
                  {info.version}
                </span>
              </div>
              <p className="mt-1 text-xs text-zinc-400">
                Collaborative loop-based web DAW
                {info.currentTagDate ? ` · Released ${info.currentTagDate}` : ""}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            aria-label="Close version dialog"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 transition cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Version Comparison Bar */}
        <div className="px-5 py-3 border-b border-zinc-800/80 bg-zinc-900 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 font-mono text-zinc-300">
            {info.previousTag && info.currentTag ? (
              <>
                <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-400">
                  {info.previousTag}
                </span>
                <ArrowRight className="h-3.5 w-3.5 text-zinc-500" />
                <span className="rounded bg-sky-500/15 border border-sky-500/30 px-1.5 py-0.5 text-sky-300 font-semibold">
                  {info.currentTag}
                </span>
              </>
            ) : info.currentTag ? (
              <span className="rounded bg-sky-500/15 border border-sky-500/30 px-1.5 py-0.5 text-sky-300 font-semibold">
                {info.currentTag}
              </span>
            ) : (
              <span className="text-zinc-400 font-sans">
                Tag metadata unavailable in this build
              </span>
            )}
          </div>

          {info.diffStat && (
            <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums">
              <span className="text-zinc-400">
                {info.diffStat.filesChanged} file
                {info.diffStat.filesChanged === 1 ? "" : "s"}
              </span>
              <span className="text-emerald-400">
                +{info.diffStat.insertions}
              </span>
              <span className="text-rose-400">
                -{info.diffStat.deletions}
              </span>
            </div>
          )}
        </div>

        {/* Changelog Commit List */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              {info.previousTag && info.currentTag
                ? `Changelog (${info.commits.length} commit${info.commits.length === 1 ? "" : "s"})`
                : "Recent Commits"}
            </h2>
          </div>

          {info.commits.length === 0 ? (
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 px-4 py-6 text-center text-xs text-zinc-500">
              No commit differences were bundled for this build.
            </div>
          ) : (
            <ul className="space-y-2">
              {info.commits.map((commit) => (
                <li
                  key={commit.hash}
                  className="rounded-lg border border-zinc-800/80 bg-zinc-950/60 px-3 py-2.5 flex items-start gap-2.5"
                >
                  <GitCommitHorizontal className="h-4 w-4 text-sky-400 shrink-0 mt-0.5" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-zinc-100 leading-snug break-words">
                      {commit.subject}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500">
                      {info.repoUrl ? (
                        <a
                          href={`${info.repoUrl}/commit/${commit.hash}`}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono text-sky-400/90 hover:text-sky-300 hover:underline"
                        >
                          {commit.hash}
                        </a>
                      ) : (
                        <span className="font-mono text-zinc-400">
                          {commit.hash}
                        </span>
                      )}
                      <span>·</span>
                      <span>{commit.author}</span>
                      <span>·</span>
                      <span className="tabular-nums">{commit.date}</span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-zinc-800 px-5 py-3 bg-zinc-950/60">
          <div>
            {info.compareUrl && (
              <a
                href={info.compareUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-400 hover:text-sky-300 transition"
              >
                <span>
                  {info.previousTag ? "View full diff on GitHub" : "View release on GitHub"}
                </span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            )}
          </div>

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
