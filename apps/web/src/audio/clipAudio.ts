import type { Clip } from "@jamsync/shared";
import { HAS_SERVER, getRoomKey, resolveAudioUrl } from "../config";
import { P2P_LIMITS } from "../sync/p2pConfig";
import {
  HASH_RE,
  acquireAudioSaveLock,
  getBlob,
  protectAudioHash,
  putBlob,
  retainMemoryBlobs,
  sha256Hex,
} from "./blobStore";

export type ClipAudioStatus = "none" | "ready" | "fetching";

const MAX_CONCURRENT_SERVER_FETCHES = 2;
const SERVER_FETCH_TIMEOUT_MS = 15_000;
const MAX_SERVER_RETRIES = 3;
const SERVER_RETRY_BASE_MS = 5_000;
const SERVER_RETRY_MAX_MS = 30_000;

class NonRetryableServerAudioError extends Error {}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * Stream a Response body while enforcing a hard byte ceiling before buffering
 * the entire payload into memory (guards against missing/spoofed Content-Length).
 */
export async function readBoundedBytes(
  res: Response,
  maxBytes: number
): Promise<Uint8Array> {
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0) {
      throw new NonRetryableServerAudioError("Empty server audio payload");
    }
    if (bytes.byteLength > maxBytes) {
      throw new NonRetryableServerAudioError("Server audio exceeds size limit");
    }
    return bytes;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new NonRetryableServerAudioError(
          "Server audio exceeds size limit"
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    throw new NonRetryableServerAudioError("Empty server audio payload");
  }
  if (chunks.length === 1) {
    return chunks[0]!;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Fetch an open-room server audio take with a full-body deadline, hard 25 MiB
 * streaming byte cap, and optional SHA-256 verification.
 */
export async function fetchVerifiedServerAudio(
  audioUrl: string,
  expectedHash?: string,
  timeoutMs = SERVER_FETCH_TIMEOUT_MS
): Promise<Uint8Array> {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(resolveAudioUrl(audioUrl), {
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (
      Number.isFinite(contentLength) &&
      contentLength > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES
    ) {
      await res.body?.cancel().catch(() => undefined);
      throw new NonRetryableServerAudioError("Server audio exceeds size limit");
    }
    const bytes = await readBoundedBytes(res, P2P_LIMITS.MAX_AUDIO_BLOB_BYTES);
    if (expectedHash && HASH_RE.test(expectedHash)) {
      if ((await sha256Hex(bytes)) !== expectedHash) {
        throw new NonRetryableServerAudioError("Server audio hash mismatch");
      }
    }
    return bytes;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

interface ServerCacheQueueEntry {
  hash: string;
  audioUrl: string;
  /** 0 = audible take (prioritized), 1 = muted take. */
  priority: number;
}

interface ActiveServerOp {
  opId: number;
  controller: AbortController | null;
  timeoutId: number | null;
  timedOut: boolean;
}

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
  /** Priority per wanted hash: 0 = audible take, 1 = muted take. */
  private hashPriority = new Map<string, number>();
  /** Monotonic identity for server cache ops so stale completions never clobber replacements. */
  private nextServerOpId = 0;
  /** In-flight OPFS lookup / HTTP cache fills for server-backed audio clips. */
  private activeServerOps = new Map<string, ActiveServerOp>();
  /** Bounded-concurrency, audible-first queue of pending server cache fills. */
  private serverQueue = new Map<string, ServerCacheQueueEntry>();
  private inFlightServerFetches = 0;
  /** Bounded retry counts and scheduled retry timers after transient HTTP errors. */
  private serverRetryAttempts = new Map<string, number>();
  private serverRetryTimers = new Map<string, number>();
  /** Hashes whose server HTTP fetch failed/timed out and fell back to P2P hash transfer. */
  private serverFallbackToP2P = new Set<string>();
  /** Takes recorded here: their bytes are in the local store. */
  private own = new Set<string>();
  /** Refcounted pins for in-flight saves before their clip is published to Yjs. */
  private pinnedSaves = new Map<string, number>();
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
   * URL: always without a server, whenever the bytes are already cached
   * locally, or after a server HTTP fetch fell back to P2P.
   */
  private usesHash(clip: Clip): clip is Clip & { audioHash: string } {
    const hash = clip.audioHash;
    if (!hash) return false;
    return (
      !HAS_SERVER ||
      !clip.audioUrl ||
      this.own.has(hash) ||
      this.urls.has(hash) ||
      this.serverFallbackToP2P.has(hash)
    );
  }

  status(clip: Clip): ClipAudioStatus {
    if (clip.type !== "audio" || !this.usesHash(clip)) return "none";
    return this.urls.has(clip.audioHash) ? "ready" : "fetching";
  }

  hashesWanted(): string[] {
    return this.hashesWantedWithPriority().map((item) => item.hash);
  }

  hashesWantedWithPriority(): Array<{ hash: string; priority: number }> {
    return Array.from(this.pending)
      .map((hash) => ({ hash, priority: this.hashPriority.get(hash) ?? 1 }))
      .sort((a, b) => a.priority - b.priority);
  }

  /** Clips as the audio engine should see them: hash clips get their blob URL once ready. */
  playable(clips: Clip[]): Clip[] {
    // Recompute priority from all current clips so muting an older take demotes
    // its hash immediately (taking the minimum priority across shared hashes).
    const nextPriority = new Map<string, number>();
    for (const clip of clips) {
      if (clip.type !== "audio" || !clip.audioHash || !HASH_RE.test(clip.audioHash)) {
        continue;
      }
      const p = clip.muted ? 1 : 0;
      const prev = nextPriority.get(clip.audioHash);
      if (prev === undefined || p < prev) {
        nextPriority.set(clip.audioHash, p);
      }
    }
    this.hashPriority = nextPriority;

    return clips.map((clip) => {
      if (clip.type !== "audio") return clip;
      if (!this.usesHash(clip)) {
        if (
          HAS_SERVER &&
          clip.audioHash &&
          clip.audioUrl &&
          clip.audioUrl.startsWith("/api/audio/") &&
          getRoomKey().length === 0
        ) {
          this.enqueueServerCache(
            clip.audioHash,
            clip.audioUrl,
            clip.muted ? 1 : 0
          );
        }
        return clip;
      }
      this.ensure(clip.audioHash, this.hashPriority.get(clip.audioHash) ?? 1);
      const url = this.urls.get(clip.audioHash);
      return { ...clip, audioUrl: url };
    });
  }

  /**
   * Store a freshly recorded take, holding both an in-memory pin and a shared
   * cross-tab OPFS save lock until `release()` is called after clip publication
   * (or on cancellation/error).
   */
  async addLocalPinned(
    blob: Blob
  ): Promise<{ hash: string; release: () => void }> {
    const releaseLock = await acquireAudioSaveLock();
    let hash: string;
    try {
      hash = await this.addLocal(blob);
    } catch (err) {
      releaseLock();
      throw err;
    }

    this.pinnedSaves.set(hash, (this.pinnedSaves.get(hash) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = (this.pinnedSaves.get(hash) ?? 0) - 1;
      if (next <= 0) {
        this.pinnedSaves.delete(hash);
      } else {
        this.pinnedSaves.set(hash, next);
      }
      releaseLock();
    };
    return { hash, release };
  }

  /** Store a freshly recorded take and return its hash. */
  async addLocal(blob: Blob): Promise<string> {
    const hash = await sha256Hex(blob);
    // Protect reused hashes as well as newly written ones from OPFS GC.
    protectAudioHash(hash);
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
      let next: string | undefined;
      for (const candidate of this.deferred) {
        if ((this.hashPriority.get(candidate) ?? 1) === 0) {
          next = candidate;
          break;
        }
        if (next === undefined) next = candidate;
      }
      if (next === undefined) break;
      this.deferred.delete(next);
      if (this.urls.has(next) || this.pending.has(next)) continue;
      this.pending.add(next);
      this.wantFn?.(next);
    }
  }

  private ensure(hash: string, priority = 1): void {
    if (!HASH_RE.test(hash)) return;
    if (!this.hashPriority.has(hash)) {
      this.hashPriority.set(hash, priority);
    }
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

  private enqueueServerCache(
    hash: string,
    audioUrl: string,
    priority: number
  ): void {
    if (!HASH_RE.test(hash)) return;
    if (
      this.urls.has(hash) ||
      this.activeServerOps.has(hash) ||
      this.serverRetryTimers.has(hash)
    ) {
      return;
    }
    if ((this.serverRetryAttempts.get(hash) ?? 0) > MAX_SERVER_RETRIES) {
      return;
    }

    const existing = this.serverQueue.get(hash);
    if (existing) {
      // Upgrade priority if an unmuted take references the same queued hash.
      if (priority < existing.priority) {
        existing.priority = priority;
      }
      existing.audioUrl = audioUrl;
      return;
    }

    this.serverQueue.set(hash, { hash, audioUrl, priority });
    this.pumpServerQueue();
  }

  private dequeueNextServerEntry(): ServerCacheQueueEntry | null {
    let chosen: ServerCacheQueueEntry | null = null;
    for (const entry of this.serverQueue.values()) {
      if (entry.priority === 0) {
        chosen = entry;
        break;
      }
      if (!chosen) chosen = entry;
    }
    if (!chosen) return null;
    this.serverQueue.delete(chosen.hash);
    return chosen;
  }

  private pumpServerQueue(): void {
    while (
      this.inFlightServerFetches < MAX_CONCURRENT_SERVER_FETCHES &&
      this.serverQueue.size > 0
    ) {
      const next = this.dequeueNextServerEntry();
      if (!next) break;
      if (this.urls.has(next.hash) || this.activeServerOps.has(next.hash)) {
        continue;
      }
      this.startServerCacheOp(next.hash, next.audioUrl, next.priority);
    }
  }

  private startServerCacheOp(
    hash: string,
    audioUrl: string,
    priority: number
  ): void {
    const opId = ++this.nextServerOpId;
    const op: ActiveServerOp = {
      opId,
      controller: null,
      timeoutId: null,
      timedOut: false,
    };
    this.activeServerOps.set(hash, op);
    this.inFlightServerFetches += 1;

    let slotReleased = false;
    const releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      this.inFlightServerFetches = Math.max(0, this.inFlightServerFetches - 1);
      this.pumpServerQueue();
    };
    const isCurrentOp = () => this.activeServerOps.get(hash)?.opId === opId;

    void (async () => {
      try {
        // 1. Check local OPFS first so reloads work seamlessly even if the server is offline.
        const cached = await getBlob(hash).catch(() => null);
        if (!isCurrentOp()) return;
        if (cached && cached.size > 0) {
          this.activeServerOps.delete(hash);
          releaseSlot();
          this.setReady(hash, cached);
          return;
        }

        // 2. Fetch from the backend with a full-download deadline, verify bounds + SHA-256, and cache in OPFS.
        const controller = new AbortController();
        op.controller = controller;
        op.timeoutId = window.setTimeout(() => {
          op.timedOut = true;
          controller.abort();
        }, SERVER_FETCH_TIMEOUT_MS);

        const res = await fetch(resolveAudioUrl(audioUrl), {
          signal: controller.signal,
        });
        if (!isCurrentOp()) return;
        if (!res.ok) {
          const msg = `HTTP ${res.status}`;
          throw isTransientHttpStatus(res.status)
            ? new Error(msg)
            : new NonRetryableServerAudioError(msg);
        }

        const contentLength = Number(res.headers.get("content-length") ?? "0");
        if (
          Number.isFinite(contentLength) &&
          contentLength > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES
        ) {
          await res.body?.cancel().catch(() => undefined);
          throw new NonRetryableServerAudioError(
            "Server audio exceeds size limit"
          );
        }

        const bytes = await readBoundedBytes(
          res,
          P2P_LIMITS.MAX_AUDIO_BLOB_BYTES
        );
        if (!isCurrentOp()) return;
        if (op.timeoutId !== null) {
          window.clearTimeout(op.timeoutId);
          op.timeoutId = null;
        }
        if ((await sha256Hex(bytes)) !== hash) {
          console.warn(
            "JamSync: dropped server audio during OPFS cache fill, hash mismatch"
          );
          throw new NonRetryableServerAudioError("Server audio hash mismatch");
        }
        if (!isCurrentOp()) return;

        const contentType =
          res.headers.get("content-type")?.trim() || "audio/webm";
        const blob = new Blob([bytes as BlobPart], { type: contentType });
        await putBlob(hash, blob);
        if (!isCurrentOp()) return;

        this.activeServerOps.delete(hash);
        releaseSlot();
        this.setReady(hash, blob);
      } catch (err) {
        if (!isCurrentOp()) return;
        const deliberateCancel =
          err instanceof DOMException &&
          err.name === "AbortError" &&
          !op.timedOut;
        this.activeServerOps.delete(hash);
        if (deliberateCancel) return;

        // Server unreachable, timed out, or failed: fall back to P2P immediately.
        this.serverFallbackToP2P.add(hash);
        this.ensure(hash, priority);
        this.emit();

        // Only retry transient failures; oversized/corrupt/4xx responses stay on P2P.
        if (err instanceof NonRetryableServerAudioError) {
          this.serverRetryAttempts.set(hash, MAX_SERVER_RETRIES + 1);
          return;
        }

        const attempts = (this.serverRetryAttempts.get(hash) ?? 0) + 1;
        this.serverRetryAttempts.set(hash, attempts);
        if (attempts <= MAX_SERVER_RETRIES) {
          const delayMs = Math.min(
            SERVER_RETRY_MAX_MS,
            SERVER_RETRY_BASE_MS * 2 ** (attempts - 1)
          );
          const timerId = window.setTimeout(() => {
            if (this.serverRetryTimers.get(hash) !== timerId) return;
            this.serverRetryTimers.delete(hash);
            if (this.urls.has(hash) || !this.serverFallbackToP2P.has(hash)) {
              return;
            }
            this.enqueueServerCache(hash, audioUrl, priority);
          }, delayMs);
          this.serverRetryTimers.set(hash, timerId);
        }
      } finally {
        if (op.timeoutId !== null) {
          window.clearTimeout(op.timeoutId);
          op.timeoutId = null;
        }
        if (isCurrentOp()) {
          this.activeServerOps.delete(hash);
        }
        releaseSlot();
      }
    })();
  }

  private cancelServerTracking(hash: string): void {
    this.serverQueue.delete(hash);
    const retryTimer = this.serverRetryTimers.get(hash);
    if (retryTimer !== undefined) {
      window.clearTimeout(retryTimer);
      this.serverRetryTimers.delete(hash);
    }
    this.serverRetryAttempts.delete(hash);
    this.serverFallbackToP2P.delete(hash);

    const active = this.activeServerOps.get(hash);
    if (active) {
      // Remove tracking before aborting so isCurrentOp() is immediately false.
      this.activeServerOps.delete(hash);
      if (active.timeoutId !== null) {
        window.clearTimeout(active.timeoutId);
        active.timeoutId = null;
      }
      active.controller?.abort();
    }
  }

  private setReady(hash: string, blob: Blob): void {
    this.localChecks.delete(hash);
    this.pending.delete(hash);
    this.deferred.delete(hash);
    this.hashPriority.delete(hash);
    this.cancelServerTracking(hash);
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
    for (const hash of Array.from(this.hashPriority.keys())) {
      if (!live.has(hash)) this.hashPriority.delete(hash);
    }
    const trackedServerHashes = new Set<string>([
      ...this.activeServerOps.keys(),
      ...this.serverQueue.keys(),
      ...this.serverRetryTimers.keys(),
      ...this.serverRetryAttempts.keys(),
      ...this.serverFallbackToP2P.keys(),
    ]);
    for (const hash of trackedServerHashes) {
      if (!live.has(hash)) this.cancelServerTracking(hash);
    }
    const retainedMemory = new Set<string>(live);
    for (const hash of this.localChecks) retainedMemory.add(hash);
    for (const hash of this.pinnedSaves.keys()) retainedMemory.add(hash);
    retainMemoryBlobs(retainedMemory);
    this.promoteDeferred();
    this.pumpServerQueue();
  }

  clear(): void {
    this.retain(new Set());
  }
}

export const clipAudio = new ClipAudioManager();
