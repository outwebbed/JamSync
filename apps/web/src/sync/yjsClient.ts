import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { IndexeddbPersistence } from "y-indexeddb";
import { Awareness } from "y-protocols/awareness";
import {
  HAS_SERVER,
  getRoomKey,
  localRoomKey,
  serverWsUrl,
} from "../config";
import { attachAudioSync } from "./audioSync";
import { P2PProvider } from "./p2pProvider";
import {
  createBroadcastTransport,
  createTrysteroTransport,
  type Transport,
} from "./transports";
import {
  DEFAULT_BPM,
  DEFAULT_LOOP_BARS,
  parseSessionMode,
  type Clip,
  type ContributorTrack,
  type SessionMeta,
  type Subtrack,
  type UserAwareness,
} from "@jamsync/shared";

export type ServerState = "off" | "connecting" | "connected" | "disconnected";

export interface SyncStatus {
  /** "loading" until the transport is chosen; "none" = no way to reach peers. */
  transport: "loading" | "trystero" | "bc" | "none";
  peers: number;
  server: ServerState;
}

export class JamSyncYjsClient {
  readonly doc: Y.Doc;
  readonly awareness: Awareness;
  readonly roomId: string;
  /** Resolves once the doc has been loaded from IndexedDB. */
  readonly ready: Promise<void>;
  /** Resolves when a peer or the server first delivers state. */
  readonly whenRemoteSynced: Promise<void>;

  readonly metaMap: Y.Map<unknown>;
  readonly tracksMap: Y.Map<ContributorTrack>;
  readonly trackOrder: Y.Array<string>;
  readonly subtracksMap: Y.Map<Subtrack>;
  readonly clipsMap: Y.Map<Clip>;

  private readonly roomKey: string;
  private readonly persistence: IndexeddbPersistence | null = null;
  private readonly ws: WebsocketProvider | null = null;
  private p2p: P2PProvider | null = null;
  private detachAudioSync: (() => void) | null = null;
  private destroyed = false;
  private status: SyncStatus;
  private statusListeners = new Set<(s: SyncStatus) => void>();
  private markRemoteSynced: () => void = () => undefined;

  private localAwarenessState: UserAwareness;
  private lastLevelBroadcastMs = 0;

  constructor(
    roomId: string,
    initialUser: UserAwareness,
    roomKey = getRoomKey()
  ) {
    this.roomId = roomId;
    this.roomKey = roomKey;
    this.localAwarenessState = { ...initialUser };

    // Private keyed rooms never connect to the unauthenticated WebSocket server
    // so `#key=` secrets and encrypted room content never leak to a server.
    const useServer = HAS_SERVER && this.roomKey.length === 0;
    this.status = {
      transport: "loading",
      peers: 0,
      server: useServer ? "connecting" : "off",
    };

    this.doc = new Y.Doc();
    this.metaMap = this.doc.getMap<unknown>("meta");
    this.tracksMap = this.doc.getMap<ContributorTrack>("tracks");
    this.trackOrder = this.doc.getArray<string>("trackOrder");
    this.subtracksMap = this.doc.getMap<Subtrack>("subtracks");
    this.clipsMap = this.doc.getMap<Clip>("clips");

    this.awareness = new Awareness(this.doc);
    this.awareness.setLocalState(this.localAwarenessState);

    this.whenRemoteSynced = new Promise((resolve) => {
      this.markRemoteSynced = resolve;
    });

    // Every member keeps a full local copy of the doc, scoped by room, preview,
    // and (when set) a local fingerprint of the room key.
    try {
      this.persistence = new IndexeddbPersistence(
        `jamsync:${localRoomKey(roomId, this.roomKey)}`,
        this.doc
      );
      this.ready = this.persistence.whenSynced.then(() => undefined);
    } catch {
      this.ready = Promise.resolve(); // IndexedDB unavailable: memory only
    }

    // Optional server (open/unkeyed rooms only): one more Yjs provider next to P2P.
    if (useServer) {
      this.ws = new WebsocketProvider(serverWsUrl(), roomId, this.doc, {
        awareness: this.awareness,
      });
      this.ws.on("status", (e: { status: string }) =>
        this.setStatus({ server: e.status as ServerState })
      );
      this.ws.on("sync", (isSynced: boolean) => {
        if (isSynced) this.markRemoteSynced();
      });
    }

    void this.startTransport();
  }

  /**
   * Trystero (Nostr signaling + WebRTC) by default; BroadcastChannel (same
   * browser tabs) with `?transport=bc`, in dev (`?transport=nostr` overrides),
   * or when Trystero fails to load.
   */
  private async startTransport(): Promise<void> {
    const param = new URLSearchParams(window.location.search).get("transport");
    const useBc = param === "bc" || (import.meta.env.DEV && param !== "nostr");

    let transport: Transport | null = null;
    if (!useBc) {
      try {
        transport = await createTrysteroTransport(this.roomId, this.roomKey);
      } catch (err) {
        console.warn("JamSync: Trystero unavailable, using local tabs only", err);
      }
    }
    if (!transport && typeof BroadcastChannel !== "undefined") {
      transport = createBroadcastTransport(
        localRoomKey(this.roomId, this.roomKey)
      );
    }
    if (this.destroyed) {
      transport?.leave();
      return;
    }
    if (!transport) {
      this.setStatus({ transport: "none" });
      return;
    }

    const p2p = new P2PProvider(this.doc, this.awareness, transport);
    p2p.onPeersChange = () => this.setStatus({ peers: p2p.peers.size });
    p2p.onSynced = () => this.markRemoteSynced();
    this.p2p = p2p;
    this.detachAudioSync = attachAudioSync(transport);
    this.setStatus({ transport: transport.kind });
  }

  private setStatus(patch: Partial<SyncStatus>): void {
    this.status = { ...this.status, ...patch };
    this.statusListeners.forEach((cb) => cb(this.status));
  }

  getStatus(): SyncStatus {
    return this.status;
  }

  onStatus(cb: (s: SyncStatus) => void): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  getMeta(): SessionMeta {
    const bpmVal = this.metaMap.get("bpm");
    const loopBarsVal = this.metaMap.get("loopBars");
    const modeVal = this.metaMap.get("mode");
    return {
      id: this.roomId,
      bpm: typeof bpmVal === "number" ? bpmVal : DEFAULT_BPM,
      loopBars:
        typeof loopBarsVal === "number" ? loopBarsVal : DEFAULT_LOOP_BARS,
      mode: parseSessionMode(modeVal),
    };
  }

  getTracks(): ContributorTrack[] {
    const orderedIds = this.trackOrder.toArray();
    const seen = new Set<string>();
    const result: ContributorTrack[] = [];

    for (const id of orderedIds) {
      if (seen.has(id)) continue;
      const track = this.tracksMap.get(id);
      if (track) {
        seen.add(id);
        result.push(track);
      }
    }

    // Include any tracks added concurrently that weren't in trackOrder yet
    this.tracksMap.forEach((track, id) => {
      if (!seen.has(id)) {
        seen.add(id);
        result.push(track);
      }
    });

    return result;
  }

  getSubtracks(): Subtrack[] {
    // Derive clipIds authoritatively from clipsMap so independent clip inserts
    // merge cleanly across peers without rewriting contributor-owned subtrack
    // metadata entries in Y.Map<Subtrack>.
    const clipIdsBySubtrack = new Map<string, string[]>();
    this.clipsMap.forEach((clip) => {
      const list = clipIdsBySubtrack.get(clip.subtrackId);
      if (list) {
        list.push(clip.id);
      } else {
        clipIdsBySubtrack.set(clip.subtrackId, [clip.id]);
      }
    });

    const list: Subtrack[] = [];
    this.subtracksMap.forEach((sub) => {
      list.push({
        ...sub,
        clipIds: clipIdsBySubtrack.get(sub.id) ?? [],
      });
    });
    return list;
  }

  getClips(): Clip[] {
    const list: Clip[] = [];
    this.clipsMap.forEach((clip) => list.push(clip));
    return list;
  }

  getAllAwarenessUsers(): UserAwareness[] {
    const users: UserAwareness[] = [];
    this.awareness.getStates().forEach((state) => {
      const candidate = state as Partial<UserAwareness> | null;
      if (candidate && typeof candidate.userId === "string") {
        users.push({
          userId: candidate.userId,
          name: candidate.name ?? "Musician",
          color: candidate.color ?? "#38bdf8",
          isRecording: Boolean(candidate.isRecording),
          armedSubtrackId: candidate.armedSubtrackId ?? null,
          inputLevel:
            typeof candidate.inputLevel === "number" ? candidate.inputLevel : 0,
          draggingClip: candidate.draggingClip ?? null,
          liveRecording: candidate.liveRecording ?? null,
        });
      }
    });
    return users;
  }

  /**
   * Ephemeral presence update (30-60 fps for drags; throttled ~25 fps for input levels).
   * Never mutates Y.Doc.
   */
  updateAwareness(patch: Partial<UserAwareness>): void {
    const keys = Object.keys(patch);
    const isLevelOnly = keys.length === 1 && "inputLevel" in patch;

    if (isLevelOnly) {
      const now = performance.now();
      if (now - this.lastLevelBroadcastMs < 40) {
        return;
      }
      this.lastLevelBroadcastMs = now;
    }

    this.localAwarenessState = {
      ...this.localAwarenessState,
      ...patch,
    };
    this.awareness.setLocalState(this.localAwarenessState);
  }

  destroy(): void {
    this.destroyed = true;
    this.statusListeners.clear();
    try {
      this.awareness.setLocalState(null); // lets peers drop our presence
      this.detachAudioSync?.();
      this.p2p?.destroy();
      this.ws?.destroy();
      void this.persistence?.destroy();
      this.awareness.destroy();
      this.doc.destroy();
    } catch {
      // Ignore teardown errors
    }
  }
}
