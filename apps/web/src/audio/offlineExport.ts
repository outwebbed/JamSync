import * as Tone from "tone";
import { zip, type AsyncZippable } from "fflate";
import {
  beatsToSeconds,
  clampBpm,
  isClipMutedByPartnerMode,
  loopDurationSeconds,
  totalLoopBeats,
  type Clip,
  type ContributorTrack,
  type PartnerMuteMode,
  type Subtrack,
} from "@jamsync/shared";
import { getRoomKey, resolveAudioUrl } from "../config";
import type { LocalMixerOverride } from "../store/useLocalStore";
import { HASH_RE, getBlob } from "./blobStore";
import { encodeMp3FromChannels } from "./mp3Encoder";
import { encodeWavFromChannels } from "./wav";

export type AudioExportScope = "mix" | "stems";
export type AudioExportFormat = "wav" | "mp3";
export type Mp3Bitrate = 128 | 192 | 320;
export type ExportRepeats = 1 | 2 | 4;

export interface AudioExportOptions {
  roomId: string;
  bpm: number;
  loopBars: number;
  tracks: ContributorTrack[];
  subtracks: Subtrack[];
  clips: Clip[];
  currentUserId: string;
  localMixerOverrides: Record<string, LocalMixerOverride>;
  localSubtrackMutes: Record<string, boolean>;
  localSubtrackSolos: Record<string, boolean>;
  partnerMuteMode: PartnerMuteMode;
  partnerMuteBaselineClipIds: Record<string, boolean>;
  scope: AudioExportScope;
  format: AudioExportFormat;
  mp3Bitrate: Mp3Bitrate;
  repeats: ExportRepeats;
  respectLocalMixer: boolean;
  onProgress?: (stage: string, percent: number) => void;
}

export interface AudioExportResult {
  blob: Blob;
  filename: string;
  fileCount: number;
  skippedAudioCount: number;
  totalBytes: number;
}

const EXPORT_SAMPLE_RATE = 48_000;
const MASTER_LIMIT_CEILING = 0.89125; // ~ -1 dBFS matching Tone.Limiter(-1)

function sanitizeName(raw: string, fallback = "track"): string {
  const clean = raw
    .trim()
    .replace(/[^a-zA-Z0-9-_ ]+/g, "")
    .replace(/\s+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  return clean || fallback;
}

function uniqueStemPath(
  dir: string,
  baseName: string,
  ext: string,
  used: Set<string>
): string {
  let candidate = `${dir}${baseName}.${ext}`;
  let idx = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${dir}${baseName}-${idx}.${ext}`;
    idx += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function zipAsync(entries: AsyncZippable): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    zip(entries, (err, data) => {
      if (err) {
        reject(err);
      } else {
        const out = new Uint8Array(data.byteLength);
        out.set(data);
        resolve(out);
      }
    });
  });
}

function applySoftLimitAndTailFade(
  channels: Float32Array[],
  sampleRate: number,
  fadeTail: boolean
): void {
  const len = channels[0]?.length ?? 0;
  if (len === 0) return;

  // Apply gentle peak-safe scaling only when summed stems exceed -1 dBFS
  let peak = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      const abs = Math.abs(ch[i] ?? 0);
      if (abs > peak) peak = abs;
    }
  }
  if (peak > MASTER_LIMIT_CEILING) {
    const scale = MASTER_LIMIT_CEILING / peak;
    for (const ch of channels) {
      for (let i = 0; i < ch.length; i++) {
        ch[i] = (ch[i] ?? 0) * scale;
      }
    }
  }

  // Smooth 25ms fadeout at the end of multi-pass exports to prevent release clicks
  if (fadeTail) {
    const fadeSamples = Math.min(len, Math.round(sampleRate * 0.025));
    const start = len - fadeSamples;
    for (const ch of channels) {
      for (let i = 0; i < fadeSamples; i++) {
        const gain = 1 - i / fadeSamples;
        ch[start + i] = (ch[start + i] ?? 0) * gain;
      }
    }
  }
}

function extractStereoChannels(buffer: AudioBuffer): [Float32Array, Float32Array] {
  const left = new Float32Array(buffer.length);
  left.set(buffer.getChannelData(0));
  const right = new Float32Array(buffer.length);
  if (buffer.numberOfChannels > 1) {
    right.set(buffer.getChannelData(1));
  } else {
    right.set(left);
  }
  return [left, right];
}

function addStereoInto(
  target: [Float32Array, Float32Array],
  source: [Float32Array, Float32Array],
  gain: number
): void {
  const len = Math.min(target[0].length, source[0].length);
  for (let i = 0; i < len; i++) {
    target[0][i] = (target[0][i] ?? 0) + (source[0][i] ?? 0) * gain;
    target[1][i] = (target[1][i] ?? 0) + (source[1][i] ?? 0) * gain;
  }
}

async function decodeClipAudioBuffers(
  clips: Clip[]
): Promise<{ buffers: Map<string, AudioBuffer>; skippedAudioCount: number }> {
  const buffers = new Map<string, AudioBuffer>();
  const seenKeys = new Set<string>();
  let skippedAudioCount = 0;

  const decoderCtx = new OfflineAudioContext(1, 1, EXPORT_SAMPLE_RATE);

  for (const clip of clips) {
    if (clip.type !== "audio") continue;
    const key = clip.audioHash ?? clip.audioUrl;
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);

    let arrayBuf: ArrayBuffer | null = null;
    if (clip.audioHash && HASH_RE.test(clip.audioHash)) {
      const blob = await getBlob(clip.audioHash).catch(() => null);
      if (blob && blob.size > 0) {
        arrayBuf = await blob.arrayBuffer();
      }
    }
    if (!arrayBuf && clip.audioUrl && getRoomKey().length === 0) {
      try {
        const res = await fetch(resolveAudioUrl(clip.audioUrl));
        if (res.ok) {
          arrayBuf = await res.arrayBuffer();
        }
      } catch {
        // Ignore network failure and count as skipped
      }
    }

    if (!arrayBuf || arrayBuf.byteLength === 0) {
      skippedAudioCount += 1;
      continue;
    }

    try {
      const decoded = await decoderCtx.decodeAudioData(arrayBuf.slice(0));
      buffers.set(key, decoded);
    } catch {
      skippedAudioCount += 1;
    }
  }

  return { buffers, skippedAudioCount };
}

async function renderClipsOffline(params: {
  clips: Clip[];
  bpm: number;
  loopBars: number;
  repeats: ExportRepeats;
  audioBuffers: Map<string, AudioBuffer>;
  trackGains?: Map<string, number>;
  useMasterLimiter: boolean;
}): Promise<[Float32Array, Float32Array]> {
  const {
    clips,
    bpm,
    loopBars,
    repeats,
    audioBuffers,
    trackGains,
    useMasterLimiter,
  } = params;
  const safeBpm = clampBpm(bpm);
  const loopBeats = totalLoopBeats(loopBars);
  const loopSec = loopDurationSeconds(loopBars, safeBpm);
  const tailSec = repeats > 1 ? 0.5 : 0;
  const renderSec = loopSec * repeats + tailSec;

  const toneBuf = await Tone.Offline(
    () => {
      const masterNode = useMasterLimiter
        ? new Tone.Limiter(-1).toDestination()
        : new Tone.Gain(1).toDestination();

      const ownerBus = new Map<string, Tone.Gain>();
      const getBus = (ownerId: string): Tone.Gain => {
        let bus = ownerBus.get(ownerId);
        if (!bus) {
          const gain = trackGains?.get(ownerId) ?? 1;
          bus = new Tone.Gain(gain).connect(masterNode);
          ownerBus.set(ownerId, bus);
        }
        return bus;
      };

      for (const clip of clips) {
        const dest = getBus(clip.ownerId);

        if (clip.type === "midi") {
          const notes = clip.midiNotes ?? [];
          if (notes.length === 0) continue;
          const synth = new Tone.PolySynth(Tone.Synth, {
            oscillator: { type: "triangle" },
            envelope: {
              attack: 0.015,
              decay: 0.15,
              sustain: 0.55,
              release: 0.35,
            },
          }).connect(dest);
          synth.volume.value = -6;

          const clipEnd = Math.min(clip.startBeat + clip.durationBeats, loopBeats);
          for (let pass = 0; pass < repeats; pass++) {
            const passOffsetSec = pass * loopSec;
            for (const n of notes) {
              const absBeat = clip.startBeat + n.timeBeat;
              if (absBeat < 0 || absBeat >= loopBeats) continue;
              const remainingBeats = Math.max(0.01, clipEnd - absBeat);
              const maxSec = beatsToSeconds(remainingBeats, safeBpm);
              const durSec = Math.min(
                maxSec,
                Math.max(0.04, beatsToSeconds(n.durationBeats, safeBpm))
              );
              const startSec = passOffsetSec + beatsToSeconds(absBeat, safeBpm);
              synth.triggerAttackRelease(
                n.note,
                durSec,
                startSec,
                Math.min(1, Math.max(0.05, n.velocity))
              );
            }
          }
          continue;
        }

        const key = clip.audioHash ?? clip.audioUrl;
        const decoded = key ? audioBuffers.get(key) : undefined;
        if (!decoded) continue;

        const maxDurSec = beatsToSeconds(
          Math.max(0.25, Math.min(clip.durationBeats, loopBeats - clip.startBeat)),
          safeBpm
        );
        const startOffsetSec = beatsToSeconds(clip.startBeat, safeBpm);
        for (let pass = 0; pass < repeats; pass++) {
          const player = new Tone.Player({
            url: decoded,
            autostart: false,
            fadeIn: 0.008,
            fadeOut: 0.01,
          }).connect(dest);
          player.start(pass * loopSec + startOffsetSec, 0, maxDurSec);
        }
      }
    },
    renderSec,
    2,
    EXPORT_SAMPLE_RATE
  );

  const raw = toneBuf.get();
  if (!raw) {
    const emptyLen = Math.max(1, Math.round(renderSec * EXPORT_SAMPLE_RATE));
    return [new Float32Array(emptyLen), new Float32Array(emptyLen)];
  }
  const channels = extractStereoChannels(raw);
  if (useMasterLimiter) {
    applySoftLimitAndTailFade(channels, EXPORT_SAMPLE_RATE, repeats > 1);
  }
  return channels;
}

async function encodeChannels(
  channels: [Float32Array, Float32Array],
  format: AudioExportFormat,
  mp3Bitrate: Mp3Bitrate
): Promise<Uint8Array<ArrayBuffer>> {
  if (format === "mp3") {
    return encodeMp3FromChannels(channels, EXPORT_SAMPLE_RATE, mp3Bitrate);
  }
  return encodeWavFromChannels(channels, EXPORT_SAMPLE_RATE);
}

/**
 * Trigger a browser download for a generated Blob and revoke the object URL
 * after a grace period so Safari/Firefox never abort slow writes.
 */
export function triggerAudioDownload(blob: Blob, filename: string): void {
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
 * Render the current JamSync session offline into either:
 * - `"mix"`: a single WAV or MP3 master mixdown
 * - `"stems"`: a Store-mode ZIP containing Master Mix + every Track Mix + every Subtrack Stem
 */
export async function exportSessionAudio(
  options: AudioExportOptions
): Promise<AudioExportResult> {
  const {
    roomId,
    bpm,
    loopBars,
    tracks,
    subtracks,
    clips,
    currentUserId,
    localMixerOverrides,
    localSubtrackMutes,
    localSubtrackSolos,
    partnerMuteMode,
    partnerMuteBaselineClipIds,
    scope,
    format,
    mp3Bitrate,
    repeats,
    respectLocalMixer,
    onProgress,
  } = options;

  const safeBpm = clampBpm(bpm);
  const safeRoom = sanitizeName(roomId, "jamsync").toLowerCase();
  const ext = format;
  const mimeType = format === "mp3" ? "audio/mpeg" : "audio/wav";

  // Resolve effective track mixer state
  const resolvedTracks = tracks.map((t) => {
    const ov = localMixerOverrides[t.id];
    const volume = respectLocalMixer ? (ov?.volume ?? t.volume) : 1;
    const muted = respectLocalMixer ? (ov?.muted ?? t.muted) : false;
    const solo = respectLocalMixer ? (ov?.solo ?? t.solo) : false;
    return { track: t, volume: Math.min(1.25, Math.max(0, volume)), muted, solo };
  });
  const anyTrackSolo = resolvedTracks.some((r) => r.solo);
  const mutedOwnerIds = new Set<string>();
  const trackGainById = new Map<string, number>();
  for (const r of resolvedTracks) {
    if (r.muted || (anyTrackSolo && !r.solo) || r.volume <= 0.001) {
      mutedOwnerIds.add(r.track.id);
      trackGainById.set(r.track.id, 0);
    } else {
      trackGainById.set(r.track.id, r.volume);
    }
  }

  const soloedSubtrackIds = new Set(
    Object.entries(localSubtrackSolos)
      .filter(([, v]) => v)
      .map(([k]) => k)
  );
  const hasSubtrackSolo = respectLocalMixer && soloedSubtrackIds.size > 0;

  const audibleClips = clips.filter((clip) => {
    if (clip.muted) return false;
    if (!respectLocalMixer) return true;
    if (mutedOwnerIds.has(clip.ownerId)) return false;
    if (localSubtrackMutes[clip.subtrackId]) return false;
    if (hasSubtrackSolo && !soloedSubtrackIds.has(clip.subtrackId)) {
      return false;
    }
    if (
      partnerMuteMode !== "off" &&
      isClipMutedByPartnerMode(
        clip,
        currentUserId,
        partnerMuteMode,
        partnerMuteBaselineClipIds
      )
    ) {
      return false;
    }
    return true;
  });

  if (audibleClips.length === 0) {
    throw new Error(
      "No audible clips to export. Record a take or unmute at least one lane."
    );
  }

  onProgress?.("Decoding audio takes…", 8);
  const { buffers: audioBuffers, skippedAudioCount } =
    await decodeClipAudioBuffers(audibleClips);

  // Fast path: single Master Mixdown in one Tone.Offline pass
  if (scope === "mix") {
    onProgress?.("Rendering master mixdown…", 35);
    const mixChannels = await renderClipsOffline({
      clips: audibleClips,
      bpm: safeBpm,
      loopBars,
      repeats,
      audioBuffers,
      trackGains: trackGainById,
      useMasterLimiter: true,
    });

    onProgress?.(
      format === "mp3" ? `Encoding MP3 (${mp3Bitrate} kbps)…` : "Encoding WAV…",
      75
    );
    const encoded = await encodeChannels(mixChannels, format, mp3Bitrate);
    onProgress?.("Done", 100);
    const blob = new Blob([encoded], { type: mimeType });
    return {
      blob,
      filename: `${safeRoom}-mix-${safeBpm}bpm.${ext}`,
      fileCount: 1,
      skippedAudioCount,
      totalBytes: blob.size,
    };
  }

  // Stems path: render each audible subtrack once, then sum cleanly into Track Mixes & Master Mix
  const trackById = new Map(tracks.map((t) => [t.id, t]));
  const clipsBySubtrack = new Map<string, Clip[]>();
  for (const clip of audibleClips) {
    const list = clipsBySubtrack.get(clip.subtrackId) ?? [];
    list.push(clip);
    clipsBySubtrack.set(clip.subtrackId, list);
  }

  const activeSubtracks = subtracks.filter(
    (st) => (clipsBySubtrack.get(st.id)?.length ?? 0) > 0
  );

  const renderedSubtracks = new Map<string, [Float32Array, Float32Array]>();
  let totalSamples = 0;

  for (let i = 0; i < activeSubtracks.length; i++) {
    const st = activeSubtracks[i]!;
    const ownerName = trackById.get(st.parentId)?.name ?? "Track";
    const pct = 12 + Math.round(((i + 1) / Math.max(1, activeSubtracks.length)) * 42);
    onProgress?.(
      `Rendering lane ${i + 1}/${activeSubtracks.length}: ${ownerName} · ${st.name}…`,
      pct
    );
    const stereo = await renderClipsOffline({
      clips: clipsBySubtrack.get(st.id) ?? [],
      bpm: safeBpm,
      loopBars,
      repeats,
      audioBuffers,
      useMasterLimiter: false,
    });
    renderedSubtracks.set(st.id, stereo);
    totalSamples = Math.max(totalSamples, stereo[0].length);
  }

  // Sum subtracks into each active Contributor Track mix and the Master Mix
  const masterMix: [Float32Array, Float32Array] = [
    new Float32Array(totalSamples),
    new Float32Array(totalSamples),
  ];
  const trackMixes = new Map<string, [Float32Array, Float32Array]>();

  for (const st of activeSubtracks) {
    const stereo = renderedSubtracks.get(st.id);
    if (!stereo) continue;
    const trackGain = trackGainById.get(st.parentId) ?? 1;
    let trackBuf = trackMixes.get(st.parentId);
    if (!trackBuf) {
      trackBuf = [new Float32Array(totalSamples), new Float32Array(totalSamples)];
      trackMixes.set(st.parentId, trackBuf);
    }
    addStereoInto(trackBuf, stereo, trackGain);
  }

  for (const trackBuf of trackMixes.values()) {
    addStereoInto(masterMix, trackBuf, 1);
    applySoftLimitAndTailFade(trackBuf, EXPORT_SAMPLE_RATE, repeats > 1);
  }
  applySoftLimitAndTailFade(masterMix, EXPORT_SAMPLE_RATE, repeats > 1);

  // Encode Master + Track Mixes + Subtrack Stems into a Store-mode ZIP
  const usedPaths = new Set<string>();
  const zipEntries: AsyncZippable = {};
  const totalFiles = 1 + trackMixes.size + activeSubtracks.length;
  let encodedCount = 0;

  const advanceEncode = (label: string) => {
    encodedCount += 1;
    const pct = 56 + Math.round((encodedCount / Math.max(1, totalFiles)) * 38);
    onProgress?.(label, pct);
  };

  advanceEncode(`Encoding Master Mix (${format.toUpperCase()})…`);
  zipEntries[uniqueStemPath("", "00-Master-Mix", ext, usedPaths)] = [
    await encodeChannels(masterMix, format, mp3Bitrate),
    { level: 0 },
  ];

  let trackIdx = 1;
  for (const track of tracks) {
    const trackBuf = trackMixes.get(track.id);
    if (!trackBuf) continue;
    const prefix = String(trackIdx).padStart(2, "0");
    const safeTrack = sanitizeName(track.name, `Track-${trackIdx}`);
    advanceEncode(`Encoding track ${trackIdx}/${trackMixes.size}: ${track.name}…`);
    const entryPath = uniqueStemPath(
      "tracks/",
      `${prefix}-${safeTrack}-Mix`,
      ext,
      usedPaths
    );
    zipEntries[entryPath] = [
      await encodeChannels(trackBuf, format, mp3Bitrate),
      { level: 0 },
    ];
    trackIdx += 1;
  }

  for (let i = 0; i < activeSubtracks.length; i++) {
    const st = activeSubtracks[i]!;
    const stereo = renderedSubtracks.get(st.id);
    if (!stereo) continue;
    const ownerName = trackById.get(st.parentId)?.name ?? "Track";
    const prefix = String(i + 1).padStart(2, "0");
    const baseName = `${prefix}-${sanitizeName(ownerName, "Track")}-${sanitizeName(st.name, "Lane")}`;
    advanceEncode(
      `Encoding stem ${i + 1}/${activeSubtracks.length}: ${ownerName} · ${st.name}…`
    );
    const entryPath = uniqueStemPath("subtracks/", baseName, ext, usedPaths);
    applySoftLimitAndTailFade(stereo, EXPORT_SAMPLE_RATE, repeats > 1);
    zipEntries[entryPath] = [
      await encodeChannels(stereo, format, mp3Bitrate),
      { level: 0 },
    ];
  }

  onProgress?.("Packaging stems ZIP…", 96);
  const archiveBytes = await zipAsync(zipEntries);
  onProgress?.("Done", 100);
  const blob = new Blob([archiveBytes], { type: "application/zip" });

  return {
    blob,
    filename: `${safeRoom}-stems-${safeBpm}bpm-${ext}.zip`,
    fileCount: totalFiles,
    skippedAudioCount,
    totalBytes: blob.size,
  };
}
