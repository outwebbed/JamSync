import type { Clip } from "@jamsync/shared";
import { HAS_SERVER } from "../config";
import { P2P_LIMITS } from "../sync/p2pConfig";
import { HASH_RE, getBlob, putBlob, sha256Hex } from "./blobStore";

export type ClipAudioStatus = "none" | "ready" | "fetching";

/**
 * Resolves content-addressed takes (`clip.audioHash`) to playable blob: URLs:
 * local store (OPFS) first, otherwise ask peers and retry when bytes arrive.
 * Owns the blob: URLs it creates and revokes them in `retain` / `clear`.
 */
class ClipAudioManager {
  private urls = new Map<string, string>();
  /** In-flight local OPFS lookups; never blocked by the peer-request queue cap. */
  private localChecks = new Set<string>();
  /** Bounded set of hashes confirmed missing locally and actively requested from peers. */
  private pending = new Set<string>();
  /** Missing hashes waiting for a free slot in `pending`. */
  private deferred = new Set<string>();
  /** Takes recorded here: their bytes are in the local store. */
  private own = new Set<string>();
  private listeners = new Set<() => void>();
  private wantFn: ((hash: string) => void) | null = null;

  setWantHandler(fn: ((hash: string) => void) | null): void {
    this.wantFn = fn;
  }

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  private emit(): void {
    this.listeners.forEach((cb) => cb());
  }

  /**
   * True when the clip should play from the local store rather than a server
   * URL: always without a server, and whenever the bytes are already here.
   */
  private usesHash(clip: Clip): clip is Clip & { audioHash: string } {
    const hash = clip.audioHash;
    if (!hash) return false;
    return !HAS_SERVER || !clip.audioUrl || this.own.has(hash) || this.urls.has(hash);
  }

  status(clip: Clip): ClipAudioStatus {
    if (clip.type !== "audio" || !this.usesHash(clip)) return "none";
    return this.urls.has(clip.audioHash) ? "ready" : "fetching";
  }

  hashesWanted(): string[] {
    return Array.from(this.pending);
  }

  /** Clips as the audio engine should see them: hash clips get their blob URL once ready. */
  playable(clips: Clip[]): Clip[] {
    return clips.map((clip) => {
      if (clip.type !== "audio" || !this.usesHash(clip)) return clip;
      this.ensure(clip.audioHash);
      const url = this.urls.get(clip.audioHash);
      return { ...clip, audioUrl: url };
    });
  }

  /** Store a freshly recorded take and return its hash. */
  async addLocal(blob: Blob): Promise<string> {
    const hash = await sha256Hex(blob);
    // Identical takes (e.g. two silent passes) share a hash: don't rewrite a
    // file that a blob: URL may be reading.
    if (!(await getBlob(hash))) await putBlob(hash, blob);
    this.own.add(hash);
    if (this.pending.has(hash) || this.deferred.has(hash)) {
      this.setReady(hash, blob);
    }
    return hash;
  }

  private promoteDeferred(): void {
    while (
      this.pending.size < P2P_LIMITS.MAX_PENDING_AUDIO_HASHES &&
      this.deferred.size > 0
    ) {
      const next = this.deferred.values().next().value;
      if (next === undefined) break;
      this.deferred.delete(next);
      if (this.urls.has(next) || this.pending.has(next)) continue;
      this.pending.add(next);
      this.wantFn?.(next);
    }
  }

  private ensure(hash: string): void {
    if (!HASH_RE.test(hash)) return;
    if (
      this.urls.has(hash) ||
      this.localChecks.has(hash) ||
      this.pending.has(hash) ||
      this.deferred.has(hash)
    ) {
      return;
    }
    // Always resolve local OPFS storage independently of the peer-request cap
    // so locally stored or newly recorded takes never stall behind unavailable
    // remote hashes.
    this.localChecks.add(hash);
    void getBlob(hash)
      .catch(() => null)
      .then((blob) => {
        if (!this.localChecks.delete(hash)) return;
        if (this.urls.has(hash)) return;
        if (blob) {
          this.setReady(hash, blob);
        } else if (this.pending.size < P2P_LIMITS.MAX_PENDING_AUDIO_HASHES) {
          this.pending.add(hash);
          this.wantFn?.(hash);
        } else {
          this.deferred.add(hash);
        }
      });
  }

  private setReady(hash: string, blob: Blob): void {
    this.localChecks.delete(hash);
    this.pending.delete(hash);
    this.deferred.delete(hash);
    if (!this.urls.has(hash)) this.urls.set(hash, URL.createObjectURL(blob));
    this.promoteDeferred();
    this.emit();
  }

  /** Bytes from a peer: accepted only if requested, within size bounds, and SHA-256 matches. */
  async receive(hash: string, bytes: Uint8Array): Promise<void> {
    if (!this.pending.has(hash)) return;
    if (
      bytes.byteLength === 0 ||
      bytes.byteLength > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES
    ) {
      console.warn("JamSync: dropped audio from peer, invalid byte length");
      return;
    }
    if ((await sha256Hex(bytes)) !== hash) {
      console.warn("JamSync: dropped audio from peer, hash mismatch");
      return;
    }
    const blob = new Blob([bytes as BlobPart], { type: "audio/webm" });
    await putBlob(hash, blob);
    this.setReady(hash, blob);
  }

  /** Revoke blob: URLs of takes that no longer appear in the doc. */
  retain(live: Set<string>): void {
    for (const [hash, url] of Array.from(this.urls)) {
      if (!live.has(hash)) {
        URL.revokeObjectURL(url);
        this.urls.delete(hash);
      }
    }
    for (const hash of Array.from(this.localChecks)) {
      if (!live.has(hash)) this.localChecks.delete(hash);
    }
    for (const hash of Array.from(this.pending)) {
      if (!live.has(hash)) this.pending.delete(hash);
    }
    for (const hash of Array.from(this.deferred)) {
      if (!live.has(hash)) this.deferred.delete(hash);
    }
    this.promoteDeferred();
  }

  clear(): void {
    this.retain(new Set());
  }
}

export const clipAudio = new ClipAudioManager();
