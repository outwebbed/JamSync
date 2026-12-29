/** Return the maximum absolute sample amplitude in a mono PCM buffer. */
export function measurePcmPeak(pcm: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const abs = Math.abs(pcm[i] ?? 0);
    if (abs > peak) peak = abs;
  }
  return peak;
}

/** Encode 1 or 2 float32 PCM channels as a 16-bit interleaved PCM WAV byte array. */
export function encodeWavFromChannels(
  channels: Float32Array[],
  sampleRate: number
): Uint8Array<ArrayBuffer> {
  const numChannels = Math.max(1, Math.min(2, channels.length));
  const length = channels[0]?.length ?? 0;
  const blockAlign = numChannels * 2;
  const dataBytes = length * blockAlign;
  const bytes = 44 + dataBytes;
  const buffer = new ArrayBuffer(bytes);
  const view = new DataView(buffer);
  const text = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, bytes - 8, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true); // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  text(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  if (numChannels === 1) {
    const ch0 = channels[0]!;
    for (let i = 0; i < length; i++) {
      const v = Math.max(-1, Math.min(1, ch0[i] ?? 0));
      view.setInt16(offset, v < 0 ? v * 0x8000 : v * 0x7fff, true);
      offset += 2;
    }
  } else {
    const ch0 = channels[0]!;
    const ch1 = channels[1] ?? ch0;
    for (let i = 0; i < length; i++) {
      const l = Math.max(-1, Math.min(1, ch0[i] ?? 0));
      const r = Math.max(-1, Math.min(1, ch1[i] ?? 0));
      view.setInt16(offset, l < 0 ? l * 0x8000 : l * 0x7fff, true);
      view.setInt16(offset + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
      offset += 4;
    }
  }
  return new Uint8Array(buffer);
}

/** Encode mono float PCM as a 16-bit PCM WAV blob. */
export function encodeWavMono(pcm: Float32Array, sampleRate: number): Blob {
  return new Blob([encodeWavFromChannels([pcm], sampleRate)], {
    type: "audio/wav",
  });
}

/** Encode 1- or 2-channel float PCM as a 16-bit PCM WAV blob. */
export function encodeWavChannels(
  channels: Float32Array[],
  sampleRate: number
): Blob {
  return new Blob([encodeWavFromChannels(channels, sampleRate)], {
    type: "audio/wav",
  });
}
