import { HASH_RE, getBlob } from "../audio/blobStore";
import { clipAudio } from "../audio/clipAudio";
import type { Transport } from "./transports";

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * Whole-blob audio exchange over the P2P transport (takes are small Opus files;
 * Trystero chunks large payloads itself).
 *   want: payload = hash (utf8)            -> broadcast, any peer holding it answers
 *   blob: payload = hash (64 ascii) + bytes -> sent to the requester, hash verified on receipt
 * Peers must be online at the same time for this to work.
 */
export function attachAudioSync(transport: Transport): () => void {
  const want = (hash: string, peer?: string) =>
    transport.send("want", enc.encode(hash), peer);
  const wantAll = () => clipAudio.hashesWanted().forEach((h) => want(h));

  transport.on("want", async (data, peer) => {
    const hash = dec.decode(data);
    if (!HASH_RE.test(hash)) return;
    const blob = await getBlob(hash);
    if (!blob) return;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const frame = new Uint8Array(64 + bytes.length);
    frame.set(enc.encode(hash));
    frame.set(bytes, 64);
    transport.send("blob", frame, peer);
  });

  transport.on("blob", (data) => {
    const hash = dec.decode(data.subarray(0, 64));
    if (HASH_RE.test(hash)) void clipAudio.receive(hash, data.subarray(64));
  });

  clipAudio.setWantHandler((hash) => want(hash));
  transport.onPeerJoin(wantAll);
  // Retry while takes are missing (the holder may have joined after our first ask).
  const timer = window.setInterval(wantAll, 8000);

  return () => {
    window.clearInterval(timer);
    clipAudio.setWantHandler(null);
  };
}
