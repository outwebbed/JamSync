import * as Y from "yjs";
import type { Clip } from "@jamsync/shared";

/**
 * Content-addressed audio storage: takes are stored by the SHA-256 of their
 * bytes in OPFS (`audio/<hash>`), with an in-memory Map when OPFS (or its
 * writable streams) is unavailable.
 */
const memory = new Map<string, Blob>();
/** Hashes written during this tab session; always protected from OPFS GC. */
const sessionWrittenHashes = new Set<string>();
let dirPromise: Promise<FileSystemDirectoryHandle | null> | null = null;

export const HASH_RE = /^[0-9a-f]{64}$/;

export type StorageFallbackReason = "unavailable" | "quota" | "write-error";

export interface StorageWarningEvent {
  reason: StorageFallbackReason;
  message: string;
}

export interface OpfsGcResult {
  ran: boolean;
  scannedFiles: number;
  deletedFiles: number;
  freedBytes: number;
}

const DEFAULT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_IDB_DATABASES_TO_SCAN = 250;

let warningHandler: ((event: StorageWarningEvent) => void) | null = null;
const emittedReasons = new Set<StorageFallbackReason>();

export function setStorageWarningHandler(
  handler: ((event: StorageWarningEvent) => void) | null
): void {
  warningHandler = handler;
}

function notifyStorageFallback(reason: StorageFallbackReason): void {
  if (emittedReasons.has(reason)) return;
  emittedReasons.add(reason);

  const message =
    reason === "quota"
      ? "Browser storage quota reached — new audio takes are stored in memory only and won't survive a reload."
      : reason === "unavailable"
        ? "Persistent audio storage is unavailable (private mode?) — audio takes are kept in memory for this tab only."
        : "Could not write audio take to persistent storage — kept in memory for this tab only.";

  warningHandler?.({ reason, message });
}

function isQuotaExceededError(err: unknown): boolean {
  if (err instanceof DOMException) {
    return (
      err.name === "QuotaExceededError" ||
      err.name === "NS_ERROR_DOM_QUOTA_REACHED"
    );
  }
  return false;
}

export async function sha256Hex(data: Blob | Uint8Array): Promise<string> {
  const bytes =
    data instanceof Blob ? await data.arrayBuffer() : (data as BufferSource);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

function audioDir(): Promise<FileSystemDirectoryHandle | null> {
  dirPromise ??= (async () => {
    try {
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle("audio", { create: true });
    } catch {
      return null; // OPFS unavailable (e.g. some private modes)
    }
  })();
  return dirPromise;
}

/** Ask the browser not to evict our storage; call once per page load. */
export function requestPersistentStorage(): void {
  void navigator.storage?.persist?.().catch(() => undefined);
}

export async function putBlob(hash: string, blob: Blob): Promise<void> {
  sessionWrittenHashes.add(hash);
  const dir = await audioDir();
  if (dir) {
    let writable: FileSystemWritableFileStream | null = null;
    try {
      const file = await dir.getFileHandle(hash, { create: true });
      writable = await file.createWritable();
      await writable.write(blob);
      await writable.close();
      memory.delete(hash);
      return;
    } catch (err) {
      if (writable) {
        void writable.abort().catch(() => undefined);
      }
      notifyStorageFallback(
        isQuotaExceededError(err) ? "quota" : "write-error"
      );
      // fall through to memory
    }
  } else {
    notifyStorageFallback("unavailable");
  }
  memory.set(hash, blob);
}

export async function getBlob(hash: string): Promise<Blob | null> {
  const cached = memory.get(hash);
  if (cached) return cached;
  const dir = await audioDir();
  if (!dir) return null;
  try {
    return await (await dir.getFileHandle(hash)).getFile();
  } catch {
    return null;
  }
}

/**
 * Evict in-memory fallback blobs that are no longer referenced by the active
 * room so private-mode / quota-fallback sessions do not leak RAM indefinitely.
 */
export function retainMemoryBlobs(liveHashes: ReadonlySet<string>): void {
  for (const hash of Array.from(memory.keys())) {
    if (!liveHashes.has(hash)) {
      memory.delete(hash);
    }
  }
}

/**
 * Strictly read-only scan of a single `y-indexeddb` room database to collect
 * all referenced `clip.audioHash` values without writing to IndexedDB.
 */
async function readRoomAudioHashesReadOnly(
  dbName: string
): Promise<Set<string>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    req.onblocked = () => reject(new Error("IndexedDB open blocked"));
    req.onsuccess = () => resolve(req.result);
  });

  try {
    if (!db.objectStoreNames.contains("updates")) {
      return new Set<string>();
    }

    const updates = await new Promise<Uint8Array[]>((resolve, reject) => {
      const tx = db.transaction("updates", "readonly");
      const store = tx.objectStore("updates");
      const req = store.getAll();
      req.onerror = () =>
        reject(req.error ?? new Error("IndexedDB getAll failed"));
      req.onsuccess = () => {
        const out: Uint8Array[] = [];
        for (const item of req.result as unknown[]) {
          if (item instanceof Uint8Array) {
            out.push(item);
          } else if (ArrayBuffer.isView(item)) {
            out.push(
              new Uint8Array(item.buffer, item.byteOffset, item.byteLength)
            );
          } else if (item instanceof ArrayBuffer) {
            out.push(new Uint8Array(item));
          }
        }
        resolve(out);
      };
    });

    const doc = new Y.Doc();
    try {
      for (const update of updates) {
        Y.applyUpdate(doc, update);
      }
      const hashes = new Set<string>();
      const clipsMap = doc.getMap<Clip>("clips");
      clipsMap.forEach((clip) => {
        if (clip && typeof clip.audioHash === "string" && HASH_RE.test(clip.audioHash)) {
          hashes.add(clip.audioHash);
        }
      });
      return hashes;
    } finally {
      doc.destroy();
    }
  } finally {
    db.close();
  }
}

/**
 * Fail-closed cross-room OPFS garbage collector.
 *
 * Scans every `jamsync:*` IndexedDB room database in strictly `readonly` mode
 * and removes OPFS files under `audio/<hash>` that are:
 * 1. Not referenced by ANY room on this origin (or by `protectedHashes` / current session), AND
 * 2. Older than `minAgeMs` (default 24 hours) so concurrent tabs or freshly saved takes are never touched.
 *
 * If `indexedDB.databases()` is unavailable or ANY room DB fails to open/decode,
 * GC aborts without deleting anything to guarantee zero cross-room data loss.
 */
export async function gcOrphanedOpfsAudio(
  protectedHashes: ReadonlySet<string>,
  options?: { minAgeMs?: number }
): Promise<OpfsGcResult> {
  const skipped: OpfsGcResult = {
    ran: false,
    scannedFiles: 0,
    deletedFiles: 0,
    freedBytes: 0,
  };

  if (
    typeof indexedDB === "undefined" ||
    typeof indexedDB.databases !== "function"
  ) {
    return skipped;
  }

  const dir = await audioDir();
  if (!dir) return skipped;

  // TypeScript's DOM lib may not type FileSystemDirectoryHandle.entries() everywhere
  const dirIterable = dir as FileSystemDirectoryHandle & {
    entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
  };
  if (typeof dirIterable.entries !== "function") {
    return skipped;
  }

  let dbs: IDBDatabaseInfo[];
  try {
    dbs = await indexedDB.databases();
  } catch {
    return skipped;
  }

  const jamsyncDbs = dbs
    .map((d) => d.name)
    .filter((name): name is string => Boolean(name && name.startsWith("jamsync:")));

  if (jamsyncDbs.length > MAX_IDB_DATABASES_TO_SCAN) {
    return skipped;
  }

  const referenced = new Set<string>(protectedHashes);
  for (const h of sessionWrittenHashes) referenced.add(h);

  for (const dbName of jamsyncDbs) {
    try {
      const roomHashes = await readRoomAudioHashesReadOnly(dbName);
      for (const h of roomHashes) referenced.add(h);
    } catch {
      // Fail-closed: if any room DB cannot be inspected cleanly, do not delete anything.
      return skipped;
    }
  }

  const minAgeMs = options?.minAgeMs ?? DEFAULT_ORPHAN_GRACE_MS;
  const cutoffMs = Date.now() - minAgeMs;
  let scannedFiles = 0;
  let deletedFiles = 0;
  let freedBytes = 0;

  try {
    for await (const [name, handle] of dirIterable.entries()) {
      if (handle.kind !== "file" || !HASH_RE.test(name)) continue;
      scannedFiles += 1;
      if (referenced.has(name)) continue;

      try {
        const file = await (handle as FileSystemFileHandle).getFile();
        if (
          !Number.isFinite(file.lastModified) ||
          file.lastModified <= 0 ||
          file.lastModified > cutoffMs
        ) {
          continue;
        }
        await dir.removeEntry(name);
        deletedFiles += 1;
        freedBytes += file.size;
      } catch {
        // Ignore locked or already-removed entries
      }
    }
  } catch {
    return { ran: false, scannedFiles, deletedFiles, freedBytes };
  }

  return { ran: true, scannedFiles, deletedFiles, freedBytes };
}
