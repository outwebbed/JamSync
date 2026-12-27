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
  /** Max single Yjs incremental update payload (4 MiB). */
  MAX_YJS_UPDATE_BYTES: 4 * 1024 * 1024,
  /** Chunk payload size for multi-frame Yjs sync transfers (2 MiB). */
  MAX_YJS_SYNC_CHUNK_BYTES: 2 * 1024 * 1024,
  /** Binary header size for chunked Yjs sync frames (transferId + idx + count + totalBytes). */
  YJS_SYNC_HEADER_BYTES: 12,
  /** Max reassembled Yjs document sync transfer size (24 MiB). */
  MAX_YJS_SYNC_BYTES: 24 * 1024 * 1024,
  /** Global in-flight reassembly byte cap across all peers (48 MiB). */
  MAX_TOTAL_INBOUND_SYNC_BYTES: 48 * 1024 * 1024,
  /** Timeout for incomplete chunked Yjs sync transfers (30s). */
  YJS_SYNC_TRANSFER_TIMEOUT_MS: 30_000,
  /** Max Yjs state vector payload (64 KiB). */
  MAX_STATE_VECTOR_BYTES: 64 * 1024,
  /** Max Yjs awareness presence payload (64 KiB). */
  MAX_AWARENESS_BYTES: 64 * 1024,
  /** Max concurrent missing audio hashes tracked/broadcast per room. */
  MAX_PENDING_AUDIO_HASHES: 256,
  /** Base cooldown per `(peer, hash)` before re-serving the same blob on `want`. */
  WANT_RESPONSE_COOLDOWN_MS: 2_000,
  /** Upper bound for size-adaptive `(peer, hash)` send cooldown (30s). */
  WANT_RESPONSE_MAX_COOLDOWN_MS: 30_000,
  /** Max concurrent outbound audio blob reads/sends per client. */
  MAX_CONCURRENT_AUDIO_SENDS: 2,
  /** Max queued outbound `(peer, hash)` audio sends under bursty joins. */
  MAX_QUEUED_AUDIO_SENDS: 64,
  /** Max missing audio hashes requested per periodic retry cycle. */
  MAX_WANTS_PER_CYCLE: 8,
  /** Initial retry delay for a missing audio hash (8s). */
  WANT_RETRY_BASE_MS: 8_000,
  /** Maximum backoff delay for a missing audio hash (30s). */
  WANT_RETRY_MAX_MS: 30_000,
  /** Max active `(peer, hash)` cooldown entries tracked per peer. */
  MAX_WANT_COOLDOWN_ENTRIES_PER_PEER: 256,
  /** Max active `(peer, hash)` cooldown entries tracked across all peers. */
  MAX_WANT_COOLDOWN_ENTRIES: 512,
} as const;

export interface TurnServerConfig {
  urls: string[];
  username: string;
  credential: string;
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
// Rejects `//` authority prefixes, paths, userinfo, and unsupported query params.
const TURN_URI_STRUCTURE_RE =
  /^(turns?):([^/?#@\s]+)(?:\?transport=(udp|tcp))?$/i;
const IPV6_HOSTPORT_RE = /^\[([0-9a-fA-F:]+)\](?::(\d+))?$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const DNS_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const VALID_PORT_RE = /^[1-9]\d{0,4}$/;

function isValidPort(portStr: string | undefined): boolean {
  if (portStr === undefined) return true;
  if (!VALID_PORT_RE.test(portStr)) return false;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isValidTurnHost(host: string): boolean {
  if (!host || host.length > 253) return false;

  const ipv4Match = IPV4_RE.exec(host);
  if (ipv4Match) {
    return ipv4Match.slice(1).every((octet) => {
      if (octet.length > 1 && octet.startsWith("0")) return false;
      const num = Number(octet);
      return Number.isInteger(num) && num >= 0 && num <= 255;
    });
  }

  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
    return false;
  }
  const labels = host.split(".");
  if (!labels.every((label) => DNS_LABEL_RE.test(label))) return false;
  // Reject numeric-only final labels (e.g. `12345` or invalid IPv4 `999.999.999.999`).
  const lastLabel = labels[labels.length - 1]!;
  return !/^\d+$/.test(lastLabel);
}

/**
 * Strictly validate an RFC 7065 TURN URI (`turn:` or `turns:`) including
 * host syntax, port range (1–65535), and absence of `//` or `#`.
 */
export function isValidTurnUri(uri: string): boolean {
  if (!uri || uri.includes("#")) return false;
  const match = TURN_URI_STRUCTURE_RE.exec(uri);
  if (!match) return false;

  const hostPort = match[2]!;
  if (hostPort.startsWith("[")) {
    const v6Match = IPV6_HOSTPORT_RE.exec(hostPort);
    if (!v6Match) return false;
    const [, ipv6, portStr] = v6Match;
    if (!ipv6 || !ipv6.includes(":") || !isValidPort(portStr)) return false;
    try {
      const parsed = new URL(`http://${hostPort}`);
      return parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]");
    } catch {
      return false;
    }
  }

  if (hostPort.includes("[") || hostPort.includes("]")) return false;
  const colonIdx = hostPort.indexOf(":");
  if (colonIdx !== -1 && hostPort.indexOf(":", colonIdx + 1) !== -1) {
    return false;
  }

  const host = colonIdx === -1 ? hostPort : hostPort.slice(0, colonIdx);
  const portStr = colonIdx === -1 ? undefined : hostPort.slice(colonIdx + 1);
  if (!isValidTurnHost(host) || !isValidPort(portStr)) return false;

  try {
    const parsed = new URL(`http://${hostPort}`);
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * Parse optional TURN relay URLs and credentials from environment variables.
 * Returns an empty array unless both valid `turn:` / `turns:` URLs and
 * complete credentials (`username` + `credential`) are provided, because
 * `RTCPeerConnection` rejects credential-less TURN entries with
 * `InvalidAccessError`.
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
    if (isValidTurnUri(trimmed)) {
      valid.add(trimmed);
    }
  }

  if (valid.size === 0) return [];

  const username = (rawUsername ?? "").trim();
  const credential = (rawCredential ?? "").trim();
  if (!username || !credential) {
    console.warn(
      "JamSync: ignoring VITE_TURN_URLS because both VITE_TURN_USERNAME and VITE_TURN_CREDENTIAL are required."
    );
    return [];
  }

  return [
    {
      urls: [...valid],
      username,
      credential,
    },
  ];
}

/** Parse a boolean build/env flag (`"true"`, `"1"`, `"yes"`). */
export function parseBooleanFlag(raw?: string): boolean {
  const normalized = (raw ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}
