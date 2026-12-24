import { HASH_RE, getBlob } from "../audio/blobStore";
import { clipAudio } from "../audio/clipAudio";
import { P2P_LIMITS } from "./p2pConfig";
import type { Transport } from "./transports";

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * Whole-blob audio exchange over the P2P transport (takes are small Opus/WAV
 * files; Trystero chunks large payloads itself).
 *   want: payload = hash (64 ascii)         -> broadcast, any peer holding it answers
 *   blob: payload = hash (64 ascii) + bytes -> sent to the requester, bounded & hash-verified on receipt
 * Peers must be online at the same time for this to work.
 */
export function attachAudioSync(transport: Transport): () => void {
  const want = (hash: string, peer?: string) =>
    transport.send("want", enc.encode(hash), peer);
  const wantAll = () => clipAudio.hashesWanted().forEach((h) => want(h));

  // Cooldown per `(peer, hash)` prevents repeated OPFS reads / send amplification
  // if a misbehaving peer spams `want` requests. Active (unexpired) cooldowns
  // are never evicted: if a peer or global table remains full after purging
  // expired entries, new requests are rejected until cooldowns expire.
  const recentServesByPeer = new Map<string, Map<string, number>>();
  let totalRecentServes = 0;

  const purgeExpiredForPeer = (peer: string, peerMap: Map<string, number>, now: number): void => {
    for (const [h, ts] of peerMap) {
      if (now - ts >= P2P_LIMITS.WANT_RESPONSE_COOLDOWN_MS) {
        peerMap.delete(h);
        totalRecentServes = Math.max(0, totalRecentServes - 1);
      }
    }
    if (peerMap.size === 0) {
      recentServesByPeer.delete(peer);
    }
  };

  const purgeAllExpired = (now: number): void => {
    for (const [p, peerMap] of Array.from(recentServesByPeer.entries())) {
      purgeExpiredForPeer(p, peerMap, now);
    }
  };

  const shouldServe = (peer: string, hash: string): boolean => {
    const now = Date.now();
    let peerMap = recentServesByPeer.get(peer);
    if (peerMap) {
      const last = peerMap.get(hash);
      if (last !== undefined) {
        if (now - last < P2P_LIMITS.WANT_RESPONSE_COOLDOWN_MS) {
          return false;
        }
        peerMap.delete(hash);
        totalRecentServes = Math.max(0, totalRecentServes - 1);
      }
      if (peerMap.size >= P2P_LIMITS.MAX_WANT_COOLDOWN_ENTRIES_PER_PEER) {
        purgeExpiredForPeer(peer, peerMap, now);
        peerMap = recentServesByPeer.get(peer);
        if (peerMap && peerMap.size >= P2P_LIMITS.MAX_WANT_COOLDOWN_ENTRIES_PER_PEER) {
          return false;
        }
      }
    }

    if (totalRecentServes >= P2P_LIMITS.MAX_WANT_COOLDOWN_ENTRIES) {
      purgeAllExpired(now);
      peerMap = recentServesByPeer.get(peer);
      if (totalRecentServes >= P2P_LIMITS.MAX_WANT_COOLDOWN_ENTRIES) {
        return false;
      }
    }

    if (!peerMap) {
      peerMap = new Map<string, number>();
      recentServesByPeer.set(peer, peerMap);
    }
    peerMap.set(hash, now);
    totalRecentServes += 1;
    return true;
  };

  transport.on("want", async (data, peer) => {
    if (data.byteLength !== P2P_LIMITS.AUDIO_HASH_HEADER_BYTES) return;
    const hash = dec.decode(data);
    if (!HASH_RE.test(hash) || !shouldServe(peer, hash)) return;
    const blob = await getBlob(hash);
    if (!blob || blob.size === 0 || blob.size > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES) {
      return;
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES) {
      return;
    }
    const frame = new Uint8Array(P2P_LIMITS.AUDIO_HASH_HEADER_BYTES + bytes.length);
    frame.set(enc.encode(hash));
    frame.set(bytes, P2P_LIMITS.AUDIO_HASH_HEADER_BYTES);
    transport.send("blob", frame, peer);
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
      void clipAudio.receive(hash, data.subarray(headerLen));
    }
  });

  clipAudio.setWantHandler((hash) => want(hash));
  transport.onPeerJoin(wantAll);
  transport.onPeerLeave((peer) => {
    const peerMap = recentServesByPeer.get(peer);
    if (peerMap) {
      totalRecentServes = Math.max(0, totalRecentServes - peerMap.size);
      recentServesByPeer.delete(peer);
    }
  });
  // Retry while takes are missing (the holder may have joined after our first ask).
  const timer = window.setInterval(wantAll, 8000);

  return () => {
    window.clearInterval(timer);
    recentServesByPeer.clear();
    totalRecentServes = 0;
    clipAudio.setWantHandler(null);
  };
}
