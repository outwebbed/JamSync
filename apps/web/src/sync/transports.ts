import { PREVIEW_PREFIX } from "../config";

/**
 * Minimal peer transport used by the P2P Yjs provider and audio sync.
 * Two implementations: Trystero (Nostr signaling + WebRTC) and
 * BroadcastChannel (same-browser tabs; dev and tests).
 */
export type PeerId = string;

export interface Transport {
  readonly kind: "trystero" | "bc";
  /** Send to one peer, or broadcast to all current peers when `peer` is omitted. */
  send(type: string, data: Uint8Array, peer?: PeerId): void;
  on(type: string, handler: (data: Uint8Array, peer: PeerId) => void): void;
  onPeerJoin(cb: (peer: PeerId) => void): void;
  onPeerLeave(cb: (peer: PeerId) => void): void;
  leave(): void;
}

type DataHandler = (data: Uint8Array, peer: PeerId) => void;

abstract class TransportBase {
  protected handlers = new Map<string, DataHandler[]>();
  protected joinCbs: Array<(peer: PeerId) => void> = [];
  protected leaveCbs: Array<(peer: PeerId) => void> = [];

  on(type: string, handler: DataHandler): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
  }
  onPeerJoin(cb: (peer: PeerId) => void): void {
    this.joinCbs.push(cb);
  }
  onPeerLeave(cb: (peer: PeerId) => void): void {
    this.leaveCbs.push(cb);
  }
  protected dispatch(type: string, data: Uint8Array, peer: PeerId): void {
    for (const h of this.handlers.get(type) ?? []) h(data, peer);
  }
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data as ArrayBuffer);
}

// ---------------------------------------------------------------------------
// BroadcastChannel: every tab of the same browser/origin with the same room.
// ---------------------------------------------------------------------------

interface BcMessage {
  from: PeerId;
  to?: PeerId;
  t: string;
  d?: Uint8Array;
}

class BroadcastTransport extends TransportBase implements Transport {
  readonly kind = "bc" as const;
  private readonly self = crypto.randomUUID().slice(0, 8);
  private readonly channel: BroadcastChannel;
  private readonly known = new Set<PeerId>();
  private left = false;

  constructor(name: string) {
    super();
    this.channel = new BroadcastChannel(name);
    this.channel.onmessage = (e: MessageEvent<BcMessage>) => this.receive(e.data);
    window.addEventListener("pagehide", this.leave);
    // Handlers are registered synchronously by the caller before any message
    // can be delivered (events are dispatched asynchronously).
    this.channel.postMessage({ from: this.self, t: "__hi" } satisfies BcMessage);
  }

  private receive(msg: BcMessage): void {
    if (msg.from === this.self || (msg.to && msg.to !== this.self)) return;
    if (msg.t === "__hi") {
      if (this.known.has(msg.from)) return;
      this.known.add(msg.from);
      this.channel.postMessage({ from: this.self, to: msg.from, t: "__hi" } satisfies BcMessage);
      this.joinCbs.forEach((cb) => cb(msg.from));
    } else if (msg.t === "__bye") {
      if (this.known.delete(msg.from)) this.leaveCbs.forEach((cb) => cb(msg.from));
    } else if (this.known.has(msg.from) && msg.d) {
      this.dispatch(msg.t, msg.d, msg.from);
    }
  }

  send(type: string, data: Uint8Array, peer?: PeerId): void {
    if (this.left) return;
    this.channel.postMessage({ from: this.self, to: peer, t: type, d: data } satisfies BcMessage);
  }

  leave = (): void => {
    if (this.left) return;
    this.left = true;
    window.removeEventListener("pagehide", this.leave);
    this.channel.postMessage({ from: this.self, t: "__bye" } satisfies BcMessage);
    this.channel.close();
  };
}

export function createBroadcastTransport(room: string): Transport {
  return new BroadcastTransport(`jamsync:${room}`);
}

// ---------------------------------------------------------------------------
// Trystero (default Nostr strategy): relays are only used to find peers; data
// then flows over end-to-end encrypted WebRTC data channels.
//
// Trystero's built-in `defaultRelayUrls` shuffle for `appId: "jamsync"` hits
// dead relays (e.g. `nostr.chaima.info` 404, `nostr-pub.wellorder.net` 503)
// that reconnect indefinitely and spam WebSocket handshake errors in DevTools,
// as well as relays that silently drop ephemeral events. We explicitly supply
// a vetted pool of public relays verified for unauthenticated ephemeral
// (`kind` 20000–29999, `#x` tag) signaling; optional `VITE_NOSTR_RELAYS`
// (comma-separated `wss://` URLs) can override this list at build time.
//
// Limitations: peers must be online at the same time to exchange anything, and
// peers behind strict/symmetric NATs need a TURN relay. Trystero uses public
// STUN only; pass `turnConfig: [{ urls, username, credential }]` to joinRoom
// below once a TURN server is available.
// ---------------------------------------------------------------------------

export const DEFAULT_NOSTR_RELAYS: readonly string[] = [
  "wss://bucket.coracle.social",
  "wss://nostr.overmind.lol",
  "wss://relay.ditto.pub",
  "wss://relay.primal.net",
  "wss://relay.snort.social",
];

function resolveNostrRelays(): string[] {
  const raw = (
    (import.meta.env.VITE_NOSTR_RELAYS as string | undefined) ?? ""
  ).trim();
  if (!raw) return [...DEFAULT_NOSTR_RELAYS];

  const valid = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    // WebSocket URLs forbid fragments (including an empty trailing `#`).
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

export async function createTrysteroTransport(
  roomId: string,
  password: string
): Promise<Transport> {
  const { joinRoom } = await import("trystero");
  const room = joinRoom(
    // Previews get their own peer namespace so preview code never syncs with
    // rooms on the main site (whose doc/schema it might not match).
    {
      appId: PREVIEW_PREFIX ? `jamsync-${PREVIEW_PREFIX}` : "jamsync",
      ...(password ? { password } : {}),
      relayConfig: {
        urls: resolveNostrRelays(),
      },
    },
    roomId
  );
  // One binary action; the message type travels as metadata.
  const action = room.makeAction<Uint8Array>("jam");

  class TrysteroTransport extends TransportBase implements Transport {
    readonly kind = "trystero" as const;
    constructor() {
      super();
      action.onMessage((data, ctx) => {
        const t = (ctx.metadata as { t?: string } | undefined)?.t;
        if (t) this.dispatch(t, toBytes(data), ctx.peerId);
      });
      room.onPeerJoin(({ peerId }) => this.joinCbs.forEach((cb) => cb(peerId)));
      room.onPeerLeave(({ peerId }) => this.leaveCbs.forEach((cb) => cb(peerId)));
    }
    send(type: string, data: Uint8Array, peer?: PeerId): void {
      action
        .send(data, { target: peer ?? null, metadata: { t: type } })
        .catch(() => undefined); // peer left mid-send; nothing to do
    }
    leave(): void {
      void room.leave();
    }
  }
  return new TrysteroTransport();
}
