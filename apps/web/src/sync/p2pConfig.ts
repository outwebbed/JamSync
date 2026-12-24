/**
 * Shared P2P signaling, TURN, and payload safety configuration.
 *
 * Pure TypeScript with zero browser-only or Node-only APIs so both the web
 * runtime (`transports.ts`, `p2pProvider.ts`, `audioSync.ts`, `clipAudio.ts`)
 * and the Vite build (`vite.config.ts`, for generating the production CSP
 * allowlist) read from a single source of truth.
 */

/**
 * Curated, auditable pool of public Nostr relays verified for unauthenticated
 * ephemeral (`kind` 20000–29999, `#x` tag) Trystero signaling.
 *
 * Overrides Trystero's built-in 30-relay shuffle, which hits dead relays
 * (`nostr.chaima.info` 404, `nostr-pub.wellorder.net` 503) and unfamiliar
 * domains that trigger corporate/firewall alerts.
 */
export const DEFAULT_NOSTR_RELAYS: readonly string[] = [
  "wss://bucket.coracle.social",
  "wss://nostr.overmind.lol",
  "wss://relay.ditto.pub",
  "wss://relay.primal.net",
  "wss://relay.snort.social",
];

/**
 * Hard P2P payload and fan-out bounds to prevent memory, CPU, or OPFS
 * exhaustion from malformed or abusive peer traffic.
 */
export const P2P_LIMITS = {
  /** Max audio blob size per take (matches `apps/server` 25 MB upload limit). */
  MAX_AUDIO_BLOB_BYTES: 25 * 1024 * 1024,
  /** 64-byte ASCII SHA-256 hex prefix carried on `want` and `blob` frames. */
  AUDIO_HASH_HEADER_BYTES: 64,
  /** Max total Trystero action payload (`blob` header + max audio blob). */
  MAX_RECEIVE_BYTES: 25 * 1024 * 1024 + 64,
  /** Max Yjs document update payload (4 MB). */
  MAX_YJS_UPDATE_BYTES: 4 * 1024 * 1024,
  /** Max Yjs state vector payload (64 KB). */
  MAX_STATE_VECTOR_BYTES: 64 * 1024,
  /** Max Yjs awareness presence payload (64 KB). */
  MAX_AWARENESS_BYTES: 64 * 1024,
  /** Max concurrent missing audio hashes tracked/broadcast per room. */
  MAX_PENDING_AUDIO_HASHES: 256,
  /** Cooldown per `(peer, hash)` before re-serving the same blob on `want`. */
  WANT_RESPONSE_COOLDOWN_MS: 2_000,
  /** Max tracked `(peer, hash)` cooldown entries in memory. */
  MAX_WANT_COOLDOWN_ENTRIES: 512,
} as const;

export interface TurnServerConfig {
  urls: string[];
  username?: string;
  credential?: string;
}

/**
 * Parse a comma-separated list of Nostr WebSocket relay URLs (`wss://` or
 * `ws://`), rejecting malformed or fragment-bearing entries. Falls back to
 * {@link DEFAULT_NOSTR_RELAYS} when unset or empty.
 */
export function parseNostrRelays(raw?: string): string[] {
  const trimmedRaw = (raw ?? "").trim();
  if (!trimmedRaw) return [...DEFAULT_NOSTR_RELAYS];

  const valid = new Set<string>();
  for (const part of trimmedRaw.split(",")) {
    const trimmed = part.trim();
    // WebSocket URLs forbid fragments (including a trailing `#`).
    if (!trimmed || trimmed.includes("#")) continue;
    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol === "wss:" || parsed.protocol === "ws:") &&
        parsed.hostname.length > 0 &&
        parsed.hash === ""
      ) {
        valid.add(trimmed);
      }
    } catch {
      // Ignore malformed entries
    }
  }
  return valid.size > 0 ? [...valid] : [...DEFAULT_NOSTR_RELAYS];
}

// RFC 7065 TURN URI pattern: turn[s]:<host>[:<port>][?transport=udp|tcp]
// (WHATWG `new URL` treats `turn:` as a non-special scheme with an empty hostname.)
const TURN_URI_RE =
  /^turns?:(?:\/\/)?(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/i;

/**
 * Parse optional TURN relay URLs and credentials from environment variables.
 * Returns an empty array when no valid `turn:` / `turns:` URLs are provided.
 */
export function parseTurnConfig(
  rawUrls?: string,
  rawUsername?: string,
  rawCredential?: string
): TurnServerConfig[] {
  const trimmedRaw = (rawUrls ?? "").trim();
  if (!trimmedRaw) return [];

  const valid = new Set<string>();
  for (const part of trimmedRaw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.includes("#")) continue;
    if (!TURN_URI_RE.test(trimmed)) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "turn:" || parsed.protocol === "turns:") {
        valid.add(trimmed);
      }
    } catch {
      // Ignore malformed TURN URIs
    }
  }

  if (valid.size === 0) return [];

  const username = (rawUsername ?? "").trim();
  const credential = (rawCredential ?? "").trim();
  return [
    {
      urls: [...valid],
      ...(username ? { username } : {}),
      ...(credential ? { credential } : {}),
    },
  ];
}

/** Parse a boolean build/env flag (`"true"`, `"1"`, `"yes"`). */
export function parseBooleanFlag(raw?: string): boolean {
  const normalized = (raw ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}
