import { PREVIEW_PREFIX, roomKeyFingerprint } from "../config";
import { readPref, writePref } from "../prefs";

export type RoomCredentialState =
  | "private"
  | "open"
  | "unknown"
  | "missing-key";

export interface LocalRoomEntry {
  /** Unique key distinguishing same-slug rooms with different keys. */
  storageId: string;
  roomId: string;
  roomKey?: string;
  credentialState: RoomCredentialState;
  lastVisitedAt: number;
  source: "history" | "indexeddb";
}

const STORAGE_KEY = PREVIEW_PREFIX
  ? `jamsync_rooms:${PREVIEW_PREFIX}`
  : "jamsync_rooms";
const MAX_STORED_ROOMS = 200;

// Unambiguous lowercase base32-like alphabet (excludes 0, o, 1, l, i)
const ID_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

const ADJECTIVES = [
  "amber",
  "bright",
  "coral",
  "cosmic",
  "crimson",
  "electric",
  "emerald",
  "golden",
  "indigo",
  "lunar",
  "midnight",
  "neon",
  "silver",
  "solar",
  "sonic",
  "velvet",
] as const;

const NOUNS = [
  "bass",
  "beat",
  "chord",
  "drift",
  "echo",
  "funk",
  "groove",
  "jam",
  "loop",
  "pulse",
  "riff",
  "spark",
  "synth",
  "tempo",
  "vibe",
  "wave",
] as const;

const UNIQUE_SUFFIX_REGEX = /-[a-hjkmnp-z2-9]{6}$/;

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function randomFromAlphabet(length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ID_ALPHABET[(bytes[i] ?? 0) % ID_ALPHABET.length] ?? "k";
  }
  return out;
}

/**
 * Backwards-compatible normalization for existing room IDs (invite links,
 * IndexedDB names, stored history). Preserves legacy slugs such as
 * `friday--jam` or `jam-` without rewriting them.
 */
export function normalizeExistingRoomId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .slice(0, 48);
}

/**
 * Stricter slug formatting used only when creating a brand-new room ID.
 */
export function sanitizeNewRoomSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function makeRoomStorageId(roomId: string, roomKey?: string): string {
  return roomKey && roomKey.length > 0
    ? `${roomId}#${roomKeyFingerprint(roomKey)}`
    : roomId;
}

/**
 * True when a room ID already carries a 6-char random collision-resistant suffix.
 */
export function hasUniqueSuffix(roomId: string): boolean {
  return UNIQUE_SUFFIX_REGEX.test(sanitizeNewRoomSlug(roomId));
}

/**
 * Generates a collision-resistant room ID using crypto.getRandomValues.
 * - Without a custom prefix: `<adjective>-<noun>-<6-char>` (~227 billion combinations).
 * - With a custom prefix: `<prefix>-<6-char>` (replacing any existing 6-char suffix).
 */
export function generateUniqueRoomId(customPrefix?: string): string {
  const suffix = randomFromAlphabet(6);
  if (customPrefix) {
    const clean = sanitizeNewRoomSlug(customPrefix).replace(
      UNIQUE_SUFFIX_REGEX,
      ""
    );
    if (clean) {
      const base = clean.slice(0, 41).replace(/-+$/, "");
      return `${base}-${suffix}`;
    }
  }
  const pick = randomBytes(2);
  const adj = ADJECTIVES[(pick[0] ?? 0) % ADJECTIVES.length] ?? "velvet";
  const noun = NOUNS[(pick[1] ?? 0) % NOUNS.length] ?? "groove";
  return `${adj}-${noun}-${suffix}`;
}

/**
 * Generates a 128-bit URL-safe base64url room secret for the `#key=` fragment.
 * Never transmitted over HTTP; used by Trystero for E2E encrypted P2P rooms.
 */
export function generateRoomKey(): string {
  const bytes = randomBytes(16);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Parses either a plain room ID or a full JamSync invite URL pasted into the Room ID field.
 * Preserves exact legacy room IDs and exact non-empty `#key=` values when an invite URL is pasted.
 */
export function parseRoomInput(raw: string): {
  roomId: string;
  roomKey?: string;
  wasUrl: boolean;
} {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const roomParam = parsed.searchParams.get("room");
      const hashKey =
        new URLSearchParams(parsed.hash.replace(/^#/, "")).get("key") ?? "";
      if (roomParam) {
        return {
          roomId: normalizeExistingRoomId(roomParam),
          roomKey: hashKey.length > 0 ? hashKey : undefined,
          wasUrl: true,
        };
      }
    } catch {
      // Fall through to plain room ID handling
    }
  }
  return { roomId: normalizeExistingRoomId(trimmed), wasUrl: false };
}

/**
 * Synchronous read of locally recorded sessions from localStorage.
 * Preserves exact non-empty keys (including whitespace if present in a `#key=` link).
 */
export function getStoredLocalRooms(): LocalRoomEntry[] {
  const raw = readPref(STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const entries: LocalRoomEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const roomId =
        typeof rec.roomId === "string"
          ? normalizeExistingRoomId(rec.roomId)
          : "";
      if (!roomId) continue;
      const roomKey =
        typeof rec.roomKey === "string" && rec.roomKey.length > 0
          ? rec.roomKey
          : undefined;
      const storageId = makeRoomStorageId(roomId, roomKey);
      if (seen.has(storageId)) continue;
      seen.add(storageId);
      const lastVisitedAt =
        typeof rec.lastVisitedAt === "number" &&
        Number.isFinite(rec.lastVisitedAt)
          ? rec.lastVisitedAt
          : 0;
      entries.push({
        storageId,
        roomId,
        roomKey,
        credentialState: roomKey ? "private" : "open",
        lastVisitedAt,
        source: "history",
      });
    }
    return entries.sort((a, b) => b.lastVisitedAt - a.lastVisitedAt);
  } catch {
    return [];
  }
}

/**
 * Discovers all locally persisted rooms by merging localStorage history with
 * any `jamsync:<room>` IndexedDB databases (scoped to PREVIEW_PREFIX).
 *
 * IndexedDB-only databases (no recorded history entry) are never silently
 * assumed to be public/open:
 * - Key-fingerprinted DBs (`<room>#k_...`) are flagged `missing-key`
 * - Legacy un-fingerprinted DBs (`<room>`) are flagged `unknown`
 */
export async function discoverLocalRooms(): Promise<LocalRoomEntry[]> {
  const stored = getStoredLocalRooms();
  const byStorageId = new Map<string, LocalRoomEntry>(
    stored.map((entry) => [entry.storageId, entry])
  );

  try {
    if (
      typeof indexedDB !== "undefined" &&
      typeof indexedDB.databases === "function"
    ) {
      const dbs = await indexedDB.databases();
      const dbPrefix = PREVIEW_PREFIX
        ? `jamsync:${PREVIEW_PREFIX}:`
        : "jamsync:";

      for (const db of dbs) {
        const name = db.name;
        if (!name || !name.startsWith(dbPrefix)) continue;
        const remainder = name.slice(dbPrefix.length);
        // On main site (no PREVIEW_PREFIX), ignore PR preview DBs (`pr-N:...`)
        if (!PREVIEW_PREFIX && /^pr-\d+:/.test(remainder)) continue;

        const hashIdx = remainder.indexOf("#");
        if (hashIdx >= 0) {
          const roomId = normalizeExistingRoomId(remainder.slice(0, hashIdx));
          const fingerprint = remainder.slice(hashIdx + 1);
          if (!roomId || !fingerprint) continue;
          const storageId = `${roomId}#${fingerprint}`;
          if (byStorageId.has(storageId)) continue;
          byStorageId.set(storageId, {
            storageId,
            roomId,
            credentialState: "missing-key",
            lastVisitedAt: 0,
            source: "indexeddb",
          });
        } else {
          const roomId = normalizeExistingRoomId(remainder);
          if (!roomId || byStorageId.has(roomId)) continue;
          byStorageId.set(roomId, {
            storageId: roomId,
            roomId,
            credentialState: "unknown",
            lastVisitedAt: 0,
            source: "indexeddb",
          });
        }
      }
    }
  } catch {
    // indexedDB.databases() unavailable or restricted; localStorage history still works
  }

  return Array.from(byStorageId.values()).sort((a, b) => {
    if (b.lastVisitedAt !== a.lastVisitedAt) {
      return b.lastVisitedAt - a.lastVisitedAt;
    }
    return a.roomId.localeCompare(b.roomId);
  });
}

/**
 * Upserts a room into the user's local room history (most recent first).
 * Indexed by `(roomId, keyFingerprint)` so differently keyed rooms with the
 * same slug never overwrite each other's saved credentials.
 */
export function recordLocalRoom(roomId: string, roomKey?: string): void {
  const cleanId = normalizeExistingRoomId(roomId);
  if (!cleanId) return;

  const exactKey =
    typeof roomKey === "string" && roomKey.length > 0 ? roomKey : undefined;
  const storageId = makeRoomStorageId(cleanId, exactKey);

  const existing = getStoredLocalRooms();
  const next: LocalRoomEntry[] = [
    {
      storageId,
      roomId: cleanId,
      roomKey: exactKey,
      credentialState: exactKey ? ("private" as const) : ("open" as const),
      lastVisitedAt: Date.now(),
      source: "history" as const,
    },
    ...existing.filter((e) => e.storageId !== storageId),
  ].slice(0, MAX_STORED_ROOMS);

  writePref(
    STORAGE_KEY,
    JSON.stringify(
      next.map(({ roomId: id, roomKey: key, lastVisitedAt }) => ({
        roomId: id,
        ...(key !== undefined ? { roomKey: key } : {}),
        lastVisitedAt,
      }))
    )
  );
}

/**
 * Formats a friendly relative timestamp for the Previous Sessions dropdown.
 */
export function formatLastVisited(timestamp: number): string {
  if (!timestamp) return "Saved locally";
  const diffMs = Math.max(0, Date.now() - timestamp);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "Yesterday";
  if (days < 30) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString();
}
