import * as Y from "yjs";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from "y-protocols/awareness";
import type { PeerId, Transport } from "./transports";
import { P2P_LIMITS } from "./p2pConfig";

interface InboundSyncTransfer {
  transferId: number;
  totalBytes: number;
  chunkCount: number;
  chunks: Array<Uint8Array | undefined>;
  receivedCount: number;
  receivedBytes: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Yjs provider over a {@link Transport}.
 *
 * - On peer join both sides send their state vector and answer with the diff
 *   (`encodeStateAsUpdate(doc, sv)`), so every member converges on a full copy.
 * - Updates up to `MAX_YJS_UPDATE_BYTES` (4 MiB) travel as single `"update"`
 *   frames; larger diffs up to `MAX_YJS_SYNC_BYTES` (24 MiB) are automatically
 *   split into bounded `"sync"` chunks so late joiners converge without
 *   loosening the per-frame receive cap.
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
  private readonly inboundSyncByPeer = new Map<PeerId, InboundSyncTransfer>();
  private totalBufferedSyncBytes = 0;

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
        this.sendUpdate(Y.encodeStateAsUpdate(doc, sv), peer);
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
      this.applyInboundUpdate(update, peer);
    });
    transport.on("sync", (frame, peer) => {
      this.handleInboundSyncChunk(frame, peer);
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
      this.clearInboundSync(peer);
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

  private applyInboundUpdate(update: Uint8Array, peer: PeerId): void {
    try {
      Y.applyUpdate(this.doc, update, this);
      if (!this.synced && this.peers.has(peer)) {
        this.synced = true;
        this.onSynced?.();
      }
    } catch (err) {
      console.warn("JamSync: dropped malformed Yjs update from peer", err);
    }
  }

  private sendUpdate(update: Uint8Array, peer?: PeerId): void {
    if (update.byteLength === 0) return;
    if (update.byteLength <= P2P_LIMITS.MAX_YJS_UPDATE_BYTES) {
      this.transport.send("update", update, peer);
      return;
    }
    if (update.byteLength > P2P_LIMITS.MAX_YJS_SYNC_BYTES) {
      console.warn(
        `JamSync: skipped Yjs sync (${update.byteLength} bytes exceeds ${P2P_LIMITS.MAX_YJS_SYNC_BYTES}-byte limit)`
      );
      return;
    }

    const chunkSize = P2P_LIMITS.MAX_YJS_SYNC_CHUNK_BYTES;
    const headerLen = P2P_LIMITS.YJS_SYNC_HEADER_BYTES;
    const chunkCount = Math.ceil(update.byteLength / chunkSize);
    const idBuf = new Uint32Array(1);
    crypto.getRandomValues(idBuf);
    const transferId = idBuf[0]!;

    for (let idx = 0; idx < chunkCount; idx++) {
      const start = idx * chunkSize;
      const end = Math.min(start + chunkSize, update.byteLength);
      const slice = update.subarray(start, end);
      const frame = new Uint8Array(headerLen + slice.byteLength);
      const view = new DataView(frame.buffer, frame.byteOffset, headerLen);
      view.setUint32(0, transferId, false);
      view.setUint16(4, idx, false);
      view.setUint16(6, chunkCount, false);
      view.setUint32(8, update.byteLength, false);
      frame.set(slice, headerLen);
      this.transport.send("sync", frame, peer);
    }
  }

  private clearInboundSync(peer: PeerId): void {
    const existing = this.inboundSyncByPeer.get(peer);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.totalBufferedSyncBytes = Math.max(
      0,
      this.totalBufferedSyncBytes - existing.receivedBytes
    );
    this.inboundSyncByPeer.delete(peer);
  }

  private handleInboundSyncChunk(frame: Uint8Array, peer: PeerId): void {
    const headerLen = P2P_LIMITS.YJS_SYNC_HEADER_BYTES;
    const chunkSize = P2P_LIMITS.MAX_YJS_SYNC_CHUNK_BYTES;
    if (
      frame.byteLength <= headerLen ||
      frame.byteLength > headerLen + chunkSize
    ) {
      console.warn("JamSync: dropped invalid Yjs sync chunk from peer", peer);
      return;
    }

    const view = new DataView(frame.buffer, frame.byteOffset, headerLen);
    const transferId = view.getUint32(0, false);
    const chunkIndex = view.getUint16(4, false);
    const chunkCount = view.getUint16(6, false);
    const totalBytes = view.getUint32(8, false);

    if (
      totalBytes === 0 ||
      totalBytes > P2P_LIMITS.MAX_YJS_SYNC_BYTES ||
      chunkCount === 0 ||
      chunkCount !== Math.ceil(totalBytes / chunkSize) ||
      chunkIndex >= chunkCount
    ) {
      console.warn("JamSync: dropped malformed Yjs sync header from peer", peer);
      return;
    }

    const payload = frame.subarray(headerLen);
    const expectedPayloadLen =
      chunkIndex < chunkCount - 1
        ? chunkSize
        : totalBytes - (chunkCount - 1) * chunkSize;
    if (payload.byteLength !== expectedPayloadLen) {
      console.warn("JamSync: dropped mismatched Yjs sync chunk size from peer", peer);
      return;
    }

    let transfer = this.inboundSyncByPeer.get(peer);
    if (transfer && transfer.transferId !== transferId) {
      this.clearInboundSync(peer);
      transfer = undefined;
    }

    if (transfer) {
      if (
        transfer.totalBytes !== totalBytes ||
        transfer.chunkCount !== chunkCount
      ) {
        this.clearInboundSync(peer);
        console.warn("JamSync: dropped inconsistent Yjs sync transfer from peer", peer);
        return;
      }
      if (transfer.chunks[chunkIndex] !== undefined) return;
    }

    if (
      this.totalBufferedSyncBytes + payload.byteLength >
      P2P_LIMITS.MAX_TOTAL_INBOUND_SYNC_BYTES
    ) {
      console.warn("JamSync: dropped Yjs sync chunk, global reassembly cap reached");
      return;
    }

    if (!transfer) {
      const timer = setTimeout(() => {
        this.clearInboundSync(peer);
      }, P2P_LIMITS.YJS_SYNC_TRANSFER_TIMEOUT_MS);
      transfer = {
        transferId,
        totalBytes,
        chunkCount,
        chunks: new Array<Uint8Array | undefined>(chunkCount),
        receivedCount: 0,
        receivedBytes: 0,
        timer,
      };
      this.inboundSyncByPeer.set(peer, transfer);
    } else {
      clearTimeout(transfer.timer);
      transfer.timer = setTimeout(() => {
        this.clearInboundSync(peer);
      }, P2P_LIMITS.YJS_SYNC_TRANSFER_TIMEOUT_MS);
    }

    transfer.chunks[chunkIndex] = payload.slice();
    transfer.receivedCount += 1;
    transfer.receivedBytes += payload.byteLength;
    this.totalBufferedSyncBytes += payload.byteLength;

    if (transfer.receivedCount < transfer.chunkCount) return;

    const assembled = new Uint8Array(transfer.totalBytes);
    for (let i = 0; i < transfer.chunkCount; i++) {
      const part = transfer.chunks[i];
      if (!part) {
        this.clearInboundSync(peer);
        return;
      }
      assembled.set(part, i * chunkSize);
    }
    this.clearInboundSync(peer);
    this.applyInboundUpdate(assembled, peer);
  }

  private handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return;
    this.sendUpdate(update);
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
    for (const peer of Array.from(this.inboundSyncByPeer.keys())) {
      this.clearInboundSync(peer);
    }
    this.transport.leave();
    this.peers.clear();
  }
}
