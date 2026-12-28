import * as Tone from "tone";
import { serverHttpUrl } from "../config";
import type { AudioUploadResponse } from "@jamsync/shared";
import { externalBridge } from "./midiBridge";

export interface AudioInputDeviceInfo {
  deviceId: string;
  label: string;
  groupId: string;
}

export interface RecordedAudioTake {
  blob: Blob;
  mimeType: string;
  durationSec: number;
  latencyCompensationSec: number;
  peakAmplitude: number;
  clipped: boolean;
}

export interface InputMeterReading {
  level: number;
  peak: number;
  clipped: boolean;
}

const CLIP_PEAK_THRESHOLD = 0.99;
const CLIP_HOLD_MS = 1500;

// Audio-thread peak/RMS meter: inspects every sample on every input channel
// independently (no mono downmix, no gaps between animation frames).
const METER_WORKLET_SRC = `
class JamsyncInputMeter extends AudioWorkletProcessor {
  constructor() {
    super();
    this.peak = 0;
    this.channelSumSq = [];
    this.frames = 0;
    this.port.onmessage = () => this.flush();
  }
  flush() {
    if (this.frames === 0) return;
    let maxRms = 0;
    for (let c = 0; c < this.channelSumSq.length; c++) {
      const rms = Math.sqrt(this.channelSumSq[c] / this.frames);
      if (rms > maxRms) maxRms = rms;
      this.channelSumSq[c] = 0;
    }
    this.port.postMessage({ peak: this.peak, rms: maxRms });
    this.peak = 0;
    this.frames = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const chCount = input.length;
    const blockLen = input[0] ? input[0].length : 0;
    if (blockLen === 0) return true;
    while (this.channelSumSq.length < chCount) this.channelSumSq.push(0);
    for (let c = 0; c < chCount; c++) {
      const ch = input[c];
      if (!ch) continue;
      let sumSq = this.channelSumSq[c];
      for (let i = 0; i < ch.length; i++) {
        const s = ch[i];
        const abs = s < 0 ? -s : s;
        if (abs > this.peak) this.peak = abs;
        sumSq += s * s;
      }
      this.channelSumSq[c] = sumSq;
    }
    this.frames += blockLen;
    if (this.frames >= 512) {
      this.flush();
    }
    return true;
  }
}
registerProcessor("jamsync-input-meter", JamsyncInputMeter);
`;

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
  private meterWorklet: AudioWorkletNode | null = null;
  private meterSink: GainNode | null = null;
  private meterSplitter: ChannelSplitterNode | null = null;
  private fallbackAnalysers: AnalyserNode[] = [];
  private meterGen = 0;
  private meterRafId = 0;
  private pendingPeak = 0;
  private pendingRms = 0;
  private hasPendingSample = false;
  private lastDisplayPeak = 0;
  private lastDisplayRms = 0;
  private clipHoldUntilMs = 0;
  private trackingTakePeak = false;
  private recordingTakePeak = 0;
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
  private openConfigKey = "";
  private openGen = 0;
  private legacyRelease: (() => void) | null = null;
  private continuousActive = false;
  private calibrating = false;

  /** List available audio input devices (mic, PreSonus loopback, VB-Cable, BlackHole, etc.). */
  async listAudioInputDevices(): Promise<AudioInputDeviceInfo[]> {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.enumerateDevices
    ) {
      return [];
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices
        .filter((d) => d.kind === "audioinput")
        .map((d, idx) => ({
          deviceId: d.deviceId,
          label:
            d.label?.trim() ||
            (d.deviceId === "default"
              ? "System Default Input"
              : `Audio Input ${idx + 1}`),
          groupId: d.groupId,
        }));
    } catch {
      return [];
    }
  }

  /** Current stream channel count (1 or 2) if active. */
  getActiveChannelCount(): number {
    return this.stream?.getAudioTracks()[0]?.getSettings().channelCount ?? 1;
  }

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
    const selectedDeviceId = externalBridge.getAudioInputDeviceId();
    const stereo = externalBridge.shouldCaptureStereo();
    const desiredConfigKey = `${selectedDeviceId}|${stereo ? "2" : "1"}`;

    if (
      this.stream &&
      this.stream.active &&
      this.openConfigKey === desiredConfigKey
    ) {
      return this.stream;
    }
    if (this.opening && this.openConfigKey === desiredConfigKey) {
      return this.opening;
    }
    if (
      (this.stream && this.stream.active) ||
      this.opening
    ) {
      if (this.leases.size > 1) {
        throw new Error(
          "Audio input is currently in use; stop active recording or metering before switching input settings."
        );
      }
      if (this.stream) {
        this.closeStream();
      }
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      throw new Error(
        "Audio input recording is unavailable in this browser context (HTTPS or localhost required)."
      );
    }

    const buildConstraints = (deviceId: string): MediaTrackConstraints => ({
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      ...(stereo ? { channelCount: { ideal: 2 } } : {}),
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    });

    const gen = ++this.openGen;
    this.openConfigKey = desiredConfigKey;
    const requestStream = async (): Promise<MediaStream> => {
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: buildConstraints(selectedDeviceId),
        });
      } catch (err) {
        // If a previously saved external audio interface / virtual cable was unplugged,
        // fall back cleanly to the OS default input instead of deadlocking recording.
        const name = err instanceof DOMException ? err.name : "";
        if (
          selectedDeviceId &&
          (name === "OverconstrainedError" || name === "NotFoundError")
        ) {
          externalBridge.setAudioInputDeviceId("");
          if (this.openGen === gen) {
            this.openConfigKey = `|${stereo ? "2" : "1"}`;
          }
          return await navigator.mediaDevices.getUserMedia({
            audio: buildConstraints(""),
          });
        }
        throw err;
      }
    };

    const openingPromise = requestStream()
      .then((stream) => {
        if (this.openGen !== gen || this.leases.size === 0) {
          for (const track of stream.getTracks()) {
            track.stop();
          }
          throw new Error("Audio input request was superseded or cancelled.");
        }
        this.stream = stream;
        this.startInputMeter(stream);
        return stream;
      })
      .finally(() => {
        if (this.opening === openingPromise) {
          this.opening = null;
        }
      });
    this.opening = openingPromise;
    return openingPromise;
  }

  private recordMeterSample(peak: number, rms: number): void {
    if (peak > this.pendingPeak) this.pendingPeak = peak;
    if (rms > this.pendingRms) this.pendingRms = rms;
    this.hasPendingSample = true;

    if (this.trackingTakePeak && peak > this.recordingTakePeak) {
      this.recordingTakePeak = peak;
    }
    if (peak >= CLIP_PEAK_THRESHOLD) {
      this.clipHoldUntilMs = performance.now() + CLIP_HOLD_MS;
    }
  }

  private startInputMeter(stream: MediaStream): void {
    this.stopInputMeter();
    const gen = ++this.meterGen;
    try {
      const AudioCtx = window.AudioContext;
      const ctx = new AudioCtx();
      this.meterCtx = ctx;
      void ctx.resume().catch(() => undefined);

      const source = ctx.createMediaStreamSource(stream);
      this.meterSource = source;

      const startDisplayLoop = (onTick?: () => void) => {
        const tick = () => {
          if (gen !== this.meterGen) return;
          onTick?.();
          if (this.hasPendingSample) {
            this.lastDisplayPeak = this.pendingPeak;
            this.lastDisplayRms = this.pendingRms;
            this.pendingPeak = 0;
            this.pendingRms = 0;
            this.hasPendingSample = false;
          }
          // Scale gently so normal speech/instrument sits nicely in 0.1..0.95
          const normalized = Number(
            Math.min(1, this.lastDisplayRms * 3.2).toFixed(3)
          );
          const clampedPeak = Number(
            Math.min(2, this.lastDisplayPeak).toFixed(3)
          );
          const clipped = performance.now() < this.clipHoldUntilMs;
          this.onLevelChange?.(normalized);
          this.onMeterChange?.({ level: normalized, peak: clampedPeak, clipped });
          this.meterRafId = requestAnimationFrame(tick);
        };
        this.meterRafId = requestAnimationFrame(tick);
      };

      const startSplitterFallback = () => {
        if (gen !== this.meterGen || this.meterCtx !== ctx) return;
        const trackChannels = stream.getAudioTracks()[0]?.getSettings().channelCount;
        const chCount = Math.max(
          1,
          Math.min(8, trackChannels ?? source.channelCount ?? 2)
        );
        const splitter = ctx.createChannelSplitter(chCount);
        this.meterSplitter = splitter;
        source.connect(splitter);

        const analysers: AnalyserNode[] = [];
        const floatBufs: Float32Array<ArrayBuffer>[] = [];
        const byteBufs: Uint8Array<ArrayBuffer>[] = [];
        for (let c = 0; c < chCount; c++) {
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 1024;
          splitter.connect(analyser, c);
          analysers.push(analyser);
          floatBufs.push(new Float32Array(analyser.fftSize));
          byteBufs.push(new Uint8Array(analyser.fftSize));
        }
        this.fallbackAnalysers = analysers;

        startDisplayLoop(() => {
          let peak = 0;
          let maxRms = 0;
          for (let c = 0; c < analysers.length; c++) {
            const analyser = analysers[c];
            const fBuf = floatBufs[c];
            const bBuf = byteBufs[c];
            if (!analyser || !fBuf || !bBuf) continue;
            let sumSq = 0;
            if (typeof analyser.getFloatTimeDomainData === "function") {
              analyser.getFloatTimeDomainData(fBuf);
              for (let i = 0; i < fBuf.length; i++) {
                const s = fBuf[i] ?? 0;
                const abs = Math.abs(s);
                if (abs > peak) peak = abs;
                sumSq += s * s;
              }
            } else {
              analyser.getByteTimeDomainData(bBuf);
              for (let i = 0; i < bBuf.length; i++) {
                const centered = ((bBuf[i] ?? 128) - 128) / 128;
                const abs = Math.abs(centered);
                if (abs > peak) peak = abs;
                sumSq += centered * centered;
              }
            }
            const rms = Math.sqrt(sumSq / fBuf.length);
            if (rms > maxRms) maxRms = rms;
          }
          this.recordMeterSample(peak, maxRms);
        });
      };

      if (
        typeof AudioWorkletNode !== "undefined" &&
        ctx.audioWorklet &&
        typeof ctx.audioWorklet.addModule === "function"
      ) {
        const url = URL.createObjectURL(
          new Blob([METER_WORKLET_SRC], { type: "application/javascript" })
        );
        void ctx.audioWorklet
          .addModule(url)
          .finally(() => URL.revokeObjectURL(url))
          .then(() => {
            if (gen !== this.meterGen || this.meterCtx !== ctx) return;
            const worklet = new AudioWorkletNode(ctx, "jamsync-input-meter", {
              numberOfInputs: 1,
              numberOfOutputs: 1,
              channelCountMode: "max",
              channelInterpretation: "discrete",
            });
            worklet.port.onmessage = (
              e: MessageEvent<{ peak: number; rms: number }>
            ) => {
              if (gen !== this.meterGen) return;
              this.recordMeterSample(e.data.peak, e.data.rms);
            };
            const sink = ctx.createGain();
            sink.gain.value = 0;
            source.connect(worklet);
            worklet.connect(sink);
            sink.connect(ctx.destination);
            this.meterWorklet = worklet;
            this.meterSink = sink;
            startDisplayLoop();
          })
          .catch(() => {
            startSplitterFallback();
          });
      } else {
        startSplitterFallback();
      }
    } catch {
      // Meter is optional; recording still works without Web Audio metering
    }
  }

  private stopInputMeter(): void {
    this.meterGen += 1;
    if (this.meterRafId) {
      cancelAnimationFrame(this.meterRafId);
      this.meterRafId = 0;
    }
    if (this.meterWorklet) {
      this.meterWorklet.port.onmessage = null;
      try {
        this.meterWorklet.disconnect();
      } catch {
        // ignore
      }
      this.meterWorklet.port.close();
      this.meterWorklet = null;
    }
    try {
      this.meterSink?.disconnect();
    } catch {
      // ignore
    }
    this.meterSink = null;
    try {
      this.meterSplitter?.disconnect();
    } catch {
      // ignore
    }
    this.meterSplitter = null;
    for (const analyser of this.fallbackAnalysers) {
      try {
        analyser.disconnect();
      } catch {
        // ignore
      }
    }
    this.fallbackAnalysers = [];
    try {
      this.meterSource?.disconnect();
    } catch {
      // ignore
    }
    this.meterSource = null;
    if (this.meterCtx) {
      void this.meterCtx.close().catch(() => undefined);
      this.meterCtx = null;
    }
    this.pendingPeak = 0;
    this.pendingRms = 0;
    this.hasPendingSample = false;
    this.lastDisplayPeak = 0;
    this.lastDisplayRms = 0;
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
        (rawCtx.baseLatency ?? 0.01) +
        (rawCtx.outputLatency ?? 0.015) +
        externalBridge.getExtraLatencySec();

      const finalMime =
        recorder.mimeType || this.activeMimeType || "audio/webm;codecs=opus";
      const blob = new Blob(this.chunks, { type: finalMime });
      this.chunks = [];

      const resolve = this.stopResolver;
      this.stopResolver = null;
      this.mediaRecorder = null;

      const peakAmplitude = Number(
        Math.min(2, this.recordingTakePeak).toFixed(3)
      );
      const clipped = this.recordingTakePeak >= CLIP_PEAK_THRESHOLD;
      this.trackingTakePeak = false;
      this.recordingTakePeak = 0;

      if (blob.size === 0) {
        resolve?.(null);
      } else {
        resolve?.({
          blob,
          mimeType: finalMime,
          durationSec,
          latencyCompensationSec,
          peakAmplitude,
          clipped,
        });
      }
    };

    this.recordingTakePeak = 0;
    this.trackingTakePeak = true;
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
        this.meterWorklet?.port.postMessage("flush");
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
    this.trackingTakePeak = false;
    this.recordingTakePeak = 0;
    this.releaseStream();
  }

  /** Release the count-in lease only. */
  releaseStream(): void {
    const r = this.legacyRelease;
    this.legacyRelease = null;
    r?.();
  }

  private closeStream(): void {
    this.openGen += 1;
    this.stopInputMeter();
    this.openConfigKey = "";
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
