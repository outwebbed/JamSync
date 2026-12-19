import * as Tone from "tone";

/**
 * Decode a recorded WebM/Opus (or browser-supported) audio Blob into a Web Audio AudioBuffer.
 */
export async function decodeAudioBlob(blob: Blob): Promise<AudioBuffer> {
  const arrayBuffer = await blob.arrayBuffer();
  const rawCtx = Tone.getContext().rawContext;
  // decodeAudioData requires a detached copy on some browsers
  return await rawCtx.decodeAudioData(arrayBuffer.slice(0));
}

/**
 * Extract normalized 0..1 amplitude peaks from an AudioBuffer for fast HTML5 <canvas> rendering.
 */
export function extractWaveformPeaks(
  audioBuffer: AudioBuffer,
  targetBars = 128
): number[] {
  const bars = Math.max(16, Math.min(512, Math.round(targetBars)));
  const channelCount = audioBuffer.numberOfChannels;
  const totalSamples = audioBuffer.length;

  if (channelCount === 0 || totalSamples === 0) {
    return new Array<number>(bars).fill(0);
  }

  const channels: Float32Array[] = [];
  for (let c = 0; c < channelCount; c++) {
    channels.push(audioBuffer.getChannelData(c));
  }

  const samplesPerBar = Math.max(1, Math.floor(totalSamples / bars));
  const rawPeaks = new Array<number>(bars).fill(0);
  let maxPeak = 0;

  for (let i = 0; i < bars; i++) {
    const start = i * samplesPerBar;
    const end = Math.min(totalSamples, start + samplesPerBar);
    let peak = 0;

    // Stride across very long buffers so extraction remains instant (<5ms)
    const stride = Math.max(1, Math.floor((end - start) / 256));
    for (let s = start; s < end; s += stride) {
      for (let c = 0; c < channelCount; c++) {
        const val = Math.abs(channels[c]?.[s] ?? 0);
        if (val > peak) peak = val;
      }
    }

    rawPeaks[i] = peak;
    if (peak > maxPeak) maxPeak = peak;
  }

  // Normalize gracefully while preserving silence
  const normalizer = maxPeak > 0.05 ? maxPeak : 1;
  return rawPeaks.map((p) =>
    Number(Math.min(1, Math.max(0, p / normalizer)).toFixed(3))
  );
}
