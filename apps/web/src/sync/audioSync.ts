import { HASH_RE, getBlob } from "../audio/blobStore";
import { clipAudio } from "../audio/clipAudio";
import { P2P_LIMITS } from "./p2pConfig";
import type { Transport } from "./transports";

const enc = new TextEncoder();
const dec = new TextDecoder();

const RETRY_POLL_INTERVAL_MS = 4_000;

interface WantRetryEntry {
  attempts: number;
  nextAt: number;
}

interface QueuedAudioSend {
  peer: string;
  hash: string;
  key: string;
}

/**
 * Compute a size-adaptive sender cooldown so large Continuous WAV blobs are
 * not redundantly re-sent over slow links while small clips retry quickly.
 */
function computeSendCooldownMs(blobBytes: number): number {
  const scaledMs = Math.ceil(blobBytes / 128_000) * 1_000;
  return Math.max(
    P2P_LIMITS.WANT_RESPONSE_COOLDOWN_MS,
    Math.min(P2P_LIMITS.WANT_RESPONSE_MAX_COOLDOWN_MS, scaledMs)
  );
}

/**
 * Pack `hash (64 ascii) + blob bytes` into a single `Uint8Array` frame by
 * streaming directly from the OPFS `Blob` when `blob.stream()` is available,
 * avoiding a duplicate full-file `ArrayBuffer` copy on the JS heap.
 */
async function packAudioFrame(
  hash: string,
  blob: Blob
): Promise<Uint8Array | null> {
  const headerLen = P2P_LIMITS.AUDIO_HASH_HEADER_BYTES;
  const maxBytes = P2P_LIMITS.MAX_AUDIO_BLOB_BYTES;
  if (blob.size <= 0 || blob.size > maxBytes) return null;

  const hashBytes = enc.encode(hash);
  if (hashBytes.byteLength !== headerLen) return null;

  if (typeof blob.stream === "function") {
    const frame = new Uint8Array(headerLen + blob.size);
    frame.set(hashBytes, 0);
    const reader = blob.stream().getReader();
    let offset = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (offset + value.byteLength > blob.size || offset + value.byteLength > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        frame.set(value, headerLen + offset);
        offset += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    if (offset === 0) return null;
    return offset === blob.size ? frame : frame.subarray(0, headerLen + offset);
  }

  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return null;
  const frame = new Uint8Array(headerLen + bytes.byteLength);
  frame.set(hashBytes, 0);
  frame.set(bytes, headerLen);
  return frame;
}

/**
 * Whole-blob audio exchange over the P2P transport (takes are Opus/WAV files;
 * Trystero chunks large payloads itself):
 *   want: payload = hash (64 ascii)         -> broadcast, audible-first with adaptive backoff
 *   blob: payload = hash (64 ascii) + bytes -> bounded concurrent sends, deduped & hash-verified
 * Peers must be online at the same time for this to work.
 */
export function attachAudioSync(transport: Transport): () => void {
  let detached = false;

  // Per-hash retry backoff state so slow WebRTC links aren't flooded every 8s.
  const wantRetryState = new Map<string, WantRetryEntry>();

  const sendWant = (hash: string, peer?: string): void => {
    void transport.send("want", enc.encode(hash), peer);
  };

  const requestMissingBatch = (forceReset = false): void => {
    const wanted = clipAudio.hashesWantedWithPriority();
    const wantedSet = new Set(wanted.map((w) => w.hash));
    for (const hash of Array.from(wantRetryState.keys())) {
      if (!wantedSet.has(hash)) wantRetryState.delete(hash);
    }

    const now = Date.now();
    if (forceReset) {
      for (const entry of wantRetryState.values()) {
        entry.attempts = 0;
        entry.nextAt = 0;
      }
    }

    // Order by priority tier (audible first, muted second), and within each
    // tier by earliest retry deadline (`nextAt`) so unserved/older overdue
    // hashes rotate fairly and are never starved by earlier unavailable takes.
    const due = wanted
      .map(({ hash, priority }) => ({
        hash,
        priority,
        state: wantRetryState.get(hash),
      }))
      .filter(({ state }) => !state || now >= state.nextAt)
      .sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        return (a.state?.nextAt ?? 0) - (b.state?.nextAt ?? 0);
      });

    let sent = 0;
    for (const { hash, state } of due) {
      if (sent >= P2P_LIMITS.MAX_WANTS_PER_CYCLE) break;
      const attempts = (state?.attempts ?? 0) + 1;
      const delay = Math.min(
        P2P_LIMITS.WANT_RETRY_MAX_MS,
        P2P_LIMITS.WANT_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1)
      );
      wantRetryState.set(hash, { attempts, nextAt: now + delay });
      sendWant(hash);
      sent += 1;
    }
  };

  // Cooldown per `(peer, hash)` storing exact `expiresAt` timestamps prevents
  // repeated OPFS reads / send amplification. Active (unexpired) cooldowns are
  // never evicted: if a peer or global table remains full after purging expired
  // entries, new requests are rejected until cooldowns expire.
  const cooldownUntilByPeer = new Map<string, Map<string, number>>();
  let totalCooldownEntries = 0;

  const purgeExpiredForPeer = (
    peer: string,
    peerMap: Map<string, number>,
    now: number
  ): void => {
    for (const [h, expiresAt] of peerMap) {
      if (now >= expiresAt) {
        peerMap.delete(h);
        totalCooldownEntries = Math.max(0, totalCooldownEntries - 1);
      }
    }
    if (peerMap.size === 0) {
      cooldownUntilByPeer.delete(peer);
    }
  };

  const purgeAllExpired = (now: number): void => {
    for (const [p, peerMap] of Array.from(cooldownUntilByPeer.entries())) {
      purgeExpiredForPeer(p, peerMap, now);
    }
  };

  const reserveCooldownSlot = (
    peer: string,
    hash: string,
    cooldownMs: number
  ): boolean => {
    const now = Date.now();
    let peerMap = cooldownUntilByPeer.get(peer);
    if (peerMap) {
      const expiresAt = peerMap.get(hash);
      if (expiresAt !== undefined) {
        if (now < expiresAt) {
          return false;
        }
        peerMap.delete(hash);
        totalCooldownEntries = Math.max(0, totalCooldownEntries - 1);
      }
      if (peerMap.size >= P2P_LIMITS.MAX_WANT_COOLDOWN_ENTRIES_PER_PEER) {
        purgeExpiredForPeer(peer, peerMap, now);
        peerMap = cooldownUntilByPeer.get(peer);
        if (
          peerMap &&
          peerMap.size >= P2P_LIMITS.MAX_WANT_COOLDOWN_ENTRIES_PER_PEER
        ) {
          return false;
        }
      }
    }

    if (totalCooldownEntries >= P2P_LIMITS.MAX_WANT_COOLDOWN_ENTRIES) {
      purgeAllExpired(now);
      peerMap = cooldownUntilByPeer.get(peer);
      if (totalCooldownEntries >= P2P_LIMITS.MAX_WANT_COOLDOWN_ENTRIES) {
        return false;
      }
    }

    if (!peerMap) {
      peerMap = new Map<string, number>();
      cooldownUntilByPeer.set(peer, peerMap);
    }
    peerMap.set(hash, now + cooldownMs);
    totalCooldownEntries += 1;
    return true;
  };

  const extendCooldown = (peer: string, hash: string, cooldownMs: number): void => {
    const peerMap = cooldownUntilByPeer.get(peer);
    if (!peerMap || !peerMap.has(hash)) return;
    peerMap.set(hash, Date.now() + cooldownMs);
  };

  // Bounded outbound send queue with in-flight `(peer, hash)` deduplication.
  const inFlightSends = new Set<string>();
  const queuedKeys = new Set<string>();
  const sendQueue: QueuedAudioSend[] = [];
  let activeSends = 0;

  const pumpSendQueue = (): void => {
    while (
      !detached &&
      activeSends < P2P_LIMITS.MAX_CONCURRENT_AUDIO_SENDS &&
      sendQueue.length > 0
    ) {
      const item = sendQueue.shift();
      if (!item) break;
      queuedKeys.delete(item.key);
      if (inFlightSends.has(item.key)) continue;

      inFlightSends.add(item.key);
      activeSends += 1;

      void (async () => {
        try {
          const blob = await getBlob(item.hash);
          if (detached || !blob) return;
          const frame = await packAudioFrame(item.hash, blob);
          if (detached || !frame) return;
          // Hold the concurrency slot & dedup key until transport send completes,
          // then start the size-adaptive cooldown.
          await transport.send("blob", frame, item.peer);
          if (!detached) {
            extendCooldown(
              item.peer,
              item.hash,
              computeSendCooldownMs(blob.size)
            );
          }
        } finally {
          inFlightSends.delete(item.key);
          activeSends = Math.max(0, activeSends - 1);
          pumpSendQueue();
        }
      })();
    }
  };

  transport.on("want", (data, peer) => {
    if (detached || data.byteLength !== P2P_LIMITS.AUDIO_HASH_HEADER_BYTES) {
      return;
    }
    const hash = dec.decode(data);
    if (!HASH_RE.test(hash)) return;

    const key = `${peer}:${hash}`;
    if (inFlightSends.has(key) || queuedKeys.has(key)) return;
    if (sendQueue.length >= P2P_LIMITS.MAX_QUEUED_AUDIO_SENDS) return;
    if (!reserveCooldownSlot(peer, hash, P2P_LIMITS.WANT_RESPONSE_COOLDOWN_MS)) {
      return;
    }

    queuedKeys.add(key);
    sendQueue.push({ peer, hash, key });
    pumpSendQueue();
  });

  transport.on("blob", (data) => {
    const headerLen = P2P_LIMITS.AUDIO_HASH_HEADER_BYTES;
    if (
      data.byteLength <= headerLen ||
      data.byteLength > headerLen + P2P_LIMITS.MAX_AUDIO_BLOB_BYTES
    ) {
      console.warn("JamSync: dropped audio frame outside allowed size bounds");
      return;
    }
    const hash = dec.decode(data.subarray(0, headerLen));
    if (HASH_RE.test(hash)) {
      // Leave retry state intact until clipAudio.receive() validates the SHA-256
      // and removes the hash from pending (so corrupt frames cannot bypass backoff).
      void clipAudio.receive(hash, data.subarray(headerLen));
    }
  });

  clipAudio.setWantHandler((hash) => {
    wantRetryState.set(hash, {
      attempts: 1,
      nextAt: Date.now() + P2P_LIMITS.WANT_RETRY_BASE_MS,
    });
    sendWant(hash);
  });

  transport.onPeerJoin(() => requestMissingBatch(true));
  transport.onPeerLeave((peer) => {
    const peerMap = cooldownUntilByPeer.get(peer);
    if (peerMap) {
      totalCooldownEntries = Math.max(0, totalCooldownEntries - peerMap.size);
      cooldownUntilByPeer.delete(peer);
    }
    // Drop queued outbound sends addressed to the departed peer.
    for (let i = sendQueue.length - 1; i >= 0; i--) {
      const entry = sendQueue[i];
      if (entry && entry.peer === peer) {
        queuedKeys.delete(entry.key);
        sendQueue.splice(i, 1);
      }
    }
  });

  // Periodic adaptive retry while takes are missing.
  const timer = window.setInterval(
    () => requestMissingBatch(false),
    RETRY_POLL_INTERVAL_MS
  );

  return () => {
    detached = true;
    window.clearInterval(timer);
    wantRetryState.clear();
    cooldownUntilByPeer.clear();
    totalCooldownEntries = 0;
    inFlightSends.clear();
    queuedKeys.clear();
    sendQueue.length = 0;
    clipAudio.setWantHandler(null);
  };
}
