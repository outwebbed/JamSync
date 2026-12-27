import { Mp3Encoder } from "@breezystack/lamejs";

interface Mp3EncodeRequest {
  left: Float32Array;
  right?: Float32Array;
  sampleRate: number;
  kbps: number;
}

const FRAME_SIZE = 1152;

function floatToInt16(src: Float32Array): Int16Array {
  const out = new Int16Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const clamped = Math.max(-1, Math.min(1, src[i] ?? 0));
    out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return out;
}

self.onmessage = (event: MessageEvent<Mp3EncodeRequest>) => {
  try {
    const { left, right, sampleRate, kbps } = event.data;
    const channels = right ? 2 : 1;
    const encoder = new Mp3Encoder(channels, sampleRate, kbps);
    const left16 = floatToInt16(left);
    const right16 = right ? floatToInt16(right) : undefined;

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    for (let i = 0; i < left16.length; i += FRAME_SIZE) {
      const lSlice = left16.subarray(i, i + FRAME_SIZE);
      const encoded = right16
        ? encoder.encodeBuffer(lSlice, right16.subarray(i, i + FRAME_SIZE))
        : encoder.encodeBuffer(lSlice);
      if (encoded.length > 0) {
        chunks.push(encoded);
        totalBytes += encoded.length;
      }
    }

    const tail = encoder.flush();
    if (tail.length > 0) {
      chunks.push(tail);
      totalBytes += tail.length;
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }

    (self as unknown as Worker).postMessage(
      { ok: true, buffer: merged.buffer },
      [merged.buffer]
    );
  } catch (err) {
    (self as unknown as Worker).postMessage({
      ok: false,
      error: err instanceof Error ? err.message : "MP3 encoding failed",
    });
  }
};
