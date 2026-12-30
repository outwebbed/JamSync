import * as Tone from "tone";
import { zip, type AsyncZippable } from "fflate";
import {
  beatsToSeconds,
  clampBpm,
  computeFreeJamExportBars,
  expandAudioClipSegments,
  expandMidiClipNotes,
  expandMidiClipNotesWithTies,
  getClipSourceDurationBeats,
  isClipMutedByPartnerMode,
  loopDurationSeconds,
  mapClipSourceOffsetToSeconds,
  maxFreeJamBars,
  parseSessionMode,
  totalLoopBeats,
  type Clip,
  type ContributorTrack,
  type PartnerMuteMode,
  type SessionMode,
  type Subtrack,
} from "@jamsync/shared";
import type { LocalMixerOverride } from "../store/useLocalStore";
import { HASH_RE, getBlob } from "./blobStore";
import { fetchVerifiedServerAudio } from "./clipAudio";
import { encodeMp3FromChannels } from "./mp3Encoder";
import { encodeWavFromChannels } from "./wav";

export type AudioExportScope = "mix" | "stems";
export type AudioExportFormat = "wav" | "mp3";
export type Mp3Bitrate = 128 | 192 | 320;
export type ExportRepeats = 1 | 2 | 4;

export interface AudioExportOptions {
  roomId: string;
  isPrivateRoom: boolean;
  bpm: number;
  loopBars: number;
  sessionMode?: SessionMode;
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
const MAX_STEM_ZIP_ESTIMATED_BYTES = 200 * 1024 * 1024; // 200 MiB memory safety cap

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

function scaleStereoInPlace(
  channels: [Float32Array, Float32Array],
  gain: number
): void {
  if (Math.abs(gain - 1) < 1e-6) return;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      ch[i] = (ch[i] ?? 0) * gain;
    }
  }
}

function applyPeakCeiling(channels: Float32Array[]): void {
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
}

function applyTailFade(channels: Float32Array[], sampleRate: number): void {
  const len = channels[0]?.length ?? 0;
  if (len === 0) return;
  const fadeSamples = Math.min(len, Math.round(sampleRate * 0.025));
  const start = len - fadeSamples;
  for (const ch of channels) {
    for (let i = 0; i < fadeSamples; i++) {
      const gain = 1 - i / fadeSamples;
      ch[start + i] = (ch[start + i] ?? 0) * gain;
    }
  }
}

function extractStereoWindow(
  buffer: AudioBuffer,
  startSample: number,
  lengthSamples: number
): [Float32Array, Float32Array] {
  const safeStart = Math.max(0, Math.min(buffer.length, startSample));
  const safeLen = Math.max(
    1,
    Math.min(lengthSamples, Math.max(1, buffer.length - safeStart))
  );
  const left = new Float32Array(safeLen);
  const srcL = buffer.getChannelData(0);
  left.set(srcL.subarray(safeStart, Math.min(srcL.length, safeStart + safeLen)));

  const right = new Float32Array(safeLen);
  if (buffer.numberOfChannels > 1) {
    const srcR = buffer.getChannelData(1);
    right.set(
      srcR.subarray(safeStart, Math.min(srcR.length, safeStart + safeLen))
    );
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

function clipAudioKey(clip: Pick<Clip, "audioHash" | "audioUrl">): string | null {
  if (clip.audioHash && HASH_RE.test(clip.audioHash)) return clip.audioHash;
  return clip.audioUrl ?? null;
}

async function decodeClipAudioBuffers(
  clips: Clip[],
  isPrivateRoom: boolean
): Promise<{ buffers: Map<string, AudioBuffer>; skippedAudioCount: number }> {
  const buffers = new Map<string, AudioBuffer>();
  const sourcesByKey = new Map<
    string,
    { hash?: string; urls: Set<string> }
  >();

  for (const clip of clips) {
    if (clip.type !== "audio") continue;
    const key = clipAudioKey(clip);
    if (!key) continue;
    let entry = sourcesByKey.get(key);
    if (!entry) {
      entry = {
        hash: clip.audioHash && HASH_RE.test(clip.audioHash) ? clip.audioHash : undefined,
        urls: new Set<string>(),
      };
      sourcesByKey.set(key, entry);
    }
    if (clip.audioUrl) {
      entry.urls.add(clip.audioUrl);
    }
  }

  const decoderCtx = new OfflineAudioContext(1, 1, EXPORT_SAMPLE_RATE);

  for (const [key, entry] of sourcesByKey) {
    let decoded: AudioBuffer | null = null;

    // 1. Prefer local OPFS cache
    if (entry.hash) {
      const blob = await getBlob(entry.hash).catch(() => null);
      if (blob && blob.size > 0) {
        try {
          const ab = await blob.arrayBuffer();
          decoded = await decoderCtx.decodeAudioData(ab.slice(0));
        } catch {
          decoded = null;
        }
      }
    }

    // 2. Open-room HTTP fallback across all candidate URLs referencing this hash
    if (!decoded && !isPrivateRoom) {
      for (const url of entry.urls) {
        try {
          const bytes = await fetchVerifiedServerAudio(url, entry.hash);
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          decoded = await decoderCtx.decodeAudioData(copy.buffer);
          break;
        } catch {
          // Try next candidate URL for this hash
        }
      }
    }

    if (decoded) {
      buffers.set(key, decoded);
    }
  }

  // Count every original audio clip that has no source or failed to decode
  let skippedAudioCount = 0;
  for (const clip of clips) {
    if (clip.type !== "audio") continue;
    const key = clipAudioKey(clip);
    if (!key || !buffers.has(key)) {
      skippedAudioCount += 1;
    }
  }

  return { buffers, skippedAudioCount };
}

function hasPlayableMidiInLoop(clip: Clip, loopBars: number): boolean {
  if (clip.type !== "midi") return false;
  return expandMidiClipNotes(clip, loopBars).length > 0;
}

async function renderClipsOffline(params: {
  clips: Clip[];
  bpm: number;
  loopBars: number;
  repeats: ExportRepeats;
  isFreeJam: boolean;
  audioBuffers: Map<string, AudioBuffer>;
  trackGains?: Map<string, number>;
  useMasterLimiter: boolean;
}): Promise<[Float32Array, Float32Array]> {
  const {
    clips,
    bpm,
    loopBars,
    repeats,
    isFreeJam,
    audioBuffers,
    trackGains,
    useMasterLimiter,
  } = params;
  const safeBpm = clampBpm(bpm);
  const loopBeats = totalLoopBeats(loopBars);
  const loopSec = loopDurationSeconds(loopBars, safeBpm);

  // Seamless 1x loop in SyncLoop mode: render a 1-loop warm-up pass followed by
  // the exported pass and crop the second pass so MIDI release tails at bar N
  // wrap naturally onto beat 1 without cutting off.
  // In FreeJam mode, render one linear pass with a 0.5s release tail.
  const seamlessLoop = !isFreeJam && repeats === 1;
  const totalPasses = isFreeJam ? 1 : seamlessLoop ? 2 : repeats;
  const tailSec = seamlessLoop ? 0 : 0.5;
  const renderSec = loopSec * totalPasses + tailSec;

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
        if (clip.startBeat < 0 || clip.startBeat >= loopBeats) continue;
        const dest = getBus(clip.ownerId);

        if (clip.type === "midi") {
          const expanded = expandMidiClipNotesWithTies(clip, clips, loopBars);
          if (expanded.length === 0) continue;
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

          for (let pass = 0; pass < totalPasses; pass++) {
            const passOffsetSec = pass * loopSec;
            for (const ev of expanded) {
              const maxSec = beatsToSeconds(ev.remainingBeats, safeBpm);
              const durSec = Math.min(
                maxSec,
                Math.max(0.04, beatsToSeconds(ev.note.durationBeats, safeBpm))
              );
              const startSec =
                passOffsetSec + beatsToSeconds(ev.timelineBeat, safeBpm);
              synth.triggerAttackRelease(
                ev.note.note,
                durSec,
                startSec,
                Math.min(1, Math.max(0.05, ev.note.velocity))
              );
            }
          }
          continue;
        }

        const key = clipAudioKey(clip);
        const decoded = key ? audioBuffers.get(key) : undefined;
        if (!decoded) continue;

        const segments = expandAudioClipSegments(clip, loopBars);
        const sourceDurationBeats = getClipSourceDurationBeats(clip);
        for (let pass = 0; pass < totalPasses; pass++) {
          for (const seg of segments) {
            const offsetSec = mapClipSourceOffsetToSeconds(
              seg.sourceStartBeat,
              sourceDurationBeats,
              decoded.duration
            );
            if (offsetSec >= decoded.duration - 0.005) continue;
            const segDurSec = Math.max(
              0.01,
              Math.min(
                beatsToSeconds(seg.durationBeats, safeBpm),
                decoded.duration - offsetSec
              )
            );
            const startOffsetSec = beatsToSeconds(seg.timelineStartBeat, safeBpm);
            const player = new Tone.Player({
              url: decoded,
              autostart: false,
              fadeIn: 0.008,
              fadeOut: 0.01,
            }).connect(dest);
            player.start(pass * loopSec + startOffsetSec, offsetSec, segDurSec);
          }
        }
      }
    },
    renderSec,
    2,
    EXPORT_SAMPLE_RATE
  );

  const loopSamples = Math.max(1, Math.round(loopSec * EXPORT_SAMPLE_RATE));
  const outSamples = seamlessLoop
    ? loopSamples
    : Math.max(
        1,
        Math.round((loopSec * (isFreeJam ? 1 : repeats) + tailSec) * EXPORT_SAMPLE_RATE)
      );

  const raw = toneBuf.get();
  if (!raw) {
    return [new Float32Array(outSamples), new Float32Array(outSamples)];
  }
  const channels = seamlessLoop
    ? extractStereoWindow(raw, loopSamples, loopSamples)
    : extractStereoWindow(raw, 0, outSamples);

  if (useMasterLimiter) {
    applyPeakCeiling(channels);
    if (!seamlessLoop) {
      applyTailFade(channels, EXPORT_SAMPLE_RATE);
    }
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
    isPrivateRoom,
    bpm,
    loopBars,
    sessionMode,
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
  const isFreeJam = parseSessionMode(sessionMode) === "freejam";
  const maxAllowedBeats = totalLoopBeats(
    isFreeJam ? maxFreeJamBars(safeBpm) : loopBars
  );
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

  // Exclude clips starting outside the current timeline before decoding/scheduling
  const audibleClips = clips.filter((clip) => {
    if (clip.muted) return false;
    if (clip.startBeat < 0 || clip.startBeat >= maxAllowedBeats) return false;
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
      isFreeJam
        ? "No audible clips to export in this FreeJam session. Record a take or unmute at least one lane."
        : "No audible clips to export within the current loop. Record a take or unmute at least one lane."
    );
  }

  const effectiveBars = isFreeJam
    ? computeFreeJamExportBars(safeBpm, audibleClips)
    : loopBars;
  const effectiveRepeats: ExportRepeats = isFreeJam ? 1 : repeats;

  onProgress?.("Decoding audio takes…", 8);
  const { buffers: audioBuffers, skippedAudioCount } =
    await decodeClipAudioBuffers(audibleClips, isPrivateRoom);

  const playableClips = audibleClips.filter((clip) => {
    if (clip.type === "midi") {
      return hasPlayableMidiInLoop(clip, effectiveBars);
    }
    const key = clipAudioKey(clip);
    return Boolean(key && audioBuffers.has(key));
  });

  if (playableClips.length === 0) {
    throw new Error(
      skippedAudioCount > 0
        ? "No playable audio or MIDI notes found — selected audio recordings are still fetching or unavailable."
        : isFreeJam
          ? "No playable audio or MIDI notes found in this FreeJam session."
          : "No playable audio or MIDI notes found within the current loop."
    );
  }

  // Fast path: single Master Mixdown in one Tone.Offline pass
  if (scope === "mix") {
    onProgress?.("Rendering master mixdown…", 35);
    const mixChannels = await renderClipsOffline({
      clips: playableClips,
      bpm: safeBpm,
      loopBars: effectiveBars,
      repeats: effectiveRepeats,
      isFreeJam,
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

  // Stems path: render, accumulate into buses, encode, and release one lane at a time
  const trackById = new Map(tracks.map((t) => [t.id, t]));
  const clipsBySubtrack = new Map<string, Clip[]>();
  for (const clip of playableClips) {
    const list = clipsBySubtrack.get(clip.subtrackId) ?? [];
    list.push(clip);
    clipsBySubtrack.set(clip.subtrackId, list);
  }

  const activeSubtracks = subtracks.filter(
    (st) => (clipsBySubtrack.get(st.id)?.length ?? 0) > 0
  );
  const activeTrackIds = new Set(activeSubtracks.map((st) => st.parentId));
  const totalFiles = 1 + activeTrackIds.size + activeSubtracks.length;

  // Enforce upfront ZIP memory budget so huge multi-pass WAV stem exports fail cleanly
  const loopSec = loopDurationSeconds(effectiveBars, safeBpm);
  const outputSec =
    isFreeJam
      ? loopSec + 0.5
      : effectiveRepeats === 1
        ? loopSec
        : loopSec * effectiveRepeats + 0.5;
  const applyFadeTail = isFreeJam || effectiveRepeats > 1;
  const bytesPerSec =
    format === "wav"
      ? EXPORT_SAMPLE_RATE * 4
      : Math.ceil((mp3Bitrate * 1000) / 8);
  const estimatedZipBytes = Math.round(outputSec * bytesPerSec * totalFiles);
  if (estimatedZipBytes > MAX_STEM_ZIP_ESTIMATED_BYTES) {
    throw new Error(
      `Estimated stems archive (${Math.round(estimatedZipBytes / (1024 * 1024))} MB) exceeds the 200 MB browser memory cap. Try MP3 format or fewer loop passes.`
    );
  }

  const outSamples = Math.max(1, Math.round(outputSec * EXPORT_SAMPLE_RATE));
  const masterMix: [Float32Array, Float32Array] = [
    new Float32Array(outSamples),
    new Float32Array(outSamples),
  ];
  const trackMixes = new Map<string, [Float32Array, Float32Array]>();
  const usedPaths = new Set<string>();
  const zipEntries: AsyncZippable = {};

  for (let i = 0; i < activeSubtracks.length; i++) {
    const st = activeSubtracks[i]!;
    const ownerName = trackById.get(st.parentId)?.name ?? "Track";
    const basePct = 12 + Math.round((i / Math.max(1, activeSubtracks.length)) * 62);
    onProgress?.(
      `Rendering & encoding lane ${i + 1}/${activeSubtracks.length}: ${ownerName} · ${st.name}…`,
      basePct
    );

    // Render lane at unity gain, sum into track & master buses with trackGain,
    // then apply trackGain (if respecting local mix) and encode immediately so
    // the lane's Float32Arrays can be reclaimed before rendering the next lane.
    const stereo = await renderClipsOffline({
      clips: clipsBySubtrack.get(st.id) ?? [],
      bpm: safeBpm,
      loopBars: effectiveBars,
      repeats: effectiveRepeats,
      isFreeJam,
      audioBuffers,
      useMasterLimiter: false,
    });

    const trackGain = trackGainById.get(st.parentId) ?? 1;
    let trackBuf = trackMixes.get(st.parentId);
    if (!trackBuf) {
      trackBuf = [new Float32Array(outSamples), new Float32Array(outSamples)];
      trackMixes.set(st.parentId, trackBuf);
    }
    addStereoInto(trackBuf, stereo, trackGain);

    if (respectLocalMixer) {
      scaleStereoInPlace(stereo, trackGain);
    }
    if (applyFadeTail) {
      applyTailFade(stereo, EXPORT_SAMPLE_RATE);
    }

    const prefix = String(i + 1).padStart(2, "0");
    const baseName = `${prefix}-${sanitizeName(ownerName, "Track")}-${sanitizeName(st.name, "Lane")}`;
    const entryPath = uniqueStemPath("subtracks/", baseName, ext, usedPaths);
    zipEntries[entryPath] = [
      await encodeChannels(stereo, format, mp3Bitrate),
      { level: 0 },
    ];
  }

  let trackIdx = 1;
  for (const track of tracks) {
    const trackBuf = trackMixes.get(track.id);
    if (!trackBuf) continue;
    addStereoInto(masterMix, trackBuf, 1);
    applyPeakCeiling(trackBuf);
    if (applyFadeTail) {
      applyTailFade(trackBuf, EXPORT_SAMPLE_RATE);
    }
    const prefix = String(trackIdx).padStart(2, "0");
    const safeTrack = sanitizeName(track.name, `Track-${trackIdx}`);
    const pct = 76 + Math.round((trackIdx / Math.max(1, trackMixes.size + 1)) * 16);
    onProgress?.(
      `Encoding track ${trackIdx}/${trackMixes.size}: ${track.name}…`,
      pct
    );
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
    trackMixes.delete(track.id);
    trackIdx += 1;
  }

  onProgress?.(`Encoding Master Mix (${format.toUpperCase()})…`, 92);
  applyPeakCeiling(masterMix);
  if (applyFadeTail) {
    applyTailFade(masterMix, EXPORT_SAMPLE_RATE);
  }
  zipEntries[uniqueStemPath("", "00-Master-Mix", ext, usedPaths)] = [
    await encodeChannels(masterMix, format, mp3Bitrate),
    { level: 0 },
  ];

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
