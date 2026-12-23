import { useEffect, useState, type FormEvent } from "react";
import { CONTRIBUTOR_COLORS } from "@jamsync/shared";
import {
  History,
  Link2,
  Lock,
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
  parseRoomInput,
  sanitizeRoomId,
  type LocalRoomEntry,
} from "../sync/roomHistory";

interface JoinModalProps {
  /** Room ID explicitly provided in the URL (`?room=...`), or null if landing on root. */
  urlRoom: string | null;
  /** Optional `#key=...` secret from the URL fragment. */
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

  const [selectedPreviousId, setSelectedPreviousId] = useState<string>(
    () => getStoredLocalRooms()[0]?.roomId ?? ""
  );

  const [newRoomId, setNewRoomId] = useState<string>(() =>
    generateUniqueRoomId()
  );
  const [privateRoom, setPrivateRoom] = useState(true);
  const [pastedKey, setPastedKey] = useState<string | null>(null);
  const [hasUserChangedMode, setHasUserChangedMode] = useState(false);

  // Also discover any legacy rooms stored only in IndexedDB (`jamsync:<room>`)
  useEffect(() => {
    let cancelled = false;
    void discoverLocalRooms().then((rooms) => {
      if (cancelled) return;
      setLocalRooms(rooms);
      if (rooms.length > 0) {
        setSelectedPreviousId((prev) => prev || rooms[0]?.roomId || "");
        if (!urlRoom && !hasUserChangedMode) {
          setMode((current) => (current === "new" ? "previous" : current));
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [hasUserChangedMode, urlRoom]);

  const selectedPrevious =
    localRooms.find((r) => r.roomId === selectedPreviousId) ??
    localRooms[0] ??
    null;

  // If URL matched a room we already know locally and the URL omitted #key,
  // don't overwrite a saved key unless needed — keep URL's explicit key as-is.
  const invitedSavedEntry = urlRoom
    ? localRooms.find((r) => r.roomId === sanitizeRoomId(urlRoom))
    : undefined;
  const effectiveInvitedKey = urlRoomKey || invitedSavedEntry?.roomKey || "";

  const handleSelectMode = (nextMode: RoomMode) => {
    setHasUserChangedMode(true);
    setMode(nextMode);
  };

  const handleNewRoomInput = (value: string) => {
    const parsed = parseRoomInput(value);
    if (parsed.wasUrl) {
      setNewRoomId(parsed.roomId);
      setPastedKey(parsed.roomKey ?? null);
      setPrivateRoom(Boolean(parsed.roomKey));
    } else {
      setNewRoomId(value);
      setPastedKey(null);
    }
  };

  const handleRegenerateId = () => {
    setPastedKey(null);
    setNewRoomId(generateUniqueRoomId());
  };

  const handleAppendUniqueSuffix = () => {
    setPastedKey(null);
    setNewRoomId(generateUniqueRoomId(newRoomId));
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim() || "Musician";

    if (mode === "invited" && urlRoom) {
      const cleanRoom = sanitizeRoomId(urlRoom) || generateUniqueRoomId();
      onJoin({
        name: cleanName,
        color,
        room: cleanRoom,
        roomKey: effectiveInvitedKey,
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

    const cleanRoom = sanitizeRoomId(newRoomId) || generateUniqueRoomId();
    const roomKey = pastedKey
      ? pastedKey
      : privateRoom
        ? generateRoomKey()
        : "";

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
    !pastedKey &&
    !hasUniqueSuffix(newRoomId);

  return (
    <div className="fixed inset-0 z-50 bg-zinc-950/90 backdrop-blur-sm flex items-center justify-center p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl p-6 space-y-5"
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
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500 focus:outline-none"
            />
          </label>

          {/* Session Mode Selector (shown when invite link or local sessions exist) */}
          {(urlRoom || localRooms.length > 0) && (
            <div className="flex items-center gap-1 rounded-lg bg-zinc-950 p-1 border border-zinc-800">
              {urlRoom && (
                <button
                  type="button"
                  onClick={() => handleSelectMode("invited")}
                  className={`flex-1 flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition cursor-pointer ${
                    mode === "invited"
                      ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <Link2 className="h-3.5 w-3.5" />
                  <span>Invite Link</span>
                </button>
              )}
              {localRooms.length > 0 && (
                <button
                  type="button"
                  onClick={() => handleSelectMode("previous")}
                  className={`flex-1 flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition cursor-pointer ${
                    mode === "previous"
                      ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <History className="h-3.5 w-3.5" />
                  <span>Previous ({localRooms.length})</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => handleSelectMode("new")}
                className={`flex-1 flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition cursor-pointer ${
                  mode === "new"
                    ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>New Room</span>
              </button>
            </div>
          )}

          {/* Mode 1: Invited via URL */}
          {mode === "invited" && urlRoom && (
            <div className="rounded-lg border border-sky-500/30 bg-sky-500/5 p-3 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-sky-300 flex items-center gap-1.5">
                  <Link2 className="h-3.5 w-3.5" />
                  Joining room from invite link
                </span>
                {effectiveInvitedKey && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                    <Lock className="h-2.5 w-2.5" />
                    Private key
                  </span>
                )}
              </div>
              <div className="font-mono text-sm text-zinc-100 truncate">
                {sanitizeRoomId(urlRoom)}
              </div>
            </div>
          )}

          {/* Mode 2: Previous Local Sessions Dropdown */}
          {mode === "previous" && localRooms.length > 0 && (
            <div className="space-y-1.5">
              <label className="block">
                <span className="text-xs font-medium text-zinc-300">
                  Previous Local Sessions
                </span>
                <div className="mt-1 flex items-center rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2">
                  <History className="h-4 w-4 text-sky-400 mr-2 shrink-0" />
                  <select
                    aria-label="Previous Local Sessions"
                    value={selectedPrevious?.roomId ?? ""}
                    onChange={(e) => setSelectedPreviousId(e.target.value)}
                    className="w-full bg-zinc-950 text-sm font-mono text-zinc-100 focus:outline-none cursor-pointer"
                  >
                    {localRooms.map((entry) => (
                      <option key={entry.roomId} value={entry.roomId}>
                        {entry.roomId}
                        {entry.roomKey ? " 🔒" : ""} —{" "}
                        {formatLastVisited(entry.lastVisitedAt)}
                      </option>
                    ))}
                  </select>
                </div>
              </label>

              {selectedPrevious && (
                <p className="text-[11px] text-zinc-400 flex items-center gap-1.5">
                  {selectedPrevious.roomKey ? (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                      <span>
                        Private invite key saved locally — bandmates need your
                        shared link to join.
                      </span>
                    </>
                  ) : (
                    <span>
                      Open room stored in this browser (no private{" "}
                      <code className="font-mono text-zinc-300">#key</code>).
                    </span>
                  )}
                </p>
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
                <div className="mt-1 flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 focus-within:border-sky-500">
                  <Radio className="h-4 w-4 text-sky-400 shrink-0" />
                  <input
                    type="text"
                    required
                    maxLength={200}
                    value={newRoomId}
                    onChange={(e) => handleNewRoomInput(e.target.value)}
                    placeholder="e.g., velvet-groove-k7m4x9 or paste invite URL"
                    className="w-full bg-transparent text-sm font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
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
                <label className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2.5 py-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={privateRoom}
                    onChange={(e) => setPrivateRoom(e.target.checked)}
                    className="mt-0.5 accent-sky-400 cursor-pointer"
                  />
                  <span className="text-[11px] leading-snug text-zinc-300">
                    <span className="font-medium text-zinc-100 inline-flex items-center gap-1">
                      <Lock className="h-3 w-3 text-emerald-400" />
                      Private invite link (recommended)
                    </span>
                    <span className="block text-zinc-500 mt-0.5">
                      Adds a 128-bit secret in the URL fragment (
                      <code className="font-mono text-zinc-400">#key=</code>) so
                      uninvited guests can&apos;t join or overwrite your jam.
                    </span>
                  </span>
                </label>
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
          className="w-full rounded-xl bg-sky-500 hover:bg-sky-400 text-zinc-950 font-semibold py-2.5 text-sm transition cursor-pointer shadow-lg shadow-sky-500/20"
        >
          {mode === "previous"
            ? "Resume Session"
            : mode === "invited"
              ? "Join Invited Room"
              : "Start New Session"}
        </button>
      </form>
    </div>
  );
}
