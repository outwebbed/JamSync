import { useEffect, useRef, useState, type FormEvent } from "react";
import { CONTRIBUTOR_COLORS } from "@jamsync/shared";
import {
  AlertTriangle,
  History,
  Link2,
  Lock,
  LockOpen,
  Plus,
  Radio,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  discoverLocalRooms,
  formatLastVisited,
  generateRoomKey,
  generateUniqueRoomId,
  getStoredLocalRooms,
  hasUniqueSuffix,
  normalizeExistingRoomId,
  parseRoomInput,
  sanitizeNewRoomSlug,
  type LocalRoomEntry,
} from "../sync/roomHistory";

interface JoinModalProps {
  /** Room ID explicitly provided in the URL (`?room=...`), or null if landing on root. */
  urlRoom: string | null;
  /** Optional `#key=...` secret from the URL fragment (exact string, untrimmed). */
  urlRoomKey: string;
  initialName: string;
  initialColor: string;
  onJoin: (params: {
    name: string;
    color: string;
    room: string;
    roomKey: string;
  }) => void;
}

type RoomMode = "invited" | "previous" | "new";

export function JoinModal({
  urlRoom,
  urlRoomKey,
  initialName,
  initialColor,
  onJoin,
}: JoinModalProps) {
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState(initialColor);

  // Synchronous initial snapshot from localStorage so there's zero flicker
  const [localRooms, setLocalRooms] = useState<LocalRoomEntry[]>(() =>
    getStoredLocalRooms()
  );

  const [mode, setMode] = useState<RoomMode>(() => {
    if (urlRoom) return "invited";
    return getStoredLocalRooms().length > 0 ? "previous" : "new";
  });

  const [selectedStorageId, setSelectedStorageId] = useState<string>(
    () => getStoredLocalRooms()[0]?.storageId ?? ""
  );
  const [confirmOpenUnknown, setConfirmOpenUnknown] = useState(false);

  const [inviteMakePrivate, setInviteMakePrivate] = useState(false);

  const [newRoomId, setNewRoomId] = useState<string>(() =>
    generateUniqueRoomId()
  );
  const [privateRoom, setPrivateRoom] = useState(true);
  const [pastedKey, setPastedKey] = useState<string | null>(null);
  const [pastedFromUrl, setPastedFromUrl] = useState(false);
  const hasUserInteractedRef = useRef(false);

  // Also discover any rooms stored only in IndexedDB (`jamsync:<room>`)
  useEffect(() => {
    let cancelled = false;
    void discoverLocalRooms().then((rooms) => {
      if (cancelled) return;
      setLocalRooms(rooms);
      if (rooms.length > 0) {
        setSelectedStorageId((prev) => prev || rooms[0]?.storageId || "");
        if (!urlRoom && !hasUserInteractedRef.current) {
          setMode((current) => (current === "new" ? "previous" : current));
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [urlRoom]);

  const selectedPrevious =
    localRooms.find((r) => r.storageId === selectedStorageId) ??
    localRooms[0] ??
    null;

  const normalizedUrlRoom = urlRoom ? normalizeExistingRoomId(urlRoom) : null;
  const hasExplicitUrlKey = urlRoomKey.length > 0;

  const handleSelectMode = (nextMode: RoomMode) => {
    hasUserInteractedRef.current = true;
    setConfirmOpenUnknown(false);
    setMode(nextMode);
  };

  const handleNewRoomInput = (value: string) => {
    hasUserInteractedRef.current = true;
    const parsed = parseRoomInput(value);
    if (parsed.wasUrl) {
      setNewRoomId(parsed.roomId);
      setPastedFromUrl(true);
      setPastedKey(parsed.roomKey ?? null);
      setPrivateRoom(Boolean(parsed.roomKey));
    } else {
      setNewRoomId(value);
      setPastedFromUrl(false);
      setPastedKey(null);
    }
  };

  const handleRegenerateId = () => {
    hasUserInteractedRef.current = true;
    setPastedFromUrl(false);
    setPastedKey(null);
    setNewRoomId(generateUniqueRoomId());
  };

  const handleAppendUniqueSuffix = () => {
    hasUserInteractedRef.current = true;
    setPastedFromUrl(false);
    setPastedKey(null);
    setNewRoomId(generateUniqueRoomId(newRoomId));
  };

  const handleTogglePrivateRoom = (checked: boolean) => {
    hasUserInteractedRef.current = true;
    setPrivateRoom(checked);
  };

  const cannotResumeSelected =
    mode === "previous" &&
    selectedPrevious !== null &&
    (selectedPrevious.credentialState === "missing-key" ||
      (selectedPrevious.credentialState === "unknown" && !confirmOpenUnknown));

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (cannotResumeSelected) return;

    const cleanName = name.trim() || "Musician";

    if (mode === "invited" && normalizedUrlRoom) {
      const roomKey = hasExplicitUrlKey
        ? urlRoomKey
        : inviteMakePrivate
          ? generateRoomKey()
          : "";
      onJoin({
        name: cleanName,
        color,
        room: normalizedUrlRoom,
        roomKey,
      });
      return;
    }

    if (mode === "previous" && selectedPrevious) {
      onJoin({
        name: cleanName,
        color,
        room: selectedPrevious.roomId,
        roomKey: selectedPrevious.roomKey ?? "",
      });
      return;
    }

    const cleanRoom = pastedFromUrl
      ? normalizeExistingRoomId(newRoomId) || generateUniqueRoomId()
      : sanitizeNewRoomSlug(newRoomId) || generateUniqueRoomId();
    const roomKey =
      pastedKey !== null ? pastedKey : privateRoom ? generateRoomKey() : "";

    onJoin({
      name: cleanName,
      color,
      room: cleanRoom,
      roomKey,
    });
  };

  const showCustomSuffixHint =
    mode === "new" &&
    newRoomId.trim().length > 0 &&
    !pastedFromUrl &&
    !hasUniqueSuffix(newRoomId);

  return (
    <div className="fixed inset-0 z-50 bg-zinc-950/90 backdrop-blur-sm overflow-y-auto overscroll-contain flex items-start sm:items-center justify-center p-3 sm:p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md min-w-0 my-auto rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl p-4 sm:p-6 space-y-4 sm:space-y-5"
      >
        <div className="flex items-center gap-3">
          <img
            src="./jamsync-logo.png"
            alt="JamSync logo"
            className="h-12 w-12 rounded-xl object-contain shrink-0 drop-shadow-md"
          />
          <div>
            <h1 className="text-xl font-bold tracking-tight text-zinc-100">
              Join JamSync Room
            </h1>
            <p className="text-xs text-zinc-400">
              Loop-synced collaborative web DAW • Local-first audio transport
            </p>
          </div>
        </div>

        <div className="space-y-3.5">
          <label className="block">
            <span className="text-xs font-medium text-zinc-300">
              Your Display Name
            </span>
            <input
              type="text"
              required
              autoFocus
              maxLength={28}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g., Mike, Pablo, Raph"
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-base sm:text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500 focus:outline-none"
            />
          </label>

          {/* Session Mode Selector (shown when invite link or local sessions exist) */}
          {(normalizedUrlRoom || localRooms.length > 0) && (
            <div className="flex flex-wrap items-center gap-1 rounded-lg bg-zinc-950 p-1 border border-zinc-800">
              {normalizedUrlRoom && (
                <button
                  type="button"
                  onClick={() => handleSelectMode("invited")}
                  className={`flex-1 min-w-0 flex items-center justify-center gap-1 sm:gap-1.5 rounded-md px-1.5 sm:px-2 py-1.5 text-[11px] sm:text-xs font-medium whitespace-nowrap transition cursor-pointer ${
                    mode === "invited"
                      ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <Link2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">Invite Link</span>
                </button>
              )}
              {localRooms.length > 0 && (
                <button
                  type="button"
                  onClick={() => handleSelectMode("previous")}
                  className={`flex-1 min-w-0 flex items-center justify-center gap-1 sm:gap-1.5 rounded-md px-1.5 sm:px-2 py-1.5 text-[11px] sm:text-xs font-medium whitespace-nowrap transition cursor-pointer ${
                    mode === "previous"
                      ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <History className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">Previous ({localRooms.length})</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => handleSelectMode("new")}
                className={`flex-1 min-w-0 flex items-center justify-center gap-1 sm:gap-1.5 rounded-md px-1.5 sm:px-2 py-1.5 text-[11px] sm:text-xs font-medium whitespace-nowrap transition cursor-pointer ${
                  mode === "new"
                    ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Plus className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">New Room</span>
              </button>
            </div>
          )}

          {/* Mode 1: Invited via URL */}
          {mode === "invited" && normalizedUrlRoom && (
            <div className="space-y-2">
              <div
                className={`rounded-lg border p-3 space-y-1.5 ${
                  hasExplicitUrlKey || inviteMakePrivate
                    ? "border-emerald-500/30 bg-emerald-500/5"
                    : "border-amber-500/30 bg-amber-500/5"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-[11px] font-medium text-zinc-200 flex items-center gap-1.5">
                    <Link2 className="h-3.5 w-3.5 text-sky-400" />
                    Room from URL
                  </span>
                  {hasExplicitUrlKey ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                      <Lock className="h-2.5 w-2.5" />
                      Private invite key
                    </span>
                  ) : inviteMakePrivate ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                      <Lock className="h-2.5 w-2.5" />
                      New private key
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                      <LockOpen className="h-2.5 w-2.5" />
                      Open room (no key)
                    </span>
                  )}
                </div>

                <div className="font-mono text-sm text-zinc-100 truncate">
                  {normalizedUrlRoom}
                </div>

                {hasExplicitUrlKey ? (
                  <p className="text-[11px] leading-snug text-zinc-400">
                    End-to-end encrypted P2P room — only peers with this full
                    invite link (including{" "}
                    <code className="font-mono text-zinc-300">#key=</code>) can
                    join.
                  </p>
                ) : inviteMakePrivate ? (
                  <p className="text-[11px] leading-snug text-zinc-400">
                    Generates a brand-new 128-bit{" "}
                    <code className="font-mono text-zinc-300">#key=</code> for
                    this room name — isolated from both open rooms and other
                    private rooms sharing this name.
                  </p>
                ) : (
                  <p className="text-[11px] leading-snug text-zinc-400">
                    No <code className="font-mono text-zinc-300">#key=</code> in
                    this URL. Anyone who enters this room name without a key
                    joins this open room (isolated from any private keyed room
                    with the same name). Invited to a private jam? Ask for the
                    full link with{" "}
                    <code className="font-mono text-zinc-300">#key=</code>.
                  </p>
                )}
              </div>

              {!hasExplicitUrlKey && (
                <label className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2.5 py-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={inviteMakePrivate}
                    onChange={(e) => setInviteMakePrivate(e.target.checked)}
                    className="mt-0.5 accent-sky-400 cursor-pointer"
                  />
                  <span className="text-[11px] leading-snug text-zinc-300">
                    <span className="font-medium text-zinc-100 inline-flex items-center gap-1">
                      <Lock className="h-3 w-3 text-emerald-400" />
                      Start as a new private room instead (generate{" "}
                      <code className="font-mono text-zinc-300">#key=</code>)
                    </span>
                    <span className="block text-zinc-500 mt-0.5">
                      Leave unchecked to join peers using this open link; check
                      to mint a private invite link you can share.
                    </span>
                  </span>
                </label>
              )}
            </div>
          )}

          {/* Mode 2: Previous Local Sessions Dropdown */}
          {mode === "previous" && localRooms.length > 0 && (
            <div className="space-y-2">
              <label className="block">
                <span className="text-xs font-medium text-zinc-300">
                  Previous Local Sessions
                </span>
                <div className="mt-1 flex items-center min-w-0 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2">
                  <History className="h-4 w-4 text-sky-400 mr-2 shrink-0" />
                  <select
                    aria-label="Previous Local Sessions"
                    value={selectedPrevious?.storageId ?? ""}
                    onChange={(e) => {
                      setSelectedStorageId(e.target.value);
                      setConfirmOpenUnknown(false);
                    }}
                    className="w-full min-w-0 bg-zinc-950 text-base sm:text-sm font-mono text-zinc-100 focus:outline-none cursor-pointer truncate"
                  >
                    {localRooms.map((entry) => {
                      const badge =
                        entry.credentialState === "private"
                          ? " 🔒"
                          : entry.credentialState === "missing-key"
                            ? " 🔒 (key needed)"
                            : entry.credentialState === "unknown"
                              ? " ⚠"
                              : " 🔓";
                      return (
                        <option key={entry.storageId} value={entry.storageId}>
                          {entry.roomId}
                          {badge} — {formatLastVisited(entry.lastVisitedAt)}
                        </option>
                      );
                    })}
                  </select>
                </div>
              </label>

              {selectedPrevious?.credentialState === "private" && (
                <p className="text-[11px] text-zinc-400 flex items-start gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400 shrink-0 mt-0.5" />
                  <span>
                    Private room with saved{" "}
                    <code className="font-mono text-zinc-300">#key=</code> —
                    resumes end-to-end encrypted P2P sync and restores your
                    shareable invite link.
                  </span>
                </p>
              )}

              {selectedPrevious?.credentialState === "open" && (
                <p className="text-[11px] text-zinc-400 flex items-start gap-1.5">
                  <LockOpen className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    Open room (no{" "}
                    <code className="font-mono text-zinc-300">#key=</code>) —
                    anyone who enters this room name without a key can join.
                  </span>
                </p>
              )}

              {selectedPrevious?.credentialState === "missing-key" && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    This saved private room&apos;s{" "}
                    <code className="font-mono">#key=</code> is no longer in
                    browser history. Reopen its original invite link (or paste
                    the full link under <strong>New Room</strong>) to rejoin.
                  </span>
                </div>
              )}

              {selectedPrevious?.credentialState === "unknown" && (
                <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
                  <div className="flex items-start gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
                    <span>
                      Found in browser IndexedDB without a saved key record. If
                      this room was originally private, paste its full{" "}
                      <code className="font-mono">#key=</code> invite link under{" "}
                      <strong>New Room</strong> instead so you don&apos;t expose
                      its data to keyless peers.
                    </span>
                  </div>
                  <label className="flex items-start gap-2 cursor-pointer text-zinc-200">
                    <input
                      type="checkbox"
                      checked={confirmOpenUnknown}
                      onChange={(e) => setConfirmOpenUnknown(e.target.checked)}
                      className="mt-0.5 accent-amber-400 cursor-pointer"
                    />
                    <span>
                      Open without a key (publish/sync as an open room)
                    </span>
                  </label>
                </div>
              )}
            </div>
          )}

          {/* Mode 3: Start a New Room (or paste an invite URL) */}
          {mode === "new" && (
            <div className="space-y-2">
              <label className="block">
                <span className="text-xs font-medium text-zinc-300">
                  New Room ID
                </span>
                <div className="mt-1 flex items-center min-w-0 gap-1.5 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 focus-within:border-sky-500">
                  <Radio className="h-4 w-4 text-sky-400 shrink-0" />
                  <input
                    type="text"
                    required
                    maxLength={200}
                    value={newRoomId}
                    onFocus={() => {
                      hasUserInteractedRef.current = true;
                    }}
                    onChange={(e) => handleNewRoomInput(e.target.value)}
                    placeholder="e.g., velvet-groove-k7m4x9 or paste invite URL"
                    className="w-full min-w-0 bg-transparent text-base sm:text-sm font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleRegenerateId}
                    title="Generate a fresh unique room ID"
                    aria-label="Generate new room ID"
                    className="p-1 rounded-md text-zinc-400 hover:text-sky-300 hover:bg-zinc-800 transition cursor-pointer shrink-0"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                </div>
              </label>

              {showCustomSuffixHint && (
                <div className="flex items-center justify-between gap-2 text-[11px] text-amber-300/90 bg-amber-500/10 border border-amber-500/20 rounded-md px-2.5 py-1.5">
                  <span>Custom names can collide with other jams.</span>
                  <button
                    type="button"
                    onClick={handleAppendUniqueSuffix}
                    className="inline-flex items-center gap-1 font-medium text-amber-200 hover:text-white underline underline-offset-2 cursor-pointer shrink-0"
                  >
                    <Sparkles className="h-3 w-3" />
                    Add unique ID
                  </button>
                </div>
              )}

              {pastedKey ? (
                <div className="flex items-center gap-1.5 text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 rounded-md px-2.5 py-1.5">
                  <Lock className="h-3.5 w-3.5 shrink-0" />
                  <span>Invite link detected — private key extracted.</span>
                </div>
              ) : (
                <>
                  {pastedFromUrl && (
                    <div className="flex items-center gap-1.5 text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-md px-2.5 py-1.5">
                      <LockOpen className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        Open invite link detected (no{" "}
                        <code className="font-mono">#key=</code>) — exact room
                        ID preserved.
                      </span>
                    </div>
                  )}
                  <label className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2.5 py-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={privateRoom}
                      onChange={(e) => handleTogglePrivateRoom(e.target.checked)}
                      className="mt-0.5 accent-sky-400 cursor-pointer"
                    />
                    <span className="text-[11px] leading-snug text-zinc-300">
                      <span className="font-medium text-zinc-100 inline-flex items-center gap-1">
                        <Lock className="h-3 w-3 text-emerald-400" />
                        Private invite link (recommended)
                      </span>
                      <span className="block text-zinc-500 mt-0.5">
                        Generates a 128-bit secret in{" "}
                        <code className="font-mono text-zinc-400">#key=</code>{" "}
                        (never sent to a server). Bandmates join via your copied
                        invite link; anyone without the key cannot join or
                        overwrite your jam.
                      </span>
                    </span>
                  </label>
                </>
              )}
            </div>
          )}

          <div>
            <span className="text-xs font-medium text-zinc-300 block mb-2">
              Contributor Track Color
            </span>
            <div className="flex items-center gap-2 flex-wrap">
              {CONTRIBUTOR_COLORS.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  onClick={() => setColor(swatch)}
                  style={{ backgroundColor: swatch }}
                  className={`h-7 w-7 rounded-full transition cursor-pointer ${
                    color === swatch
                      ? "ring-2 ring-white ring-offset-2 ring-offset-zinc-900 scale-110"
                      : "opacity-70 hover:opacity-100"
                  }`}
                  aria-label={`Select color ${swatch}`}
                />
              ))}
            </div>
          </div>
        </div>

        <button
          type="submit"
          disabled={cannotResumeSelected}
          className={`w-full rounded-xl font-semibold py-2.5 text-sm transition shadow-lg ${
            cannotResumeSelected
              ? "bg-zinc-800 text-zinc-500 cursor-not-allowed shadow-none"
              : "bg-sky-500 hover:bg-sky-400 text-zinc-950 cursor-pointer shadow-sky-500/20"
          }`}
        >
          {mode === "previous"
            ? "Resume Session"
            : mode === "invited"
              ? inviteMakePrivate && !hasExplicitUrlKey
                ? "Start Private Session"
                : hasExplicitUrlKey
                  ? "Join Private Room"
                  : "Join Open Room"
              : privateRoom || pastedKey
                ? "Start Private Session"
                : "Start Open Session"}
        </button>
      </form>
    </div>
  );
}
