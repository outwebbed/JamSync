import { Hono } from "hono";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AudioUploadResponse } from "@jamsync/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const UPLOADS_DIR = process.env.JAMSYNC_UPLOADS_DIR
  ? path.resolve(process.env.JAMSYNC_UPLOADS_DIR)
  : path.join(REPO_ROOT, "data", "uploads");

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB safety limit per clip
const SAFE_CLIP_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

interface ClipMetaSidecar {
  contentType: string;
  size: number;
  uploadedAt: string;
}

function getBlobPath(clipId: string): string {
  return path.join(UPLOADS_DIR, `${clipId}.bin`);
}

function getMetaPath(clipId: string): string {
  return path.join(UPLOADS_DIR, `${clipId}.meta.json`);
}

export async function ensureUploadsDir(): Promise<string> {
  await mkdir(UPLOADS_DIR, { recursive: true });
  return UPLOADS_DIR;
}

export function createStorageRoutes(): Hono {
  const router = new Hono();

  router.post("/:clipId", async (c) => {
    const clipId = c.req.param("clipId");
    if (!SAFE_CLIP_ID_REGEX.test(clipId)) {
      return c.json({ error: "Invalid clipId format" }, 400);
    }

    const contentType =
      c.req.header("content-type")?.trim() || "audio/webm;codecs=opus";

    const arrayBuffer = await c.req.arrayBuffer();
    if (arrayBuffer.byteLength === 0) {
      return c.json({ error: "Empty audio payload" }, 400);
    }
    if (arrayBuffer.byteLength > MAX_UPLOAD_BYTES) {
      return c.json({ error: "Payload exceeds 25 MB limit" }, 413);
    }

    await ensureUploadsDir();
    const buffer = Buffer.from(arrayBuffer);

    const meta: ClipMetaSidecar = {
      contentType,
      size: buffer.byteLength,
      uploadedAt: new Date().toISOString(),
    };

    await Promise.all([
      writeFile(getBlobPath(clipId), buffer),
      writeFile(getMetaPath(clipId), JSON.stringify(meta), "utf8"),
    ]);

    const response: AudioUploadResponse = {
      clipId,
      url: `/api/audio/${clipId}`,
      size: buffer.byteLength,
      contentType,
    };

    return c.json(response, 200);
  });

  router.get("/:clipId", async (c) => {
    const clipId = c.req.param("clipId");
    if (!SAFE_CLIP_ID_REGEX.test(clipId)) {
      return c.json({ error: "Invalid clipId format" }, 400);
    }

    const blobPath = getBlobPath(clipId);
    const metaPath = getMetaPath(clipId);

    try {
      await stat(blobPath);
    } catch {
      return c.json({ error: "Audio clip not found" }, 404);
    }

    let contentType = "audio/webm;codecs=opus";
    try {
      const rawMeta = await readFile(metaPath, "utf8");
      const parsed = JSON.parse(rawMeta) as Partial<ClipMetaSidecar>;
      if (parsed.contentType) {
        contentType = parsed.contentType;
      }
    } catch {
      // Fallback to default contentType if sidecar is missing
    }

    const data = await readFile(blobPath);
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(data.byteLength),
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  });

  router.delete("/:clipId", async (c) => {
    const clipId = c.req.param("clipId");
    if (!SAFE_CLIP_ID_REGEX.test(clipId)) {
      return c.json({ error: "Invalid clipId format" }, 400);
    }

    await Promise.allSettled([
      unlink(getBlobPath(clipId)),
      unlink(getMetaPath(clipId)),
    ]);

    return c.json({ deleted: true, clipId }, 200);
  });

  return router;
}
