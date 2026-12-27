import { strFromU8, strToU8, unzip, zip, type AsyncZippable } from "fflate";
import {
  ALLOWED_LOOP_BARS,
  CONTRIBUTOR_COLORS,
  clampBpm,
  totalLoopBeats,
  type Clip,
  type ContributorTrack,
  type LoopBars,
  type MidiNote,
  type SessionMeta,
  type Subtrack,
} from "@jamsync/shared";
import { HASH_RE, getBlob, sha256Hex } from "../audio/blobStore";
import { P2P_LIMITS } from "./p2pConfig";

export const PROJECT_SCHEMA_VERSION = 1 as const;

const MAX_ARCHIVE_FILE_BYTES = 160 * 1024 * 1024; // 160 MiB raw file cap
const MAX_UNCOMPRESSED_ARCHIVE_BYTES = 150 * 1024 * 1024; // 150 MiB extracted cap
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024; // 4 MiB manifest JSON cap
const MAX_ARCHIVE_ENTRIES = 256;
const MAX_TRACKS = 64;
const MAX_SUBTRACKS = 128;
const MAX_CLIPS = 512;
const MAX_MIDI_NOTES_PER_CLIP = 4096;
const MAX_PEAKS_PER_CLIP = 512;

export interface ProjectManifestAudioEntry {
  hash: string;
  path: string;
  mimeType: string;
  size: number;
}

export interface ProjectManifest {
  schemaVersion: typeof PROJECT_SCHEMA_VERSION;
  exportedAt: string;
  appVersion: string;
  sourceRoomId: string;
  meta: {
    bpm: number;
    loopBars: LoopBars;
  };
  tracks: ContributorTrack[];
  subtracks: Subtrack[];
  clips: Clip[];
  audioFiles: ProjectManifestAudioEntry[];
}

export interface ExportProjectOptions {
  roomId: string;
  meta: SessionMeta;
  tracks: ContributorTrack[];
  subtracks: Subtrack[];
  clips: Clip[];
  includeMutedTakes: boolean;
  includeAudio: boolean;
}

export interface ExportProjectResult {
  blob: Blob;
  filename: string;
  clipCount: number;
  audioCount: number;
  missingAudioHashes: string[];
  totalBytes: number;
}

export interface ParsedProjectBundle {
  manifest: ProjectManifest;
  audioBlobs: Map<string, Blob>;
  missingAudioHashes: string[];
  totalAudioBytes: number;
}

function coerceLoopBars(raw: unknown): LoopBars {
  const n = typeof raw === "number" && Number.isFinite(raw) ? raw : 4;
  let best: LoopBars = ALLOWED_LOOP_BARS[0];
  let bestDiff = Infinity;
  for (const allowed of ALLOWED_LOOP_BARS) {
    const diff = Math.abs(allowed - n);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = allowed;
    }
  }
  return best;
}

export function sanitizeFilenamePart(raw: string, fallback = "jamsync"): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || fallback;
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("wav")) return "wav";
  if (lower.includes("ogg")) return "ogg";
  if (lower.includes("mp4") || lower.includes("m4a") || lower.includes("aac")) {
    return "m4a";
  }
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  return "webm";
}

function mimeForExtension(path: string, fallback = "audio/webm"): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".webm")) return "audio/webm";
  return fallback;
}

function isSafeArchivePath(name: string): boolean {
  if (!name || name.length > 256) return false;
  if (name.startsWith("/") || name.includes("\\") || name.includes("..")) {
    return false;
  }
  // Reject ASCII control characters
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) < 32) return false;
  }
  return true;
}

function isValidHexColor(val: unknown): val is string {
  return typeof val === "string" && /^#[0-9a-fA-F]{6}$/.test(val);
}

function zipAsync(files: AsyncZippable): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    zip(files, (err, data) => {
      if (err) {
        reject(err);
      } else {
        // Copy into a plain ArrayBuffer-backed Uint8Array for strict BlobPart compatibility
        const out = new Uint8Array(data.byteLength);
        out.set(data);
        resolve(out);
      }
    });
  });
}

function unzipBoundedAsync(
  bytes: Uint8Array
): Promise<Record<string, Uint8Array>> {
  return new Promise((resolve, reject) => {
    let seenEntries = 0;
    let declaredBytes = 0;
    let rejectedReason: string | null = null;

    unzip(
      bytes,
      {
        filter(file) {
          if (rejectedReason) return false;
          // Ignore macOS Finder metadata or directory entries
          if (
            file.name.endsWith("/") ||
            file.name.startsWith("__MACOSX/") ||
            file.name.endsWith("/.DS_Store") ||
            file.name === ".DS_Store"
          ) {
            return false;
          }
          if (!isSafeArchivePath(file.name)) {
            rejectedReason = `Unsafe file path in archive: ${file.name}`;
            return false;
          }
          seenEntries += 1;
          if (seenEntries > MAX_ARCHIVE_ENTRIES) {
            rejectedReason = `Archive exceeds maximum of ${MAX_ARCHIVE_ENTRIES} entries.`;
            return false;
          }
          const isManifest = file.name === "manifest.json";
          const isAudio = file.name.startsWith("audio/");
          if (!isManifest && !isAudio) {
            return false;
          }
          if (isManifest && file.originalSize > MAX_MANIFEST_BYTES) {
            rejectedReason = "Project manifest exceeds 4 MiB limit.";
            return false;
          }
          if (
            isAudio &&
            file.originalSize > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES
          ) {
            rejectedReason = `Audio file "${file.name}" exceeds 25 MiB limit.`;
            return false;
          }
          declaredBytes += file.originalSize;
          if (declaredBytes > MAX_UNCOMPRESSED_ARCHIVE_BYTES) {
            rejectedReason = "Uncompressed archive exceeds 150 MiB safety limit.";
            return false;
          }
          return true;
        },
      },
      (err, unzipped) => {
        if (rejectedReason) {
          reject(new Error(rejectedReason));
          return;
        }
        if (err) {
          reject(new Error(`Could not read .jamsync archive: ${err.message}`));
          return;
        }
        // Re-verify actual decompressed sizes in case ZIP headers understated them
        let actualTotal = 0;
        for (const [name, data] of Object.entries(unzipped)) {
          actualTotal += data.byteLength;
          if (name === "manifest.json" && data.byteLength > MAX_MANIFEST_BYTES) {
            reject(new Error("Project manifest exceeds 4 MiB limit."));
            return;
          }
          if (
            name.startsWith("audio/") &&
            data.byteLength > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES
          ) {
            reject(
              new Error(`Audio file "${name}" exceeds 25 MiB safety limit.`)
            );
            return;
          }
        }
        if (actualTotal > MAX_UNCOMPRESSED_ARCHIVE_BYTES) {
          reject(
            new Error("Uncompressed archive exceeds 150 MiB safety limit.")
          );
          return;
        }
        resolve(unzipped);
      }
    );
  });
}

/**
 * Trigger a browser download for a generated Blob and revoke the object URL
 * after a generous grace period so Safari/Firefox never abort slow writes.
 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Export the current JamSync session into a self-contained `.jamsync` ZIP
 * archive (Store mode for audio) or a lightweight `.jamsync.json` manifest.
 */
export async function exportProjectArchive(
  options: ExportProjectOptions
): Promise<ExportProjectResult> {
  const {
    roomId,
    meta,
    tracks,
    subtracks,
    clips,
    includeMutedTakes,
    includeAudio,
  } = options;

  const selectedClips: Clip[] = clips
    .filter((c) => includeMutedTakes || !c.muted)
    .map((c) => {
      // Never embed ephemeral server URLs in portable project exports
      const { audioUrl: _dropUrl, ...portable } = c;
      return portable;
    });

  const clipIdsBySubtrack = new Map<string, string[]>();
  for (const clip of selectedClips) {
    const list = clipIdsBySubtrack.get(clip.subtrackId) ?? [];
    list.push(clip.id);
    clipIdsBySubtrack.set(clip.subtrackId, list);
  }

  const portableSubtracks: Subtrack[] = subtracks.map((st) => ({
    ...st,
    clipIds: clipIdsBySubtrack.get(st.id) ?? [],
  }));

  const subtrackIdsByTrack = new Map<string, string[]>();
  for (const st of portableSubtracks) {
    const list = subtrackIdsByTrack.get(st.parentId) ?? [];
    list.push(st.id);
    subtrackIdsByTrack.set(st.parentId, list);
  }

  const portableTracks: ContributorTrack[] = tracks.map((t) => ({
    ...t,
    subtrackIds: subtrackIdsByTrack.get(t.id) ?? [],
  }));

  const safeRoom = sanitizeFilenamePart(roomId, "jamsync");
  const safeBpm = clampBpm(meta.bpm);
  const safeLoopBars = coerceLoopBars(meta.loopBars);

  const audioFiles: ProjectManifestAudioEntry[] = [];
  const missingAudioHashes: string[] = [];
  const zipEntries: AsyncZippable = {};

  if (includeAudio) {
    const uniqueAudioHashes = new Set<string>();
    for (const clip of selectedClips) {
      if (clip.type === "audio" && clip.audioHash && HASH_RE.test(clip.audioHash)) {
        uniqueAudioHashes.add(clip.audioHash);
      }
    }

    for (const hash of uniqueAudioHashes) {
      const blob = await getBlob(hash);
      if (!blob || blob.size === 0) {
        missingAudioHashes.push(hash);
        continue;
      }
      if (blob.size > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES) {
        missingAudioHashes.push(hash);
        continue;
      }
      const mimeType = blob.type || "audio/webm";
      const ext = extensionForMime(mimeType);
      const entryPath = `audio/${hash}.${ext}`;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      // Level 0 (Store): audio files are either PCM WAV or already compressed WebM/Opus
      zipEntries[entryPath] = [bytes, { level: 0 }];
      audioFiles.push({
        hash,
        path: entryPath,
        mimeType,
        size: bytes.byteLength,
      });
    }
  }

  const manifest: ProjectManifest = {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    appVersion: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0",
    sourceRoomId: roomId,
    meta: {
      bpm: safeBpm,
      loopBars: safeLoopBars,
    },
    tracks: portableTracks,
    subtracks: portableSubtracks,
    clips: selectedClips,
    audioFiles,
  };

  const manifestJson = JSON.stringify(manifest, null, 2);

  if (!includeAudio) {
    const blob = new Blob([manifestJson], { type: "application/json" });
    return {
      blob,
      filename: `${safeRoom}-${safeBpm}bpm.jamsync.json`,
      clipCount: selectedClips.length,
      audioCount: 0,
      missingAudioHashes: [],
      totalBytes: blob.size,
    };
  }

  zipEntries["manifest.json"] = [strToU8(manifestJson), { level: 6 }];
  const archiveBytes = await zipAsync(zipEntries);
  const blob = new Blob([archiveBytes], { type: "application/zip" });

  return {
    blob,
    filename: `${safeRoom}-${safeBpm}bpm.jamsync`,
    clipCount: selectedClips.length,
    audioCount: audioFiles.length,
    missingAudioHashes,
    totalBytes: blob.size,
  };
}

function sanitizeMidiNotes(raw: unknown, maxDuration: number): MidiNote[] {
  if (!Array.isArray(raw)) return [];
  const notes: MidiNote[] = [];
  for (const item of raw) {
    if (notes.length >= MAX_MIDI_NOTES_PER_CLIP) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.note !== "string" || !/^[A-G]#?-?\d+$/.test(rec.note)) {
      continue;
    }
    const timeBeat = Number(rec.timeBeat);
    const durationBeats = Number(rec.durationBeats);
    const velocity = Number(rec.velocity);
    if (
      !Number.isFinite(timeBeat) ||
      !Number.isFinite(durationBeats) ||
      timeBeat < 0 ||
      timeBeat >= maxDuration ||
      durationBeats <= 0
    ) {
      continue;
    }
    notes.push({
      note: rec.note,
      timeBeat: Number(timeBeat.toFixed(4)),
      durationBeats: Number(
        Math.min(maxDuration, Math.max(0.05, durationBeats)).toFixed(4)
      ),
      velocity: Number.isFinite(velocity)
        ? Number(Math.min(1, Math.max(0.05, velocity)).toFixed(2))
        : 0.8,
    });
  }
  return notes;
}

function sanitizePeaks(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const peaks: number[] = [];
  for (const v of raw) {
    if (peaks.length >= MAX_PEAKS_PER_CLIP) break;
    const num = Number(v);
    if (Number.isFinite(num)) {
      peaks.push(Number(Math.min(1, Math.max(0, num)).toFixed(3)));
    }
  }
  return peaks.length > 0 ? peaks : undefined;
}

function parseAndSanitizeManifest(rawJson: string): ProjectManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Project manifest is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid JamSync project file.");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== PROJECT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported JamSync project version (${String(obj.schemaVersion ?? "unknown")}).`
    );
  }

  const rawMeta =
    obj.meta && typeof obj.meta === "object"
      ? (obj.meta as Record<string, unknown>)
      : {};
  const bpm = clampBpm(Number(rawMeta.bpm));
  const loopBars = coerceLoopBars(rawMeta.loopBars);
  const loopLen = totalLoopBeats(loopBars);

  const rawTracks = Array.isArray(obj.tracks) ? obj.tracks : [];
  const tracks: ContributorTrack[] = [];
  const validTrackIds = new Set<string>();
  for (let i = 0; i < rawTracks.length && tracks.length < MAX_TRACKS; i++) {
    const t = rawTracks[i] as Record<string, unknown> | null;
    if (!t || typeof t !== "object" || typeof t.id !== "string" || !t.id.trim()) {
      continue;
    }
    const id = t.id.trim().slice(0, 64);
    if (validTrackIds.has(id)) continue;
    validTrackIds.add(id);
    const name =
      typeof t.name === "string" && t.name.trim()
        ? t.name.trim().slice(0, 32)
        : `Musician ${tracks.length + 1}`;
    const color = isValidHexColor(t.color)
      ? t.color
      : CONTRIBUTOR_COLORS[tracks.length % CONTRIBUTOR_COLORS.length]!;
    const vol = Number(t.volume);
    tracks.push({
      id,
      name,
      color,
      volume: Number.isFinite(vol) ? Math.min(1, Math.max(0, vol)) : 0.9,
      muted: Boolean(t.muted),
      solo: Boolean(t.solo),
      isExpanded: t.isExpanded !== false,
      subtrackIds: [],
    });
  }

  const rawSubtracks = Array.isArray(obj.subtracks) ? obj.subtracks : [];
  const subtracks: Subtrack[] = [];
  const validSubtrackMap = new Map<string, Subtrack>();
  for (let i = 0; i < rawSubtracks.length && subtracks.length < MAX_SUBTRACKS; i++) {
    const s = rawSubtracks[i] as Record<string, unknown> | null;
    if (
      !s ||
      typeof s !== "object" ||
      typeof s.id !== "string" ||
      typeof s.parentId !== "string"
    ) {
      continue;
    }
    const id = s.id.trim().slice(0, 64);
    const parentId = s.parentId.trim().slice(0, 64);
    if (!id || validSubtrackMap.has(id) || !validTrackIds.has(parentId)) {
      continue;
    }
    const type = s.type === "audio" ? "audio" : "midi";
    const name =
      typeof s.name === "string" && s.name.trim()
        ? s.name.trim().slice(0, 32)
        : type === "audio"
          ? "Audio"
          : "Synth";
    const sub: Subtrack = {
      id,
      parentId,
      name,
      type,
      clipIds: [],
    };
    subtracks.push(sub);
    validSubtrackMap.set(id, sub);
  }

  for (const track of tracks) {
    track.subtrackIds = subtracks
      .filter((s) => s.parentId === track.id)
      .map((s) => s.id);
  }

  const rawClips = Array.isArray(obj.clips) ? obj.clips : [];
  const clips: Clip[] = [];
  const seenClipIds = new Set<string>();
  for (let i = 0; i < rawClips.length && clips.length < MAX_CLIPS; i++) {
    const c = rawClips[i] as Record<string, unknown> | null;
    if (
      !c ||
      typeof c !== "object" ||
      typeof c.id !== "string" ||
      typeof c.subtrackId !== "string"
    ) {
      continue;
    }
    const id = c.id.trim().slice(0, 64);
    const sub = validSubtrackMap.get(c.subtrackId.trim().slice(0, 64));
    if (!id || seenClipIds.has(id) || !sub) continue;
    seenClipIds.add(id);

    const type = c.type === "audio" ? "audio" : "midi";
    const rawStart = Number(c.startBeat);
    const rawDur = Number(c.durationBeats);
    const startBeat = Number.isFinite(rawStart)
      ? Math.min(Math.max(0, loopLen - 0.5), Math.max(0, rawStart))
      : 0;
    const durationBeats = Number.isFinite(rawDur)
      ? Math.min(loopLen - startBeat, Math.max(0.5, rawDur))
      : Math.min(4, loopLen - startBeat);
    const audioHash =
      type === "audio" && typeof c.audioHash === "string" && HASH_RE.test(c.audioHash)
        ? c.audioHash
        : undefined;
    const midiNotes =
      type === "midi" ? sanitizeMidiNotes(c.midiNotes, loopLen) : undefined;
    if (type === "midi" && (!midiNotes || midiNotes.length === 0)) continue;
    if (type === "audio" && !audioHash) continue;

    const clip: Clip = {
      id,
      subtrackId: sub.id,
      ownerId: sub.parentId,
      name:
        typeof c.name === "string" && c.name.trim()
          ? c.name.trim().slice(0, 48)
          : undefined,
      startBeat: Number(startBeat.toFixed(4)),
      durationBeats: Number(durationBeats.toFixed(4)),
      muted: Boolean(c.muted) || undefined,
      type,
      audioHash,
      peaks: type === "audio" ? sanitizePeaks(c.peaks) : undefined,
      midiNotes,
      createdAt:
        typeof c.createdAt === "number" && Number.isFinite(c.createdAt)
          ? c.createdAt
          : undefined,
    };
    clips.push(clip);
    sub.clipIds.push(clip.id);
  }

  const rawAudioFiles = Array.isArray(obj.audioFiles) ? obj.audioFiles : [];
  const audioFiles: ProjectManifestAudioEntry[] = [];
  for (const item of rawAudioFiles) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.hash === "string" &&
      HASH_RE.test(rec.hash) &&
      typeof rec.path === "string" &&
      isSafeArchivePath(rec.path) &&
      rec.path.startsWith("audio/")
    ) {
      audioFiles.push({
        hash: rec.hash,
        path: rec.path,
        mimeType:
          typeof rec.mimeType === "string" && rec.mimeType.trim()
            ? rec.mimeType.trim().slice(0, 64)
            : mimeForExtension(rec.path),
        size:
          typeof rec.size === "number" && Number.isFinite(rec.size)
            ? Math.max(0, Math.round(rec.size))
            : 0,
      });
    }
  }

  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    exportedAt:
      typeof obj.exportedAt === "string"
        ? obj.exportedAt
        : new Date().toISOString(),
    appVersion: typeof obj.appVersion === "string" ? obj.appVersion : "unknown",
    sourceRoomId:
      typeof obj.sourceRoomId === "string" && obj.sourceRoomId.trim()
        ? obj.sourceRoomId.trim().slice(0, 64)
        : "imported-room",
    meta: { bpm, loopBars },
    tracks,
    subtracks,
    clips,
    audioFiles,
  };
}

/**
 * Parse and validate an uploaded `.jamsync` (ZIP) or `.jamsync.json` file,
 * verifying SHA-256 integrity of every bundled audio blob before import.
 */
export async function parseProjectFile(
  file: File
): Promise<ParsedProjectBundle> {
  if (file.size === 0) {
    throw new Error("Selected project file is empty.");
  }
  if (file.size > MAX_ARCHIVE_FILE_BYTES) {
    throw new Error("Project file exceeds the 160 MiB safety limit.");
  }

  const rawBytes = new Uint8Array(await file.arrayBuffer());
  const isZip =
    rawBytes.byteLength >= 4 &&
    rawBytes[0] === 0x50 &&
    rawBytes[1] === 0x4b &&
    (rawBytes[2] === 0x03 || rawBytes[2] === 0x05);

  if (!isZip) {
    if (rawBytes.byteLength > MAX_MANIFEST_BYTES) {
      throw new Error("JSON project file exceeds 4 MiB limit.");
    }
    const manifest = parseAndSanitizeManifest(strFromU8(rawBytes));
    const missingAudioHashes = Array.from(
      new Set(
        manifest.clips
          .filter((c) => c.type === "audio" && c.audioHash)
          .map((c) => c.audioHash!)
      )
    );
    return {
      manifest,
      audioBlobs: new Map(),
      missingAudioHashes,
      totalAudioBytes: 0,
    };
  }

  const unzipped = await unzipBoundedAsync(rawBytes);
  const manifestBytes = unzipped["manifest.json"];
  if (!manifestBytes) {
    throw new Error("Archive is missing manifest.json.");
  }
  const manifest = parseAndSanitizeManifest(strFromU8(manifestBytes));

  const audioBlobs = new Map<string, Blob>();
  let totalAudioBytes = 0;

  const entryByHash = new Map(manifest.audioFiles.map((e) => [e.hash, e]));
  const neededHashes = new Set<string>(
    manifest.clips
      .filter((c) => c.type === "audio" && c.audioHash)
      .map((c) => c.audioHash!)
  );

  for (const hash of neededHashes) {
    const entry = entryByHash.get(hash);
    if (!entry) continue;
    const bytes = unzipped[entry.path];
    if (!bytes || bytes.byteLength === 0) continue;
    if (bytes.byteLength > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES) {
      throw new Error(`Audio take ${hash.slice(0, 8)} exceeds 25 MiB limit.`);
    }
    const actualHash = await sha256Hex(bytes);
    if (actualHash !== hash) {
      throw new Error(
        `Audio take ${hash.slice(0, 8)} failed SHA-256 verification (corrupted or tampered file).`
      );
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    audioBlobs.set(hash, new Blob([copy], { type: entry.mimeType }));
    totalAudioBytes += copy.byteLength;
  }

  const missingAudioHashes: string[] = [];
  for (const hash of neededHashes) {
    if (!audioBlobs.has(hash)) {
      const existingLocal = await getBlob(hash);
      if (!existingLocal) {
        missingAudioHashes.push(hash);
      }
    }
  }

  return {
    manifest,
    audioBlobs,
    missingAudioHashes,
    totalAudioBytes,
  };
}
