import * as Tone from "tone";
import { serverHttpUrl } from "../config";
import type { AudioUploadResponse } from "@jamsync/shared";

export interface RecordedAudioTake {
  blob: Blob;
  mimeType: string;
  durationSec: number;
  latencyCompensationSec: number;
}

export interface InputMeterReading {
  level: number;
  peak: number;
  clipped: boolean;
}

const CLIP_PEAK_THRESHOLD = 0.99;
const CLIP_HOLD_MS = 1500;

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
  private clipHoldUntilMs = 0;
  private onLevelChange: ((level: number) => void) | null = null;
  private onMeterChange: ((reading: InputMeterReading) => void) | null = null;
  private stopResolver: ((take: RecordedAudioTake | null) => void) | null = null;

  setInputLevelCallback(cb: ((level: number) => void) | null): void {
    this.onLevelChange = cb;
  }

  setInputMeterCallback(cb: ((reading: InputMeterReading) => void) | null): void {
    this.onMeterChange = cb;
  }

  private leases = new Set<object>();
  private opening: Promise<MediaStream> | null = null;
  private legacyRelease: (() => void) | null = null;
  private continuousActive = false;
  private calibrating = false;

  /** Mic is in use by a recording (count-in or continuous). */
  get isRecordingBusy(): boolean {
    return this.continuousActive || this.legacyRelease !== null;
  }

  /** Mark a continuous session as owning the mic; false if calibration holds it. */
  beginContinuous(): boolean {
    if (this.calibrating) return false;
    this.continuousActive = true;
    return true;
  }

  endContinuous(): void {
    this.continuousActive = false;
  }

  /** Calibration and recording are mutually exclusive. */
  beginCalibration(): boolean {
    if (this.calibrating || this.isRecordingBusy) return false;
    this.calibrating = true;
    return true;
  }

  endCalibration(): void {
    this.calibrating = false;
  }

  /**
   * Refcounted mic lease. The stream stays live until every lease has been
   * released; each release function only drops its own lease (idempotent).
   */
  async leaseStream(): Promise<{ stream: MediaStream; release: () => void }> {
    const token = {};
    this.leases.add(token);
    let stream: MediaStream;
    try {
      stream = await this.openStream();
    } catch (err) {
      this.leases.delete(token);
      throw err;
    }
    const release = () => {
      if (!this.leases.delete(token)) return;
      if (this.leases.size === 0) this.closeStream();
    };
    return { stream, release };
  }

  /**
   * Count-in path: holds one lease released by releaseStream() / cancel() /
   * stopRecording(). Never touches leases held by other users.
   */
  async acquireStream(): Promise<MediaStream> {
    const busy = "Latency calibration is running. Try again when it finishes.";
    if (this.calibrating) throw new Error(busy);
    if (this.legacyRelease && this.stream?.active) return this.stream;
    const lease = await this.leaseStream();
    if (this.calibrating) {
      // Calibration started while the mic was opening.
      lease.release();
      throw new Error(busy);
    }
    this.legacyRelease?.();
    this.legacyRelease = lease.release;
    return lease.stream;
  }

  private async openStream(): Promise<MediaStream> {
    if (this.stream && this.stream.active) {
      return this.stream;
    }
    if (this.opening) return this.opening;
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      throw new Error(
        "Microphone recording is unavailable in this browser context (HTTPS or localhost required)."
      );
    }

    this.opening = navigator.mediaDevices
      .getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      })
      .then((stream) => {
        this.stream = stream;
        this.startInputMeter(stream);
        return stream;
      })
      .finally(() => {
        this.opening = null;
      });
    return this.opening;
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

      const floatSamples = new Float32Array(this.analyser.fftSize);
      const byteSamples = new Uint8Array(this.analyser.fftSize);
      const hasFloatRead = typeof this.analyser.getFloatTimeDomainData === "function";
      const tick = () => {
        if (!this.analyser) return;
        let sumSq = 0;
        let peak = 0;
        if (hasFloatRead) {
          this.analyser.getFloatTimeDomainData(floatSamples);
          for (let i = 0; i < floatSamples.length; i++) {
            const sample = floatSamples[i] ?? 0;
            const abs = Math.abs(sample);
            if (abs > peak) peak = abs;
            sumSq += sample * sample;
          }
        } else {
          this.analyser.getByteTimeDomainData(byteSamples);
          for (let i = 0; i < byteSamples.length; i++) {
            const centered = ((byteSamples[i] ?? 128) - 128) / 128;
            const abs = Math.abs(centered);
            if (abs > peak) peak = abs;
            sumSq += centered * centered;
          }
        }
        const rms = Math.sqrt(sumSq / floatSamples.length);
        // Scale gently so normal speech/instrument sits nicely in 0.1..0.95
        const normalized = Number(Math.min(1, rms * 3.2).toFixed(3));
        const clampedPeak = Number(Math.min(2, peak).toFixed(3));
        const nowMs = performance.now();
        if (peak >= CLIP_PEAK_THRESHOLD) {
          this.clipHoldUntilMs = nowMs + CLIP_HOLD_MS;
        }
        const clipped = nowMs < this.clipHoldUntilMs;
        this.onLevelChange?.(normalized);
        this.onMeterChange?.({ level: normalized, peak: clampedPeak, clipped });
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
    this.clipHoldUntilMs = 0;
    this.onLevelChange?.(0);
    this.onMeterChange?.({ level: 0, peak: 0, clipped: false });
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

  /** Release the count-in lease only. */
  releaseStream(): void {
    const r = this.legacyRelease;
    this.legacyRelease = null;
    r?.();
  }

  private closeStream(): void {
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
  blob: Blob,
  timeoutMs = 20_000
): Promise<AudioUploadResponse> {
  const res = await fetch(serverHttpUrl(`/api/audio/${encodeURIComponent(clipId)}`), {
    method: "POST",
    headers: {
      "Content-Type": blob.type || "audio/webm;codecs=opus",
    },
    body: blob,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`Audio upload failed (${res.status}): ${text}`);
  }

  return (await res.json()) as AudioUploadResponse;
}
