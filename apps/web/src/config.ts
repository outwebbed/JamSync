/**
 * Where the JamSync server lives.
 *
 * - `VITE_SERVER_URL` set (e.g. https://jamsync.example.com): REST and
 *   WebSocket traffic go there (cross-origin).
 * - Unset in dev: same-origin `/api` and `/yjs`, handled by the Vite proxy.
 * - Unset in a production build (e.g. static GitHub Pages): no server, so the
 *   app runs as a local-only "solo" session.
 */
const rawServerUrl = (
  (import.meta.env.VITE_SERVER_URL as string | undefined) ?? ""
)
  .trim()
  .replace(/\/+$/, "");

export const SERVER_URL = rawServerUrl;

/** True when there is a server to talk to (configured, or the dev proxy). */
export const HAS_SERVER = rawServerUrl.length > 0 || import.meta.env.DEV;

/** Absolute-or-same-origin URL for a server path such as `/api/audio/x`. */
export function serverHttpUrl(path: string): string {
  return `${rawServerUrl}${path}`;
}

/** ws(s) base URL of the Yjs endpoint. */
export function serverWsUrl(): string {
  if (rawServerUrl) {
    return `${rawServerUrl.replace(/^http/i, "ws")}/yjs`;
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/yjs`;
}

/** Turns a stored clip `audioUrl` into something fetchable from this page. */
export function resolveAudioUrl(url: string): string {
  return url.startsWith("/api/") ? serverHttpUrl(url) : url;
}

/**
 * `pr-N` when the page is served from a PR preview (`/pr-preview/pr-N/`).
 * Previews share the main site's origin, so browser storage and same-origin
 * BroadcastChannels are namespaced with this.
 */
export const PREVIEW_PREFIX: string =
  window.location.pathname.match(/\/pr-preview\/(pr-\d+)\//)?.[1] ?? "";

/** Optional room secret from the URL fragment (`#key=...`); never sent to a server. */
export function getRoomKey(): string {
  return new URLSearchParams(window.location.hash.replace(/^#/, "")).get("key") ?? "";
}

/**
 * Deterministic 64-bit fingerprint of a non-empty room key, used only locally
 * (IndexedDB DB name, BroadcastChannel name, and local history deduplication)
 * so differently keyed rooms with the same slug never share storage or local
 * tab traffic. Never sent to any server.
 */
export function roomKeyFingerprint(roomKey: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < roomKey.length; i++) {
    const ch = roomKey.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(36).padStart(7, "0");
  const part2 = (h2 >>> 0).toString(36).padStart(7, "0");
  return `k_${part1}${part2}`;
}

/**
 * Local-only namespace for a room: preview prefix + room id + optional key
 * fingerprint so keyed and unkeyed rooms stay isolated locally.
 */
export function localRoomKey(roomId: string, roomKey = ""): string {
  const base = PREVIEW_PREFIX ? `${PREVIEW_PREFIX}:${roomId}` : roomId;
  return roomKey.length > 0 ? `${base}#${roomKeyFingerprint(roomKey)}` : base;
}
