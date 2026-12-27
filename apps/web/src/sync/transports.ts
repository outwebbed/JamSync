import { PREVIEW_PREFIX } from "../config";
import {
  DEFAULT_NOSTR_RELAYS,
  P2P_LIMITS,
  parseBooleanFlag,
  parseNostrRelays,
  parseTurnConfig,
} from "./p2pConfig";

export { DEFAULT_NOSTR_RELAYS };

/**
 * Minimal peer transport used by the P2P Yjs provider and audio sync.
 * Two implementations: Trystero (Nostr signaling + WebRTC) and
 * BroadcastChannel (same-browser tabs; dev and tests).
 */
export type PeerId = string;

export interface Transport {
  readonly kind: "trystero" | "bc";
  /** Send to one peer, or broadcast to all current peers when `peer` is omitted. */
  send(type: string, data: Uint8Array, peer?: PeerId): Promise<void>;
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

  send(type: string, data: Uint8Array, peer?: PeerId): Promise<void> {
    if (this.left) return Promise.resolve();
    this.channel.postMessage({ from: this.self, to: peer, t: type, d: data } satisfies BcMessage);
    return Promise.resolve();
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
// Hardening applied here:
// 1. Curated relay pool (`DEFAULT_NOSTR_RELAYS`) with `VITE_NOSTR_RELAYS`
//    override, avoiding Trystero's opaque 30-relay shuffle and dead relays.
// 2. Private `#key=` rooms derive an opaque signaling room ID from
//    `SHA-256(roomId, password)` so `?room=`-only observers cannot compute the
//    Nostr `#x` topic, monitor peer presence, or flood undecryptable offers.
// 3. Optional TURN configuration (`VITE_TURN_URLS` + `VITE_TURN_USERNAME` +
//    `VITE_TURN_CREDENTIAL`) and optional relay-only ICE
//    (`VITE_ICE_RELAY_ONLY=true` or `?ice=relay`) to traverse strict NATs or
//    conceal peer IP addresses when TURN is active.
// 4. Hard `maxReceiveBytes` cap matching the 25 MB audio blob limit.
// ---------------------------------------------------------------------------

/**
 * Derive an opaque Trystero signaling room ID when a `#key=` room secret is
 * set so Nostr `#x` topic subscriptions require both `roomId` and `password`.
 * Open rooms (`password === ""`) continue using `roomId` unchanged.
 */
export async function deriveSignalingRoomId(
  roomId: string,
  password: string
): Promise<string> {
  if (!password) return roomId;
  const payload = new TextEncoder().encode(
    `jamsync:signaling-room:v1\0${roomId}\0${password}`
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
  let binary = "";
  for (let i = 0; i < digest.length; i++) {
    binary += String.fromCharCode(digest[i]!);
  }
  const b64url = btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `priv:${b64url}`;
}

function resolveIceRelayOnly(hasTurn: boolean): boolean {
  const iceParam = new URLSearchParams(window.location.search)
    .get("ice")
    ?.trim()
    .toLowerCase();
  const requested =
    iceParam === "relay"
      ? true
      : iceParam === "all"
        ? false
        : parseBooleanFlag(import.meta.env.VITE_ICE_RELAY_ONLY);

  if (requested && !hasTurn) {
    console.warn(
      "JamSync: relay-only ICE mode requested without valid TURN config; falling back to default ICE policy."
    );
    return false;
  }
  return requested;
}

export async function createTrysteroTransport(
  roomId: string,
  password: string
): Promise<Transport> {
  const { joinRoom } = await import("trystero");
  const relayUrls = parseNostrRelays(import.meta.env.VITE_NOSTR_RELAYS);
  const turnConfig = parseTurnConfig(
    import.meta.env.VITE_TURN_URLS,
    import.meta.env.VITE_TURN_USERNAME,
    import.meta.env.VITE_TURN_CREDENTIAL
  );
  const relayOnlyIce = resolveIceRelayOnly(turnConfig.length > 0);
  const signalingRoomId = await deriveSignalingRoomId(roomId, password);

  const room = joinRoom(
    // Previews get their own peer namespace so preview code never syncs with
    // rooms on the main site (whose doc/schema it might not match).
    {
      appId: PREVIEW_PREFIX ? `jamsync-${PREVIEW_PREFIX}` : "jamsync",
      ...(password ? { password } : {}),
      maxReceiveBytes: P2P_LIMITS.MAX_RECEIVE_BYTES,
      relayConfig: {
        urls: relayUrls,
      },
      ...(turnConfig.length > 0 ? { turnConfig } : {}),
      ...(relayOnlyIce ? { rtcConfig: { iceTransportPolicy: "relay" } } : {}),
    },
    signalingRoomId
  );
  // One binary action; the message type travels as metadata.
  const action = room.makeAction<Uint8Array>("jam");

  class TrysteroTransport extends TransportBase implements Transport {
    readonly kind = "trystero" as const;
    constructor() {
      super();
      action.onMessage((data, ctx) => {
        const t = (ctx.metadata as { t?: string } | undefined)?.t;
        if (typeof t !== "string" || t.length === 0) return;
        const bytes = toBytes(data);
        if (bytes.byteLength > P2P_LIMITS.MAX_RECEIVE_BYTES) {
          console.warn(
            `JamSync: dropped oversized "${t}" frame (${bytes.byteLength} bytes)`
          );
          return;
        }
        this.dispatch(t, bytes, ctx.peerId);
      });
      room.onPeerJoin(({ peerId }) => this.joinCbs.forEach((cb) => cb(peerId)));
      room.onPeerLeave(({ peerId }) => this.leaveCbs.forEach((cb) => cb(peerId)));
    }
    send(type: string, data: Uint8Array, peer?: PeerId): Promise<void> {
      return action
        .send(data, { target: peer ?? null, metadata: { t: type } })
        .then(() => undefined, () => undefined); // peer left mid-send; nothing to do
    }
    leave(): void {
      void room.leave();
    }
  }
  return new TrysteroTransport();
}
