/**
 * Content-addressed audio storage: takes are stored by the SHA-256 of their
 * bytes in OPFS (`audio/<hash>`), with an in-memory Map when OPFS (or its
 * writable streams) is unavailable.
 */
const memory = new Map<string, Blob>();
let dirPromise: Promise<FileSystemDirectoryHandle | null> | null = null;

export const HASH_RE = /^[0-9a-f]{64}$/;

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
  const dir = await audioDir();
  if (dir) {
    try {
      const file = await dir.getFileHandle(hash, { create: true });
      const writable = await file.createWritable();
      await writable.write(blob);
      await writable.close();
      return;
    } catch {
      // fall through to memory
    }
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
