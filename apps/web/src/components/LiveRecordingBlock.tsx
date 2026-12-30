import { useEffect, useRef } from "react";
import {
  BEATS_PER_BAR,
  secondsToBeats,
  totalLoopBeats,
  type FreeJamSegmentBars,
  type SubtrackType,
} from "@jamsync/shared";
import { Radio } from "lucide-react";
import { audioEngine } from "../audio/engine";
import { useLocalStore } from "../store/useLocalStore";

export interface LiveRecordingOverlayInfo {
  subtrackId: string;
  startBeat: number;
  sessionStartBeat: number;
  currentBeat: number;
  segmentBars: FreeJamSegmentBars;
  isLocal: boolean;
  recorderName: string;
  inputLevel: number;
}

interface LiveRecordingBlockProps {
  info: LiveRecordingOverlayInfo;
  subtrackType: SubtrackType;
  color: string;
  loopBars: number;
  bpm: number;
}

interface LiveSample {
  beatOffset: number;
  level: number;
  noteCount: number;
}

/**
 * 60fps real-time growing recording block shown on an actively recording
 * FreeJam subtrack lane (both locally and for remote collaborators via
 * ephemeral Awareness). Grows directly via rAF DOM mutations so there are
 * zero per-frame React re-renders.
 */
export function LiveRecordingBlock({
  info,
  subtrackType,
  color,
  loopBars,
  bpm,
}: LiveRecordingBlockProps) {
  const blockRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const barLabelRef = useRef<HTMLSpanElement | null>(null);

  // Track latest remote heartbeat for smooth client-side extrapolation between
  // Awareness packets (~150ms).
  const remoteAnchorRef = useRef({
    beat: info.currentBeat,
    atMs: performance.now(),
    level: info.inputLevel,
  });
  const samplesRef = useRef<LiveSample[]>([]);
  const lastSampleBeatRef = useRef<number>(-1);

  useEffect(() => {
    remoteAnchorRef.current.level = info.inputLevel;
  }, [info.inputLevel]);

  useEffect(() => {
    remoteAnchorRef.current.beat = info.currentBeat;
    remoteAnchorRef.current.atMs = performance.now();
  }, [info.currentBeat, info.startBeat, info.subtrackId]);

  // Reset live canvas sample strip whenever a new segment starts.
  useEffect(() => {
    samplesRef.current = [];
    lastSampleBeatRef.current = -1;
  }, [info.startBeat, info.subtrackId]);

  useEffect(() => {
    const totalBeats = totalLoopBeats(loopBars);
    const maxSegBeats =
      info.segmentBars === "unbounded"
        ? totalBeats - info.startBeat
        : info.segmentBars * BEATS_PER_BAR + 0.5;
    let frameId = 0;

    const tick = () => {
      const nowMs = performance.now();
      let liveBeat: number;
      let level: number;
      let activeNoteCount = 0;

      if (info.isLocal) {
        liveBeat = audioEngine.getCurrentBeat();
        const st = useLocalStore.getState();
        level = st.recordingInputLevel;
        activeNoteCount = st.activeMidiNotes.length;
      } else {
        const anchor = remoteAnchorRef.current;
        const elapsedSec = Math.max(0, Math.min(1.5, (nowMs - anchor.atMs) / 1000));
        liveBeat = anchor.beat + secondsToBeats(elapsedSec, bpm);
        level = anchor.level;
      }

      const clampedEnd = Math.min(
        totalBeats,
        info.startBeat + Math.max(0.25, Math.min(maxSegBeats, liveBeat - info.startBeat))
      );
      const spanBeats = Math.max(0.25, clampedEnd - info.startBeat);

      const el = blockRef.current;
      if (el && totalBeats > 0) {
        const leftPct = (info.startBeat / totalBeats) * 100;
        const widthPct = Math.min(100 - leftPct, Math.max(1.2, (spanBeats / totalBeats) * 100));
        el.style.left = `${leftPct}%`;
        el.style.width = `${widthPct}%`;
      }

      if (barLabelRef.current) {
        const startBar = Math.floor(info.startBeat / BEATS_PER_BAR) + 1;
        const endBar = Math.max(startBar, Math.ceil(clampedEnd / BEATS_PER_BAR));
        const range = startBar === endBar ? `Bar ${startBar}` : `Bars ${startBar}–${endBar}`;
        barLabelRef.current.textContent = info.isLocal
          ? `REC · ${range}`
          : `LIVE · ${info.recorderName} · ${range}`;
      }

      // Append a visual sample every ~0.08 beats so the growing waveform / MIDI
      // trail looks responsive and fills the active segment smoothly.
      const offset = Math.max(0, clampedEnd - info.startBeat);
      if (offset - lastSampleBeatRef.current >= 0.08 || samplesRef.current.length === 0) {
        lastSampleBeatRef.current = offset;
        const effectiveLevel =
          subtrackType === "midi" && info.isLocal
            ? activeNoteCount > 0
              ? Math.min(1, 0.35 + activeNoteCount * 0.18)
              : 0.06
            : Math.min(1, Math.max(0.06, level));
        samplesRef.current.push({
          beatOffset: offset,
          level: effectiveLevel,
          noteCount: activeNoteCount,
        });
        if (samplesRef.current.length > 600) {
          samplesRef.current.shift();
        }
      }

      const canvas = canvasRef.current;
      if (canvas) {
        const rect = canvas.getBoundingClientRect();
        if (rect.width > 2 && rect.height > 2) {
          const dpr = window.devicePixelRatio || 1;
          const w = Math.floor(rect.width);
          const h = Math.floor(rect.height);
          const targetW = Math.floor(w * dpr);
          const targetH = Math.floor(h * dpr);
          if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
          }
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.save();
            ctx.scale(dpr, dpr);
            ctx.clearRect(0, 0, w, h);

            const midY = h / 2;
            ctx.strokeStyle = `${color}44`;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, midY);
            ctx.lineTo(w, midY);
            ctx.stroke();

            const samples = samplesRef.current;
            if (samples.length > 0) {
              ctx.fillStyle = info.isLocal ? "#fb7185" : color;
              ctx.globalAlpha = 0.85;
              const barW = Math.max(1.5, Math.min(4, w / Math.max(8, samples.length)));
              for (let i = 0; i < samples.length; i++) {
                const s = samples[i]!;
                const x = (s.beatOffset / Math.max(0.25, spanBeats)) * (w - barW);
                const halfH = Math.max(1.5, s.level * (h * 0.42));
                ctx.fillRect(x, midY - halfH, barW, halfH * 2);
              }
            }
            ctx.restore();
          }
        }
      }

      frameId = requestAnimationFrame(tick);
    };

    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [
    bpm,
    color,
    info.isLocal,
    info.recorderName,
    info.segmentBars,
    info.startBeat,
    loopBars,
    subtrackType,
  ]);

  const initialLeftPct = (info.startBeat / Math.max(1, totalLoopBeats(loopBars))) * 100;

  return (
    <div
      ref={blockRef}
      data-testid="live-recording-block"
      data-owner={info.isLocal ? "local" : "remote"}
      data-start-beat={info.startBeat}
      style={{
        left: `${initialLeftPct}%`,
        width: "2%",
        borderColor: info.isLocal ? "#fb7185" : color,
        backgroundColor: info.isLocal ? "rgba(244, 63, 94, 0.16)" : `${color}1c`,
      }}
      className="pointer-events-none absolute top-1 bottom-1 z-15 rounded-md border border-dashed overflow-hidden shadow-[0_0_14px_rgba(244,63,94,0.22)]"
    >
      <div
        style={{
          backgroundColor: info.isLocal ? "rgba(244, 63, 94, 0.28)" : `${color}30`,
        }}
        className="h-5 px-1.5 flex items-center justify-between gap-1 text-[10px] font-semibold text-zinc-100 whitespace-nowrap overflow-hidden"
      >
        <span className="inline-flex items-center gap-1 min-w-0 truncate">
          <Radio className="h-2.5 w-2.5 text-rose-400 animate-pulse shrink-0" />
          <span ref={barLabelRef} className="truncate">
            {info.isLocal ? "REC" : `LIVE · ${info.recorderName}`}
          </span>
        </span>
        {info.isLocal && (
          <span className="text-[9px] font-mono text-rose-200/90 shrink-0">
            {info.segmentBars === "unbounded" ? "On Stop" : `${info.segmentBars}b feed`}
          </span>
        )}
      </div>
      <div className="relative w-full h-[calc(100%-20px)]">
        <canvas ref={canvasRef} className="w-full h-full block" />
      </div>
    </div>
  );
}
