import Mp3Worker from "./mp3Worker?worker&inline";

interface Mp3WorkerResponse {
  ok: boolean;
  buffer?: ArrayBuffer;
  error?: string;
}

/**
 * Encode 1- or 2-channel float32 PCM to MP3 inside an inline module Web Worker
 * (`@breezystack/lamejs`), bundled with the app so offline MP3 export always
 * works even after losing network connectivity while keeping the UI responsive.
 */
export async function encodeMp3FromChannels(
  channels: Float32Array[],
  sampleRate: number,
  kbps: 128 | 192 | 320 = 192
): Promise<Uint8Array<ArrayBuffer>> {
  const srcLeft = channels[0];
  if (!srcLeft || srcLeft.length === 0) {
    return new Uint8Array(new ArrayBuffer(0));
  }

  // Copy into standalone buffers so we can transfer ownership cleanly to the Worker
  const left = new Float32Array(srcLeft.length);
  left.set(srcLeft);

  let right: Float32Array | undefined;
  const transfer: Transferable[] = [left.buffer];
  if (channels.length >= 2 && channels[1]) {
    right = new Float32Array(channels[1].length);
    right.set(channels[1]);
    transfer.push(right.buffer);
  }

  const worker = new Mp3Worker();

  try {
    return await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<Mp3WorkerResponse>) => {
        const res = event.data;
        if (res.ok && res.buffer) {
          resolve(new Uint8Array(res.buffer));
        } else {
          reject(new Error(res.error || "MP3 encoding failed"));
        }
      };
      worker.onerror = (event) => {
        reject(new Error(event.message || "MP3 worker crashed"));
      };
      worker.postMessage({ left, right, sampleRate, kbps }, transfer);
    });
  } finally {
    worker.terminate();
  }
}
