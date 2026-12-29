import {
  BEATS_PER_BAR,
  beatsToSeconds,
  clampBpm,
  expandAudioClipSegments,
  getClipSourceDurationBeats,
  mapClipSourceOffsetToSeconds,
  type Clip,
} from "@jamsync/shared";
import { P2P_LIMITS } from "../sync/p2pConfig";
import { HASH_RE, getBlob } from "./blobStore";
import { fetchVerifiedServerAudio } from "./clipAudio";
import { encodeWavChannels } from "./wav";
import { extractWaveformPeaks } from "./waveform";

export interface StitchedAudioResult {
  blob: Blob;
  peaks: number[];
  startBeat: number;
  durationBeats: number;
  sampleRate: number;
}

const DEFAULT_STITCH_SAMPLE_RATE = 48_000;
const OVERLAP_FADE_SEC = 0.004;

function clipAudioKey(clip: Pick<Clip, "audioHash" | "audioUrl">): string | null {
  if (clip.audioHash && HASH_RE.test(clip.audioHash)) return clip.audioHash;
  return clip.audioUrl ?? null;
}

async function decodeBufferForClip(
  clip: Clip,
  decoderCtx: OfflineAudioContext,
  isPrivateRoom: boolean
): Promise<AudioBuffer> {
  const hash =
    clip.audioHash && HASH_RE.test(clip.audioHash) ? clip.audioHash : undefined;

  if (hash) {
    const blob = await getBlob(hash).catch(() => null);
    if (blob && blob.size > 0) {
      const ab = await blob.arrayBuffer();
      return decoderCtx.decodeAudioData(ab.slice(0));
    }
  }

  if (!isPrivateRoom && clip.audioUrl) {
    const bytes = await fetchVerifiedServerAudio(clip.audioUrl, hash);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return decoderCtx.decodeAudioData(copy.buffer);
  }

  throw new Error(
    `Audio take "${clip.name ?? clip.id}" is still fetching — wait until it is Ready before merging.`
  );
}

async function resampleBufferIfNeeded(
  buffer: AudioBuffer,
  targetSampleRate: number
): Promise<AudioBuffer> {
  if (buffer.sampleRate === targetSampleRate) return buffer;
  const targetFrames = Math.max(
    1,
    Math.ceil(buffer.duration * targetSampleRate)
  );
  const offline = new OfflineAudioContext(
    buffer.numberOfChannels,
    targetFrames,
    targetSampleRate
  );
  const src = offline.createBufferSource();
  src.buffer = buffer;
  src.connect(offline.destination);
  src.start(0);
  return offline.startRendering();
}

/**
 * Stitch 2 or more Audio clips on the same subtrack into a single sample-accurate
 * WAV clip spanning `[minStartBeat, maxEndBeat)`.
 *
 * Honors each clip's `sourceOffsetBeats`, `sourceDurationBeats`, and any
 * stretch-looped cycles, preserves stereo when any source is stereo, and
 * enforces the 25 MiB P2P blob cap before allocating large buffers.
 */
export async function stitchAudioClipsToWav(
  clips: readonly Clip[],
  bpm: number,
  isPrivateRoom: boolean
): Promise<StitchedAudioResult> {
  if (clips.length < 2) {
    throw new Error("Select at least 2 audio clips to merge.");
  }

  const safeBpm = clampBpm(bpm);
  const sorted = [...clips].sort((a, b) => a.startBeat - b.startBeat);
  const minStart = sorted[0]!.startBeat;
  const maxEnd = sorted.reduce(
    (acc, c) => Math.max(acc, c.startBeat + c.durationBeats),
    minStart
  );
  const totalDurationBeats = Number(Math.max(0.25, maxEnd - minStart).toFixed(4));
  const totalDurationSec = beatsToSeconds(totalDurationBeats, safeBpm);

  // Validate clips and reject impossible mono spans BEFORE allocating any decoded PCM.
  for (const clip of sorted) {
    if (clip.type !== "audio") {
      throw new Error("Cannot merge audio clips with MIDI clips.");
    }
    if (!clipAudioKey(clip)) {
      throw new Error(`Audio clip "${clip.name ?? clip.id}" has no audio data.`);
    }
  }

  const minMonoFrames = Math.max(
    1,
    Math.round(totalDurationSec * DEFAULT_STITCH_SAMPLE_RATE)
  );
  const minMonoWavBytes = minMonoFrames * 2 + 44;
  if (minMonoWavBytes > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES) {
    const estMb = (minMonoWavBytes / (1024 * 1024)).toFixed(1);
    throw new Error(
      `Merged audio (at least ${estMb} MB in mono) exceeds JamSync's 25 MB peer-sharing limit. Try merging fewer segments.`
    );
  }

  // Decode unique source buffers once, enforcing the channel-dependent cap incrementally.
  const decoderCtx = new OfflineAudioContext(1, 1, DEFAULT_STITCH_SAMPLE_RATE);
  const decodedByKey = new Map<string, AudioBuffer>();
  let sampleRate = DEFAULT_STITCH_SAMPLE_RATE;
  let numChannels = 1;
  let firstRateAssigned = false;

  for (const clip of sorted) {
    const key = clipAudioKey(clip)!;
    if (!decodedByKey.has(key)) {
      const buf = await decodeBufferForClip(clip, decoderCtx, isPrivateRoom);
      if (!firstRateAssigned) {
        sampleRate = buf.sampleRate;
        firstRateAssigned = true;
      }
      if (buf.numberOfChannels > numChannels) {
        numChannels = Math.min(2, buf.numberOfChannels);
      }
      const runningFrames = Math.max(1, Math.round(totalDurationSec * sampleRate));
      const runningWavBytes = runningFrames * numChannels * 2 + 44;
      if (runningWavBytes > P2P_LIMITS.MAX_AUDIO_BLOB_BYTES) {
        decodedByKey.clear();
        const estMb = (runningWavBytes / (1024 * 1024)).toFixed(1);
        throw new Error(
          `Merged audio (${estMb} MB) exceeds JamSync's 25 MB peer-sharing limit. Try merging fewer segments.`
        );
      }
      decodedByKey.set(key, buf);
    }
  }

  const totalFrames = Math.max(1, Math.round(totalDurationSec * sampleRate));

  // Resample any mismatched source buffers so pitch/timing stay sample-exact.
  for (const [key, buf] of Array.from(decodedByKey.entries())) {
    if (buf.sampleRate !== sampleRate) {
      decodedByKey.set(key, await resampleBufferIfNeeded(buf, sampleRate));
    }
  }

  const outputChannels: Float32Array<ArrayBuffer>[] = Array.from(
    { length: numChannels },
    () => new Float32Array(new ArrayBuffer(totalFrames * 4))
  );

  // Detect whether any two source clips overlap so we apply a subtle 4ms fade
  // at overlapping seams while keeping seamlessly adjacent FreeJam chunks bit-exact.
  let hasOverlap = false;
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    if (curr.startBeat < prev.startBeat + prev.durationBeats - 1e-3) {
      hasOverlap = true;
      break;
    }
  }

  const spanBars = Math.max(1, Math.ceil(maxEnd / BEATS_PER_BAR) + 1);
  const fadeSamples = hasOverlap ? Math.round(sampleRate * OVERLAP_FADE_SEC) : 0;

  for (const clip of sorted) {
    const key = clipAudioKey(clip);
    const srcBuf = key ? decodedByKey.get(key) : undefined;
    if (!srcBuf) continue;

    const segments = expandAudioClipSegments(clip, spanBars);
    const sourceDurationBeats = getClipSourceDurationBeats(clip);

    for (const seg of segments) {
      const srcOffsetSec = mapClipSourceOffsetToSeconds(
        seg.sourceStartBeat,
        sourceDurationBeats,
        srcBuf.duration
      );
      if (srcOffsetSec >= srcBuf.duration - 0.002) continue;

      const segDurSec = Math.min(
        beatsToSeconds(seg.durationBeats, safeBpm),
        srcBuf.duration - srcOffsetSec
      );
      const srcStartSample = Math.max(0, Math.round(srcOffsetSec * sampleRate));
      const dstStartSample = Math.max(
        0,
        Math.round(beatsToSeconds(seg.timelineStartBeat - minStart, safeBpm) * sampleRate)
      );
      const copyCount = Math.min(
        Math.max(0, Math.round(segDurSec * sampleRate)),
        Math.max(0, srcBuf.length - srcStartSample),
        Math.max(0, totalFrames - dstStartSample)
      );
      if (copyCount <= 0) continue;

      const effectiveFade = Math.min(fadeSamples, Math.floor(copyCount / 4));

      for (let ch = 0; ch < numChannels; ch++) {
        const srcData = srcBuf.getChannelData(
          Math.min(ch, srcBuf.numberOfChannels - 1)
        );
        const dstData = outputChannels[ch]!;
        for (let i = 0; i < copyCount; i++) {
          let gain = 1;
          if (effectiveFade > 0) {
            if (i < effectiveFade) {
              gain = i / effectiveFade;
            } else if (i >= copyCount - effectiveFade) {
              gain = (copyCount - 1 - i) / effectiveFade;
            }
          }
          dstData[dstStartSample + i] =
            (dstData[dstStartSample + i] ?? 0) +
            (srcData[srcStartSample + i] ?? 0) * gain;
        }
      }
    }
  }

  // Normalize gently only if overlapping clips summed past 0.99 full scale.
  let peak = 0;
  for (const ch of outputChannels) {
    for (let i = 0; i < ch.length; i++) {
      const abs = Math.abs(ch[i] ?? 0);
      if (abs > peak) peak = abs;
    }
  }
  if (peak > 0.99) {
    const scale = 0.99 / peak;
    for (const ch of outputChannels) {
      for (let i = 0; i < ch.length; i++) {
        ch[i] = (ch[i] ?? 0) * scale;
      }
    }
  }

  const blob = encodeWavChannels(outputChannels, sampleRate);
  const peakBuffer = new AudioBuffer({
    numberOfChannels: numChannels,
    length: totalFrames,
    sampleRate,
  });
  for (let ch = 0; ch < numChannels; ch++) {
    peakBuffer.copyToChannel(outputChannels[ch]!, ch);
  }
  const peaks = extractWaveformPeaks(peakBuffer, 128);

  return {
    blob,
    peaks,
    startBeat: Number(minStart.toFixed(4)),
    durationBeats: totalDurationBeats,
    sampleRate,
  };
}
