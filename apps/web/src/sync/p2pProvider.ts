import * as Y from "yjs";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from "y-protocols/awareness";
import type { PeerId, Transport } from "./transports";
import { P2P_LIMITS } from "./p2pConfig";

/**
 * Yjs provider over a {@link Transport}.
 *
 * - On peer join both sides send their state vector and answer with the diff
 *   (`encodeStateAsUpdate(doc, sv)`), so every member converges on a full copy.
 * - Local doc updates are broadcast; updates this provider applied are not.
 * - Awareness (presence) rides on the same transport; a leaving peer's
 *   awareness states are removed.
 * - Inbound frames are size-bounded and decoded defensively so a malformed or
 *   oversized payload from one peer cannot disrupt local state or other peers.
 */
export class P2PProvider {
  readonly peers = new Set<PeerId>();
  onPeersChange: (() => void) | null = null;
  /** Fires once, when the first update arrives from a peer. */
  onSynced: (() => void) | null = null;

  private synced = false;
  private rxPeer: PeerId | null = null;
  private readonly clientsByPeer = new Map<PeerId, Set<number>>();

  constructor(
    readonly doc: Y.Doc,
    readonly awareness: Awareness,
    private readonly transport: Transport
  ) {
    transport.on("sv", (sv, peer) => {
      if (sv.byteLength === 0 || sv.byteLength > P2P_LIMITS.MAX_STATE_VECTOR_BYTES) {
        console.warn("JamSync: dropped invalid state vector from peer", peer);
        return;
      }
      try {
        transport.send("update", Y.encodeStateAsUpdate(doc, sv), peer);
      } catch (err) {
        console.warn("JamSync: failed to process peer state vector", err);
      }
    });
    transport.on("update", (update, peer) => {
      if (
        update.byteLength === 0 ||
        update.byteLength > P2P_LIMITS.MAX_YJS_UPDATE_BYTES
      ) {
        console.warn("JamSync: dropped oversized/empty Yjs update from peer", peer);
        return;
      }
      try {
        Y.applyUpdate(doc, update, this);
        if (!this.synced && this.peers.has(peer)) {
          this.synced = true;
          this.onSynced?.();
        }
      } catch (err) {
        console.warn("JamSync: dropped malformed Yjs update from peer", err);
      }
    });
    transport.on("aw", (update, peer) => {
      if (
        update.byteLength === 0 ||
        update.byteLength > P2P_LIMITS.MAX_AWARENESS_BYTES
      ) {
        console.warn("JamSync: dropped oversized/empty awareness frame from peer", peer);
        return;
      }
      this.rxPeer = peer;
      try {
        applyAwarenessUpdate(awareness, update, this);
      } catch (err) {
        console.warn("JamSync: dropped malformed awareness frame from peer", err);
      } finally {
        this.rxPeer = null;
      }
    });

    transport.onPeerJoin((peer) => {
      this.peers.add(peer);
      transport.send("sv", Y.encodeStateVector(doc), peer);
      transport.send(
        "aw",
        encodeAwarenessUpdate(awareness, [doc.clientID]),
        peer
      );
      this.onPeersChange?.();
    });
    transport.onPeerLeave((peer) => {
      this.peers.delete(peer);
      const clients = this.clientsByPeer.get(peer);
      if (clients) {
        removeAwarenessStates(awareness, [...clients], this);
        this.clientsByPeer.delete(peer);
      }
      this.onPeersChange?.();
    });

    doc.on("update", this.handleDocUpdate);
    awareness.on("update", this.handleAwarenessUpdate);
  }

  private handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return;
    this.transport.send("update", update);
  };

  private handleAwarenessUpdate = (
    change: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown
  ): void => {
    if (origin === this) {
      // Remember which peer owns which awareness client so we can drop them on leave.
      if (this.rxPeer) {
        const set = this.clientsByPeer.get(this.rxPeer) ?? new Set<number>();
        for (const id of [...change.added, ...change.updated]) set.add(id);
        this.clientsByPeer.set(this.rxPeer, set);
      }
      return;
    }
    const ids = [...change.added, ...change.updated, ...change.removed];
    this.transport.send("aw", encodeAwarenessUpdate(this.awareness, ids));
  };

  destroy(): void {
    this.doc.off("update", this.handleDocUpdate);
    this.awareness.off("update", this.handleAwarenessUpdate);
    this.transport.leave();
    this.peers.clear();
  }
}
