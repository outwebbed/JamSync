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

/** Local-only namespace for a room: preview prefix + room id. */
export function localRoomKey(roomId: string): string {
  return PREVIEW_PREFIX ? `${PREVIEW_PREFIX}:${roomId}` : roomId;
}
