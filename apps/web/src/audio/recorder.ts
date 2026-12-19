import * as Tone from "tone";
import { serverHttpUrl } from "../config";
import type { AudioUploadResponse } from "@jamsync/shared";

export interface RecordedAudioTake {
  blob: Blob;
  mimeType: string;
  durationSec: number;
  latencyCompensationSec: number;
}

const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
];

function selectSupportedMimeType(): string {
  if (typeof MediaRecorder === "undefined") {
    return "audio/webm;codecs=opus";
  }
  for (const mime of PREFERRED_MIME_TYPES) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return "";
}

/**
 * Manages microphone acquisition, live RMS input level metering,
 * MediaRecorder capture (WebM/Opus), and REST upload to apps/server.
 */
class AudioRecorderManager {
  private stream: MediaStream | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private chunks: BlobPart[] = [];
  private startedAtMs = 0;
  private activeMimeType = "audio/webm;codecs=opus";

  private meterCtx: AudioContext | null = null;
  private meterSource: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private meterRafId = 0;
  private onLevelChange: ((level: number) => void) | null = null;
  private stopResolver: ((take: RecordedAudioTake | null) => void) | null = null;

  setInputLevelCallback(cb: ((level: number) => void) | null): void {
    this.onLevelChange = cb;
  }

  /**
   * Request microphone permission & open low-latency raw audio stream
   * BEFORE the count-in starts so permission dialogs never drift timing.
   */
  async acquireStream(): Promise<MediaStream> {
    if (this.stream && this.stream.active) {
      return this.stream;
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      throw new Error(
        "Microphone recording is unavailable in this browser context (HTTPS or localhost required)."
      );
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    this.stream = stream;
    this.startInputMeter(stream);
    return stream;
  }

  private startInputMeter(stream: MediaStream): void {
    this.stopInputMeter();
    try {
      const AudioCtx = window.AudioContext;
      this.meterCtx = new AudioCtx();
      this.meterSource = this.meterCtx.createMediaStreamSource(stream);
      this.analyser = this.meterCtx.createAnalyser();
      this.analyser.fftSize = 256;
      this.meterSource.connect(this.analyser);

      const samples = new Uint8Array(this.analyser.fftSize);
      const tick = () => {
        if (!this.analyser) return;
        this.analyser.getByteTimeDomainData(samples);
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) {
          const centered = ((samples[i] ?? 128) - 128) / 128;
          sumSq += centered * centered;
        }
        const rms = Math.sqrt(sumSq / samples.length);
        // Scale gently so normal speech/instrument sits nicely in 0.1..0.95
        const normalized = Math.min(1, rms * 3.2);
        this.onLevelChange?.(Number(normalized.toFixed(3)));
        this.meterRafId = requestAnimationFrame(tick);
      };
      this.meterRafId = requestAnimationFrame(tick);
    } catch {
      // Meter is optional; recording still works without AnalyserNode
    }
  }

  private stopInputMeter(): void {
    if (this.meterRafId) {
      cancelAnimationFrame(this.meterRafId);
      this.meterRafId = 0;
    }
    try {
      this.meterSource?.disconnect();
    } catch {
      // ignore
    }
    this.meterSource = null;
    this.analyser = null;
    if (this.meterCtx) {
      void this.meterCtx.close().catch(() => undefined);
      this.meterCtx = null;
    }
    this.onLevelChange?.(0);
  }

  startRecording(): void {
    if (!this.stream || !this.stream.active) {
      throw new Error("Microphone stream not acquired before startRecording()");
    }
    this.chunks = [];
    const preferred = selectSupportedMimeType();
    this.activeMimeType = preferred || "audio/webm;codecs=opus";

    const options: MediaRecorderOptions = preferred
      ? { mimeType: preferred, audioBitsPerSecond: 128_000 }
      : {};

    const recorder = new MediaRecorder(this.stream, options);
    this.mediaRecorder = recorder;

    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data);
      }
    };

    recorder.onstop = () => {
      const durationSec = Math.max(
        0.1,
        (performance.now() - this.startedAtMs) / 1000
      );
      const rawCtx = Tone.getContext().rawContext as AudioContext & {
        baseLatency?: number;
        outputLatency?: number;
      };
      const latencyCompensationSec =
        (rawCtx.baseLatency ?? 0.01) + (rawCtx.outputLatency ?? 0.015);

      const finalMime =
        recorder.mimeType || this.activeMimeType || "audio/webm;codecs=opus";
      const blob = new Blob(this.chunks, { type: finalMime });
      this.chunks = [];

      const resolve = this.stopResolver;
      this.stopResolver = null;
      this.mediaRecorder = null;

      if (blob.size === 0) {
        resolve?.(null);
      } else {
        resolve?.({
          blob,
          mimeType: finalMime,
          durationSec,
          latencyCompensationSec,
        });
      }
    };

    this.startedAtMs = performance.now();
    recorder.start(100); // 100ms timeslice ensures smooth flush on stop
  }

  async stopRecording(): Promise<RecordedAudioTake | null> {
    const recorder = this.mediaRecorder;
    if (!recorder || recorder.state === "inactive") {
      this.releaseStream();
      return null;
    }

    const result = await new Promise<RecordedAudioTake | null>((resolve) => {
      this.stopResolver = resolve;
      try {
        recorder.stop();
      } catch {
        this.stopResolver = null;
        resolve(null);
      }
    });

    this.releaseStream();
    return result;
  }

  cancel(): void {
    if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
      this.stopResolver = null;
      try {
        this.mediaRecorder.stop();
      } catch {
        // ignore
      }
    }
    this.mediaRecorder = null;
    this.chunks = [];
    this.releaseStream();
  }

  releaseStream(): void {
    this.stopInputMeter();
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
  }
}

export const audioRecorder = new AudioRecorderManager();

/**
 * Upload recorded WebM/Opus audio blob to apps/server (`POST /api/audio/:clipId`).
 */
export async function uploadAudioBlob(
  clipId: string,
  blob: Blob
): Promise<AudioUploadResponse> {
  const res = await fetch(serverHttpUrl(`/api/audio/${encodeURIComponent(clipId)}`), {
    method: "POST",
    headers: {
      "Content-Type": blob.type || "audio/webm;codecs=opus",
    },
    body: blob,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`Audio upload failed (${res.status}): ${text}`);
  }

  return (await res.json()) as AudioUploadResponse;
}
