import * as Tone from "tone";

// Runs on the audio thread: forwards 1- or 2-channel input samples tagged with
// the AudioContext frame they belong to, so takes can be cut on the exact Tone clock.
const WORKLET_SRC = `
class JamsyncPcmTap extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const ch = options && options.processorOptions && options.processorOptions.channelCount === 2 ? 2 : 1;
    this.chCount = ch;
    this.bufs = Array.from({ length: ch }, () => new Float32Array(1024));
    this.n = 0;
    this.f0 = 0;
  }
  process(inputs) {
    const input = inputs[0];
    const ch0 = input && input[0];
    if (!ch0) return true;
    const ch1 = this.chCount === 2 ? (input[1] || ch0) : null;
    for (let i = 0; i < ch0.length; i++) {
      if (this.n === 0) this.f0 = currentFrame + i;
      this.bufs[0][this.n] = ch0[i];
      if (ch1) this.bufs[1][this.n] = ch1[i];
      this.n++;
      if (this.n === this.bufs[0].length) {
        const transfer = this.bufs.map((b) => b.buffer);
        this.port.postMessage({ frame: this.f0, channels: this.bufs }, transfer);
        this.bufs = Array.from({ length: this.chCount }, () => new Float32Array(1024));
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
  channels: Float32Array[];
}

/**
 * Continuous PCM tap on Tone's AudioContext (mono or stereo). Samples are
 * indexed by context frame (frame = time * sampleRate), so a take is just a slice.
 */
export class PcmCapture {
  readonly sampleRate: number;
  readonly channelCount: 1 | 2;
  private chunks: Chunk[] = [];
  private disposed = false;
  private frameWaiters: Array<{ frame: number; resolve: () => void }> = [];
  private node: AudioWorkletNode;
  private source: MediaStreamAudioSourceNode;
  private sink: GainNode;

  private constructor(stream: MediaStream, channelCount: 1 | 2) {
    const ctx = Tone.getContext();
    this.sampleRate = ctx.sampleRate;
    this.channelCount = channelCount;
    this.source = ctx.createMediaStreamSource(stream);
    this.node = ctx.createAudioWorkletNode("jamsync-pcm-tap", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount,
      channelCountMode: "explicit",
      channelInterpretation: channelCount === 2 ? "discrete" : "speakers",
      processorOptions: { channelCount },
    });
    this.node.port.onmessage = (e: MessageEvent<Chunk>) => {
      this.chunks.push(e.data);
      if (this.frameWaiters.length > 0) {
        const latest = this.latestFrame();
        const remaining: Array<{ frame: number; resolve: () => void }> = [];
        for (const waiter of this.frameWaiters) {
          if (latest >= waiter.frame) {
            waiter.resolve();
          } else {
            remaining.push(waiter);
          }
        }
        this.frameWaiters = remaining;
      }
    };
    // Silent sink keeps the worklet pulled by the graph without monitoring the input.
    this.sink = ctx.createGain();
    this.sink.gain.value = 0;
    this.source.connect(this.node);
    this.node.connect(this.sink);
    Tone.connect(this.sink, Tone.getDestination());
  }

  static async create(
    stream: MediaStream,
    options?: { stereo?: boolean }
  ): Promise<PcmCapture> {
    await ensureModule();
    const trackChannels = stream.getAudioTracks()[0]?.getSettings().channelCount;
    const useStereo =
      Boolean(options?.stereo) && (trackChannels === undefined || trackChannels >= 2);
    return new PcmCapture(stream, useStereo ? 2 : 1);
  }

  /** One past the newest captured frame. */
  latestFrame(): number {
    const last = this.chunks[this.chunks.length - 1];
    const len = last?.channels[0]?.length ?? 0;
    return last ? last.frame + len : 0;
  }

  /** Resolves immediately once frames up to `frame` arrive, on dispose, or after `timeoutMs`. */
  waitForFrame(frame: number, timeoutMs = 2500): Promise<void> {
    if (this.disposed || this.latestFrame() >= frame) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timerId);
        this.frameWaiters = this.frameWaiters.filter((w) => w !== waiter);
        resolve();
      };
      const waiter = { frame, resolve: done };
      const timerId = setTimeout(done, timeoutMs);
      this.frameWaiters.push(waiter);
    });
  }

  /** Copy `length` frames from `startFrame` for all captured channels (1 or 2). */
  sliceChannels(
    startFrame: number,
    length: number
  ): Float32Array<ArrayBuffer>[] {
    const outs: Float32Array<ArrayBuffer>[] = Array.from(
      { length: this.channelCount },
      () => new Float32Array(length)
    );
    const end = startFrame + length;
    for (const c of this.chunks) {
      const ch0 = c.channels[0];
      if (!ch0) continue;
      const cEnd = c.frame + ch0.length;
      if (cEnd <= startFrame || c.frame >= end) continue;
      const from = Math.max(startFrame, c.frame);
      const to = Math.min(end, cEnd);
      for (let ch = 0; ch < this.channelCount; ch++) {
        const src = c.channels[ch] ?? ch0;
        outs[ch]!.set(src.subarray(from - c.frame, to - c.frame), from - startFrame);
      }
    }
    return outs;
  }

  /** Copy `length` mono frames from `startFrame`; gaps / not-yet-captured frames are silence. */
  slice(startFrame: number, length: number): Float32Array<ArrayBuffer> {
    return this.sliceChannels(startFrame, length)[0] ?? new Float32Array(length);
  }

  /** Drop chunks that end before `frame`. */
  release(frame: number): void {
    this.chunks = this.chunks.filter(
      (c) => c.frame + (c.channels[0]?.length ?? 0) > frame
    );
  }

  dispose(): void {
    this.disposed = true;
    const waiters = this.frameWaiters;
    this.frameWaiters = [];
    for (const waiter of waiters) {
      waiter.resolve();
    }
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
