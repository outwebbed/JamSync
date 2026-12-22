import * as Tone from "tone";

// Runs on the audio thread: forwards mic samples tagged with the AudioContext
// frame they belong to, so takes can be cut on the exact Tone clock.
const WORKLET_SRC = `
class JamsyncPcmTap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; this.f0 = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      if (this.n === 0) this.f0 = currentFrame + i;
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) {
        this.port.postMessage({ frame: this.f0, data: this.buf }, [this.buf.buffer]);
        this.buf = new Float32Array(2048);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor("jamsync-pcm-tap", JamsyncPcmTap);
`;

// One registration per AudioContext; overlapping startups share the promise.
const modules = new WeakMap<object, Promise<void>>();

function ensureModule(): Promise<void> {
  const ctx = Tone.getContext();
  let loading = modules.get(ctx);
  if (!loading) {
    const url = URL.createObjectURL(
      new Blob([WORKLET_SRC], { type: "application/javascript" })
    );
    loading = ctx
      .addAudioWorkletModule(url)
      .catch((err) => {
        modules.delete(ctx); // allow a retry
        throw err;
      })
      .finally(() => URL.revokeObjectURL(url));
    modules.set(ctx, loading);
  }
  return loading;
}

interface Chunk {
  frame: number;
  data: Float32Array;
}

/**
 * Continuous mic PCM tap on Tone's AudioContext. Samples are indexed by
 * context frame (frame = time * sampleRate), so a take is just a slice.
 */
export class PcmCapture {
  readonly sampleRate: number;
  private chunks: Chunk[] = [];
  private disposed = false;
  private node: AudioWorkletNode;
  private source: MediaStreamAudioSourceNode;
  private sink: GainNode;

  private constructor(stream: MediaStream) {
    const ctx = Tone.getContext();
    this.sampleRate = ctx.sampleRate;
    this.source = ctx.createMediaStreamSource(stream);
    this.node = ctx.createAudioWorkletNode("jamsync-pcm-tap", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
    });
    this.node.port.onmessage = (e: MessageEvent<Chunk>) => {
      this.chunks.push(e.data);
    };
    // Silent sink keeps the worklet pulled by the graph without monitoring the mic.
    this.sink = ctx.createGain();
    this.sink.gain.value = 0;
    this.source.connect(this.node);
    this.node.connect(this.sink);
    Tone.connect(this.sink, Tone.getDestination());
  }

  static async create(stream: MediaStream): Promise<PcmCapture> {
    await ensureModule();
    return new PcmCapture(stream);
  }

  /** One past the newest captured frame. */
  latestFrame(): number {
    const last = this.chunks[this.chunks.length - 1];
    return last ? last.frame + last.data.length : 0;
  }

  /** Resolves once frames up to `frame` arrived, on dispose, or after `timeoutMs`. */
  async waitForFrame(frame: number, timeoutMs = 2500): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (
      !this.disposed &&
      this.latestFrame() < frame &&
      performance.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** Copy `length` frames from `startFrame`; gaps / not-yet-captured frames are silence. */
  slice(startFrame: number, length: number): Float32Array<ArrayBuffer> {
    const out = new Float32Array(length);
    const end = startFrame + length;
    for (const c of this.chunks) {
      const cEnd = c.frame + c.data.length;
      if (cEnd <= startFrame || c.frame >= end) continue;
      const from = Math.max(startFrame, c.frame);
      const to = Math.min(end, cEnd);
      out.set(c.data.subarray(from - c.frame, to - c.frame), from - startFrame);
    }
    return out;
  }

  /** Drop chunks that end before `frame`. */
  release(frame: number): void {
    this.chunks = this.chunks.filter((c) => c.frame + c.data.length > frame);
  }

  dispose(): void {
    this.disposed = true;
    this.node.port.onmessage = null;
    try {
      this.source.disconnect();
      this.node.disconnect();
      this.sink.disconnect();
    } catch {
      // already disconnected
    }
    this.node.port.close();
    this.chunks = [];
  }
}
