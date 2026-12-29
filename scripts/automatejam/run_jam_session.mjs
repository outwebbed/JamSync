import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (typeof WebSocket !== "function") {
  console.error(
    "Error: Global WebSocket is required (Node.js 22+, or Node 20 with NODE_OPTIONS=--experimental-websocket)."
  );
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {
    wavDir: path.join(os.tmpdir(), "jamsync-automatejam"),
    uploadsDir: path.join(process.cwd(), "data", "uploads"),
    baseUrl: "http://localhost:5173",
    bpm: 100,
    bars: 8,
    port1: 9222,
    port2: 9223,
    room: `automatejam-${Date.now().toString(36).slice(-4)}`,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--wav-dir" && v) { opts.wavDir = v; i++; }
    else if (k === "--uploads-dir" && v) { opts.uploadsDir = v; i++; }
    else if (k === "--base-url" && v) { opts.baseUrl = v.replace(/\/+$/, ""); i++; }
    else if (k === "--bpm" && v) { opts.bpm = Number(v); i++; }
    else if (k === "--bars" && v) { opts.bars = Number(v); i++; }
    else if (k === "--port1" && v) { opts.port1 = Number(v); i++; }
    else if (k === "--port2" && v) { opts.port2 = Number(v); i++; }
    else if (k === "--room" && v) { opts.room = v; i++; }
  }
  if (!Number.isFinite(opts.bpm) || opts.bpm < 60 || opts.bpm > 180) {
    throw new Error(`Invalid --bpm "${opts.bpm}". Expected 60..180.`);
  }
  if (!Number.isInteger(opts.bars) || ![2, 4, 8].includes(opts.bars)) {
    throw new Error(`Invalid --bars "${opts.bars}". Expected 2, 4, or 8.`);
  }
  return opts;
}

const OPTS = parseArgs(process.argv);
const LOOP_BEATS = OPTS.bars * 4;
const HALF_BEATS = LOOP_BEATS / 2;
const APP_URL = `${OPTS.baseUrl}/?room=${encodeURIComponent(OPTS.room)}&debug=1`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDPClient {
  constructor(name, wsUrl) {
    this.name = name;
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    this.requestUrls = new Map();
    this.wsUrls = new Map();
    this.telemetry = {
      exceptions: [],
      consoleErrors: [],
      consoleWarnings: [],
      networkFailures: [],
      httpErrors: [],
      webSocketEvents: [],
    };
  }

  rejectAllPending(reason) {
    if (this.pending.size === 0) return;
    const err = reason instanceof Error ? reason : new Error(String(reason));
    for (const { reject } of this.pending.values()) {
      reject(err);
    }
    this.pending.clear();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error(`${this.name} CDP WebSocket failed to connect`));
    });
    this.ws.onclose = (ev) => {
      this.rejectAllPending(
        `${this.name} CDP connection closed (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ""})`
      );
    };
    this.ws.onerror = () => {
      this.rejectAllPending(`${this.name} CDP connection error`);
    };
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${this.name} CDP error: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        if (msg.method === "Page.javascriptDialogOpening") {
          void this.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
        } else if (msg.method === "Runtime.exceptionThrown") {
          const d = msg.params?.exceptionDetails;
          this.telemetry.exceptions.push({
            text: d?.text,
            description: d?.exception?.description,
            url: d?.url,
            line: d?.lineNumber,
          });
        } else if (msg.method === "Runtime.consoleAPICalled") {
          const type = msg.params?.type;
          const text = (msg.params?.args ?? [])
            .map((a) => a.value ?? a.description ?? "")
            .join(" ");
          if (type === "error") this.telemetry.consoleErrors.push(text);
          else if (type === "warning") this.telemetry.consoleWarnings.push(text);
        } else if (msg.method === "Network.requestWillBeSent") {
          const reqId = msg.params?.requestId;
          const reqUrl = msg.params?.request?.url;
          if (reqId && reqUrl) this.requestUrls.set(reqId, reqUrl);
        } else if (msg.method === "Network.responseReceived") {
          const reqId = msg.params?.requestId;
          const resp = msg.params?.response;
          if (resp && resp.status >= 400) {
            this.telemetry.httpErrors.push({
              requestId: reqId ?? null,
              url: resp.url ?? (reqId ? this.requestUrls.get(reqId) ?? null : null),
              status: resp.status,
              statusText: resp.statusText ?? "",
              type: msg.params?.type,
            });
          }
        } else if (msg.method === "Network.loadingFinished") {
          if (msg.params?.requestId) this.requestUrls.delete(msg.params.requestId);
        } else if (msg.method === "Network.loadingFailed") {
          const reqId = msg.params?.requestId;
          const url = reqId ? this.requestUrls.get(reqId) ?? null : null;
          if (reqId) this.requestUrls.delete(reqId);
          this.telemetry.networkFailures.push({
            requestId: reqId ?? null,
            url,
            type: msg.params?.type,
            errorText: msg.params?.errorText,
            canceled: msg.params?.canceled,
          });
        } else if (msg.method === "Network.webSocketCreated") {
          const reqId = msg.params?.requestId;
          const wsUrl = msg.params?.url;
          if (reqId && wsUrl) this.wsUrls.set(reqId, wsUrl);
        } else if (msg.method === "Network.webSocketFrameError") {
          const reqId = msg.params?.requestId;
          this.telemetry.webSocketEvents.push({
            type: "frameError",
            requestId: reqId ?? null,
            url: reqId ? this.wsUrls.get(reqId) ?? null : null,
            errorMessage: msg.params?.errorMessage ?? "",
          });
        } else if (msg.method === "Network.webSocketClosed") {
          const reqId = msg.params?.requestId;
          const url = reqId ? this.wsUrls.get(reqId) ?? null : null;
          if (reqId) this.wsUrls.delete(reqId);
          this.telemetry.webSocketEvents.push({
            type: "closed",
            requestId: reqId ?? null,
            url,
          });
        }
        const handlers = this.events.get(msg.method);
        if (handlers) handlers.forEach((fn) => fn(msg.params));
      }
    };
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("Network.enable");
  }

  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`${this.name} CDP socket is not open`));
    }
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async eval(expression, awaitPromise = true) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `[${this.name}] JS exception: ${res.exceptionDetails.text} ${JSON.stringify(
          res.exceptionDetails.exception?.description ?? ""
        )}`
      );
    }
    return res.result?.value;
  }

  close() {
    this.rejectAllPending(`${this.name} CDP client closed`);
    try { this.ws?.close(); } catch {}
  }
}

async function connectToChrome(name, port) {
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const page =
    targets.find((t) => t.type === "page" && !t.url.startsWith("chrome://")) ??
    targets.find((t) => t.type === "page") ??
    targets[0];
  if (!page?.webSocketDebuggerUrl) {
    throw new Error(`No page target found on CDP port ${port}`);
  }
  const client = new CDPClient(name, page.webSocketDebuggerUrl);
  await client.connect();
  return client;
}

const PRELOAD_SCRIPT = `
(() => {
  if (window.__jamTestInstalled) return;
  window.__jamTestInstalled = true;

  const KEYBOARD_NOTE_TO_KEY = {
    "C4": "a", "C#4": "w", "D4": "s", "D#4": "e",
    "E4": "d", "F4": "f", "F#4": "t", "G4": "g",
    "G#4": "y", "A4": "h", "A#4": "u", "B4": "j", "C5": "k"
  };
  const NOTE_INDEX = { C: 0, "C#": 1, D: 2, "D#": 3, E: 4, F: 5, "F#": 6, G: 7, "G#": 8, A: 9, "A#": 10, B: 11 };
  function noteToMidi(note) {
    const m = /^([A-G]#?)(-?\\d+)$/.exec(note);
    if (!m) return 60;
    return (Number(m[2]) + 1) * 12 + (NOTE_INDEX[m[1]] ?? 0);
  }

  const OrigAC = window.AudioContext || window.webkitAudioContext;
  const capturedContexts = [];
  let activeToneCtx = null;

  if (OrigAC && OrigAC.prototype) {
    const origResume = OrigAC.prototype.resume;
    OrigAC.prototype.resume = function(...args) {
      if (!activeToneCtx || activeToneCtx.state === "closed") activeToneCtx = this;
      return origResume.apply(this, args);
    };
  }

  function WrappedAudioContext(...args) {
    const ctx = new OrigAC(...args);
    capturedContexts.push(ctx);
    return ctx;
  }
  WrappedAudioContext.prototype = OrigAC.prototype;
  Object.setPrototypeOf(WrappedAudioContext, OrigAC);
  window.AudioContext = WrappedAudioContext;
  if (window.webkitAudioContext) window.webkitAudioContext = WrappedAudioContext;

  function getToneCtx() {
    if (activeToneCtx && activeToneCtx.state !== "closed") return activeToneCtx;
    const running = [...capturedContexts].reverse().find((c) => c.state === "running");
    if (running) return running;
    return [...capturedContexts].reverse().find((c) => c.state !== "closed") || null;
  }

  const midiInput = {
    id: "jamsync-ai-kbd-1",
    name: "JamSync AI Keyboard",
    manufacturer: "JamSync AutomateJam",
    state: "connected",
    connection: "open",
    type: "input",
    onmidimessage: null,
  };
  const midiInputsMap = new Map([[midiInput.id, midiInput]]);
  navigator.requestMIDIAccess = async () => ({
    inputs: midiInputsMap,
    outputs: new Map(),
    sysexEnabled: false,
    onstatechange: null,
  });

  let micDest = null;
  let keepAliveOsc = null;
  let activeMicSources = [];
  let loadedDrumBuffer = null;
  let scheduledDrumEventId = null;

  function ensureMicDest() {
    const ctx = getToneCtx();
    if (!ctx) throw new Error("Tone AudioContext not initialized yet");
    if (!micDest || micDest.context !== ctx) {
      micDest = ctx.createMediaStreamDestination();
      keepAliveOsc = ctx.createOscillator();
      const tinyGain = ctx.createGain();
      tinyGain.gain.value = 0.00001;
      keepAliveOsc.connect(tinyGain);
      tinyGain.connect(micDest);
      keepAliveOsc.start();
    }
    return { ctx, dest: micDest };
  }

  if (navigator.mediaDevices) {
    const fakeGetUserMedia = async () => {
      const { dest } = ensureMicDest();
      return new MediaStream(dest.stream.getAudioTracks().map((t) => t.clone()));
    };
    try {
      navigator.mediaDevices.getUserMedia = fakeGetUserMedia;
    } catch {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        value: fakeGetUserMedia,
        configurable: true,
      });
    }
  }

  function stopDrums() {
    if (scheduledDrumEventId !== null && window.__jamsyncEngine) {
      try { window.__jamsyncEngine.clearEvent(scheduledDrumEventId); } catch {}
      scheduledDrumEventId = null;
    }
    for (const src of activeMicSources) {
      try { src.stop(); src.disconnect(); } catch {}
    }
    activeMicSources = [];
  }

  async function armDrumWav(base64Wav, startBeat = 0) {
    stopDrums();
    const { ctx, dest } = ensureMicDest();
    if (ctx.state !== "running") await ctx.resume();

    const binStr = atob(base64Wav);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    loadedDrumBuffer = await ctx.decodeAudioData(bytes.buffer.slice(0));

    const engine = window.__jamsyncEngine;
    if (!engine) throw new Error("__jamsyncEngine not available (add ?debug=1)");

    const compSec = (ctx.baseLatency ?? 0) + (ctx.outputLatency ?? 0);
    const LOOPBACK_FIFO_SEC = 0.0227;

    scheduledDrumEventId = engine.scheduleOnceAtBeat(startBeat, (time) => {
      scheduledDrumEventId = null;
      const micSrc = ctx.createBufferSource();
      micSrc.buffer = loadedDrumBuffer;
      micSrc.connect(dest);
      micSrc.start(Math.max(ctx.currentTime, time + compSec - LOOPBACK_FIFO_SEC));
      activeMicSources.push(micSrc);

      const monSrc = ctx.createBufferSource();
      monSrc.buffer = loadedDrumBuffer;
      const monGain = ctx.createGain();
      monGain.gain.value = 0.72;
      monSrc.connect(monGain);
      monGain.connect(ctx.destination);
      monSrc.start(time);
      activeMicSources.push(monSrc);
    });

    return { sampleRate: ctx.sampleRate, duration: loadedDrumBuffer.duration, compSec };
  }

  function sendNoteOn(note, vel = 0.8) {
    const key = KEYBOARD_NOTE_TO_KEY[note];
    if (key) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    } else if (midiInput.onmidimessage) {
      const midi = noteToMidi(note);
      const vByte = Math.max(1, Math.min(127, Math.round(vel * 127)));
      midiInput.onmidimessage({ data: new Uint8Array([0x90, midi, vByte]) });
    }
  }

  function sendNoteOff(note) {
    const key = KEYBOARD_NOTE_TO_KEY[note];
    if (key) {
      window.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
    } else if (midiInput.onmidimessage) {
      const midi = noteToMidi(note);
      midiInput.onmidimessage({ data: new Uint8Array([0x80, midi, 0]) });
    }
  }

  function performMidiPart(events, startBeat, endBeat) {
    return new Promise((resolve, reject) => {
      const engine = window.__jamsyncEngine;
      if (!engine) return reject(new Error("__jamsyncEngine unavailable"));

      const actions = [];
      for (const ev of events) {
        const onBeat = ev.beat;
        const offBeat = Math.min(endBeat - 0.04, ev.beat + ev.dur);
        actions.push({ beat: onBeat, type: "on", note: ev.note, vel: ev.vel ?? 0.8 });
        actions.push({ beat: offBeat, type: "off", note: ev.note });
      }
      actions.sort((a, b) => (a.beat !== b.beat ? a.beat - b.beat : a.type === "off" ? -1 : 1));

      let idx = 0;
      let started = false;
      let hasWrapped = false;
      const held = new Set();
      let lastBeat = -1;
      const loopLen = engine.getLoopBars() * 4;
      const startedAt = performance.now();

      function cleanup() {
        for (const n of held) sendNoteOff(n);
        held.clear();
      }

      function tick() {
        if (performance.now() - startedAt > 50000) {
          cleanup();
          return reject(new Error("performMidiPart timed out"));
        }

        const isRec = Array.from(document.querySelectorAll("button")).some((b) =>
          b.textContent?.includes("Stop Rec")
        );
        const beat = engine.getCurrentBeat();

        if (!started) {
          if (isRec && beat >= startBeat - 0.05 && beat < startBeat + 1.5) {
            started = true;
            lastBeat = beat;
          } else {
            return setTimeout(tick, 4);
          }
        }

        if (!hasWrapped && lastBeat > loopLen - 2 && beat < 2) {
          hasWrapped = true;
        }
        const effectiveBeat = hasWrapped ? loopLen + beat : beat;
        lastBeat = beat;

        while (idx < actions.length && effectiveBeat >= actions[idx].beat - 0.005) {
          const act = actions[idx++];
          if (act.type === "on") {
            sendNoteOn(act.note, act.vel);
            held.add(act.note);
          } else {
            sendNoteOff(act.note);
            held.delete(act.note);
          }
        }

        const done =
          (endBeat >= loopLen && hasWrapped && beat >= 0.45) ||
          (endBeat < loopLen && effectiveBeat >= endBeat + 0.06);

        if (done) {
          cleanup();
          return resolve({ played: events.length, endBeat: beat });
        }
        setTimeout(tick, 4);
      }

      tick();
    });
  }

  window.__jamTest = { armDrumWav, stopDrums, performMidiPart };
})();
`;

function sliceEvents(events, startBeat, endBeat) {
  return events
    .filter((ev) => ev.beat >= startBeat && ev.beat < endBeat)
    .map((ev) => ({ ...ev, dur: Math.min(ev.dur, endBeat - ev.beat - 0.05) }));
}

function shiftEvents(events, fromStart, toStart, duration) {
  return events
    .filter((ev) => ev.beat >= fromStart && ev.beat < fromStart + duration)
    .map((ev) => ({
      ...ev,
      beat: toStart + (ev.beat - fromStart),
      dur: Math.min(ev.dur, fromStart + duration - ev.beat - 0.05),
    }));
}

// Musical arrangement ("Midnight Pulse" — Am7 -> Fmaj7 -> Cmaj7 -> G6)
function buildMayaChords() {
  const chords = [
    { start: 0, notes: ["C4", "E4", "G4", "A4"], lift: ["C4", "E4", "A4"] },
    { start: 8, notes: ["C4", "E4", "F4", "A4"], lift: ["C4", "F4", "A4"] },
    { start: 16, notes: ["C4", "E4", "G4", "B4"], lift: ["E4", "G4", "B4"] },
    { start: 24, notes: ["D4", "G4", "B4"], lift: ["D4", "E4", "G4", "B4"] },
  ];
  const out = [];
  for (const ch of chords) {
    const pattern = [
      { off: 0.0, dur: 1.3, vel: 0.62, n: ch.notes },
      { off: 1.5, dur: 0.9, vel: 0.54, n: ch.notes },
      { off: 3.0, dur: 0.75, vel: 0.56, n: ch.notes },
      { off: 4.0, dur: 1.3, vel: 0.60, n: ch.notes },
      { off: 5.5, dur: 1.2, vel: 0.54, n: ch.lift },
      { off: 7.0, dur: 0.75, vel: 0.58, n: ch.notes },
    ];
    for (const p of pattern) {
      for (const note of p.n) out.push({ note, beat: ch.start + p.off, dur: p.dur, vel: p.vel });
    }
  }
  return sliceEvents(out, 0, LOOP_BEATS);
}

function buildMayaBass() {
  const full = [
    { note: "A2", beat: 0.0, dur: 1.45, vel: 0.92 }, { note: "A2", beat: 2.0, dur: 0.42, vel: 0.85 },
    { note: "C3", beat: 2.5, dur: 0.85, vel: 0.88 }, { note: "G2", beat: 3.5, dur: 0.42, vel: 0.82 },
    { note: "A2", beat: 4.0, dur: 1.45, vel: 0.92 }, { note: "A2", beat: 6.0, dur: 0.42, vel: 0.85 },
    { note: "E3", beat: 6.5, dur: 0.85, vel: 0.88 }, { note: "G2", beat: 7.5, dur: 0.42, vel: 0.82 },
    { note: "F2", beat: 8.0, dur: 1.45, vel: 0.92 }, { note: "F2", beat: 10.0, dur: 0.42, vel: 0.85 },
    { note: "A2", beat: 10.5, dur: 0.85, vel: 0.88 }, { note: "G2", beat: 11.5, dur: 0.42, vel: 0.82 },
    { note: "F2", beat: 12.0, dur: 1.45, vel: 0.92 }, { note: "F2", beat: 14.0, dur: 0.42, vel: 0.85 },
    { note: "C3", beat: 14.5, dur: 0.85, vel: 0.88 }, { note: "B2", beat: 15.5, dur: 0.42, vel: 0.84 },
    { note: "C3", beat: 16.0, dur: 1.45, vel: 0.94 }, { note: "C3", beat: 18.0, dur: 0.42, vel: 0.86 },
    { note: "E3", beat: 18.5, dur: 0.85, vel: 0.88 }, { note: "G2", beat: 19.5, dur: 0.42, vel: 0.82 },
    { note: "C3", beat: 20.0, dur: 1.45, vel: 0.94 }, { note: "C3", beat: 22.0, dur: 0.42, vel: 0.86 },
    { note: "G3", beat: 22.5, dur: 0.85, vel: 0.88 }, { note: "E3", beat: 23.5, dur: 0.42, vel: 0.84 },
    { note: "G2", beat: 24.0, dur: 1.45, vel: 0.92 }, { note: "G2", beat: 26.0, dur: 0.42, vel: 0.85 },
    { note: "B2", beat: 26.5, dur: 0.85, vel: 0.88 }, { note: "D3", beat: 27.5, dur: 0.42, vel: 0.84 },
    { note: "G2", beat: 28.0, dur: 1.45, vel: 0.92 }, { note: "G2", beat: 30.0, dur: 0.42, vel: 0.86 },
    { note: "B2", beat: 30.5, dur: 0.42, vel: 0.86 }, { note: "D3", beat: 31.0, dur: 0.42, vel: 0.88 },
    { note: "E3", beat: 31.5, dur: 0.40, vel: 0.90 },
  ];
  return sliceEvents(full, 0, LOOP_BEATS);
}

function buildMayaChorusBells() {
  const layers = [
    { beat: 16.0, dur: 3.6, vel: 0.44, notes: ["G4", "B4", "E5"] },
    { beat: 20.0, dur: 1.8, vel: 0.46, notes: ["G4", "C5", "E5"] },
    { beat: 22.0, dur: 1.8, vel: 0.46, notes: ["G4", "B4", "D5"] },
    { beat: 24.0, dur: 3.6, vel: 0.44, notes: ["G4", "B4", "D5"] },
    { beat: 28.0, dur: 1.8, vel: 0.46, notes: ["G4", "B4", "E5"] },
    { beat: 30.0, dur: 1.75, vel: 0.46, notes: ["G4", "B4", "D5"] },
  ];
  const out = [];
  for (const l of layers) for (const note of l.notes) out.push({ note, beat: l.beat, dur: l.dur, vel: l.vel });
  return shiftEvents(out, 16, HALF_BEATS, HALF_BEATS);
}

function buildLeoVerseArp() {
  const seq = [
    "A4", "C5", "E4", "G4", "A4", "C5", "G4", "E4",
    "A4", "C5", "E4", "G4", "B4", "A4", "G4", "E4",
    "F4", "A4", "C5", "E4", "F4", "A4", "E4", "C4",
    "F4", "A4", "C5", "A4", "G4", "E4", "F4", "G4",
  ];
  const full = seq.map((note, i) => ({ note, beat: i * 0.5, dur: 0.34, vel: i % 2 === 0 ? 0.54 : 0.44 }));
  return sliceEvents(full, 0, HALF_BEATS);
}

function buildLeoLeadMelody() {
  const full = [
    { note: "E5", beat: 0.0, dur: 0.78, vel: 0.86 }, { note: "G5", beat: 1.0, dur: 0.44, vel: 0.88 },
    { note: "E5", beat: 1.5, dur: 0.90, vel: 0.86 }, { note: "D5", beat: 2.5, dur: 0.44, vel: 0.82 },
    { note: "C5", beat: 3.0, dur: 0.78, vel: 0.84 }, { note: "A4", beat: 4.0, dur: 1.35, vel: 0.84 },
    { note: "C5", beat: 5.5, dur: 0.44, vel: 0.82 }, { note: "D5", beat: 6.0, dur: 0.78, vel: 0.86 },
    { note: "C5", beat: 7.0, dur: 0.78, vel: 0.82 }, { note: "A4", beat: 8.0, dur: 0.78, vel: 0.84 },
    { note: "C5", beat: 9.0, dur: 0.44, vel: 0.86 }, { note: "E5", beat: 9.5, dur: 0.90, vel: 0.88 },
    { note: "D5", beat: 10.5, dur: 0.44, vel: 0.82 }, { note: "C5", beat: 11.0, dur: 0.78, vel: 0.84 },
    { note: "A4", beat: 12.0, dur: 1.25, vel: 0.84 }, { note: "G4", beat: 13.5, dur: 0.44, vel: 0.80 },
    { note: "A4", beat: 14.0, dur: 0.78, vel: 0.84 }, { note: "C5", beat: 15.0, dur: 0.78, vel: 0.88 },
    { note: "E5", beat: 16.0, dur: 0.90, vel: 0.92 }, { note: "G5", beat: 17.0, dur: 0.44, vel: 0.92 },
    { note: "E5", beat: 17.5, dur: 0.90, vel: 0.90 }, { note: "D5", beat: 18.5, dur: 0.44, vel: 0.86 },
    { note: "C5", beat: 19.0, dur: 0.78, vel: 0.86 }, { note: "E5", beat: 20.0, dur: 0.78, vel: 0.90 },
    { note: "G5", beat: 21.0, dur: 0.44, vel: 0.92 }, { note: "A5", beat: 21.5, dur: 0.92, vel: 0.95 },
    { note: "G5", beat: 22.5, dur: 0.44, vel: 0.90 }, { note: "E5", beat: 23.0, dur: 0.78, vel: 0.88 },
    { note: "D5", beat: 24.0, dur: 0.90, vel: 0.88 }, { note: "E5", beat: 25.0, dur: 0.44, vel: 0.88 },
    { note: "D5", beat: 25.5, dur: 0.90, vel: 0.86 }, { note: "B4", beat: 26.5, dur: 0.44, vel: 0.82 },
    { note: "G4", beat: 27.0, dur: 0.78, vel: 0.82 }, { note: "A4", beat: 28.0, dur: 0.78, vel: 0.84 },
    { note: "B4", beat: 29.0, dur: 0.44, vel: 0.86 }, { note: "D5", beat: 29.5, dur: 0.90, vel: 0.90 },
    { note: "C5", beat: 30.5, dur: 0.44, vel: 0.86 }, { note: "B4", beat: 31.0, dur: 0.75, vel: 0.86 },
  ];
  return sliceEvents(full, 0, LOOP_BEATS);
}

function buildLeoChorusHarmony() {
  const full = [
    { note: "C5", beat: 16.0, dur: 0.90, vel: 0.68 }, { note: "E5", beat: 17.0, dur: 0.44, vel: 0.68 },
    { note: "C5", beat: 17.5, dur: 0.90, vel: 0.66 }, { note: "B4", beat: 18.5, dur: 0.44, vel: 0.64 },
    { note: "G4", beat: 19.0, dur: 0.78, vel: 0.64 }, { note: "C5", beat: 20.0, dur: 0.78, vel: 0.66 },
    { note: "E5", beat: 21.0, dur: 0.44, vel: 0.68 }, { note: "E5", beat: 21.5, dur: 0.92, vel: 0.70 },
    { note: "E5", beat: 22.5, dur: 0.44, vel: 0.68 }, { note: "C5", beat: 23.0, dur: 0.78, vel: 0.66 },
    { note: "B4", beat: 24.0, dur: 0.90, vel: 0.66 }, { note: "C5", beat: 25.0, dur: 0.44, vel: 0.66 },
    { note: "B4", beat: 25.5, dur: 0.90, vel: 0.64 }, { note: "G4", beat: 26.5, dur: 0.44, vel: 0.62 },
    { note: "D4", beat: 27.0, dur: 0.78, vel: 0.62 }, { note: "E4", beat: 28.0, dur: 0.78, vel: 0.64 },
    { note: "G4", beat: 29.0, dur: 0.44, vel: 0.66 }, { note: "B4", beat: 29.5, dur: 0.90, vel: 0.68 },
    { note: "A4", beat: 30.5, dur: 0.44, vel: 0.66 }, { note: "G4", beat: 31.0, dur: 0.75, vel: 0.66 },
  ];
  return shiftEvents(full, 16, HALF_BEATS, HALF_BEATS);
}

function measureWavOnsetMs(wavPath, bpm) {
  if (!fs.existsSync(wavPath)) return null;
  const buf = fs.readFileSync(wavPath);
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF") return null;
  const sr = buf.readUInt32LE(24);
  const dataIdx = buf.indexOf(Buffer.from("data"));
  if (dataIdx < 0) return null;
  const dataOffset = dataIdx + 8;
  const sampleCount = Math.floor((buf.length - dataOffset) / 2);
  const beatSec = 60 / bpm;
  const results = {};
  for (const beatIdx of [0, 1, 2]) {
    const expSec = beatIdx * beatSec;
    const start = Math.max(0, Math.floor((expSec - 0.05) * sr));
    const end = Math.min(sampleCount, Math.floor((expSec + 0.12) * sr));
    let found = null;
    for (let i = start; i < end; i++) {
      const v = Math.abs(buf.readInt16LE(dataOffset + i * 2) / 32768);
      if (v >= 0.05) {
        found = Number(((i / sr - expSec) * 1000).toFixed(2));
        break;
      }
    }
    results[`beat${beatIdx + 1}_ms`] = found;
  }
  return { sampleRate: sr, durationSec: Number((sampleCount / sr).toFixed(4)), onsets: results };
}

async function setupUser(client, displayName, colorHex) {
  await client.send("Page.addScriptToEvaluateOnNewDocument", { source: PRELOAD_SCRIPT });
  await client.send("Page.navigate", { url: APP_URL });
  for (let i = 0; i < 40; i++) {
    if (await client.eval(`Boolean(document.querySelector('input[placeholder*="Mike"]'))`)) break;
    await sleep(250);
  }
  await client.eval(`(() => {
    const input = document.querySelector('input[placeholder*="Mike"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(displayName)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const swatch = document.querySelector('button[aria-label="Select color ${colorHex}"]');
    if (swatch) swatch.click();
    document.querySelector('form button[type="submit"]')?.click();
  })()`);
  for (let i = 0; i < 40; i++) {
    if ((await client.eval(`document.querySelectorAll('[data-testid="subtrack-lane"]').length`)) >= 2) break;
    await sleep(250);
  }
  // Ensure Continuous recording mode regardless of persisted profile preferences.
  await setRecordMode(client, "continuous");
  console.log(`[${displayName}] Joined room ${OPTS.room}`);
}

async function setRecordMode(client, mode) {
  await client.eval(`(() => {
    const btn = document.querySelector('[data-testid="mode-${mode}"]');
    if (btn && !btn.disabled) btn.click();
  })()`);
  await sleep(150);
}

async function setRoomBpmAndLoop(client, bpm, loopBars) {
  await client.eval(`(() => {
    const numInput = document.querySelector('input[type="number"]');
    if (numInput) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(numInput, String(${bpm}));
      numInput.dispatchEvent(new Event('input', { bubbles: true }));
      numInput.dispatchEvent(new Event('change', { bubbles: true }));
    }
    Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === '${loopBars}b')?.click();
  })()`);
  await sleep(400);
}

async function setMetronome(client, enabled) {
  await client.eval(`(() => {
    const btn =
      document.querySelector('[data-testid="metronome-toggle"]') ??
      document.querySelector('button[title*="metronome" i]');
    if (!btn) return;
    const isPressed = btn.hasAttribute('aria-pressed')
      ? btn.getAttribute('aria-pressed') === 'true'
      : btn.className.includes('amber');
    if (isPressed !== ${Boolean(enabled)}) btn.click();
  })()`);
}

async function clickStop(client) {
  await client.eval(`document.querySelector('button[title="Stop & return to 1.1"]')?.click()`);
  await sleep(200);
}

async function clickPlay(client) {
  await client.eval(`document.querySelector('button[title^="Play local transport"]')?.click()`);
}

async function clickRecord(client) {
  await client.eval(`(() => {
    const btn = Array.from(document.querySelectorAll('header button')).find((b) => {
      const t = b.textContent?.trim() ?? "";
      return t === "Record" || t === "Stop Rec" || t.startsWith("Armed") || t.startsWith("Count");
    });
    if (!btn) throw new Error("Record button not found");
    btn.click();
  })()`);
}

async function addSubtrack(client, type) {
  const title = type === "midi" ? "Add MIDI Synth Subtrack" : "Add Audio Subtrack";
  await client.eval(`(() => {
    const btn = document.querySelector('button[title="${title}"]');
    if (!btn) throw new Error("Add subtrack button not found: ${title}");
    btn.click();
  })()`);
  await sleep(300);
}

async function armOwnSubtrackByName(client, subtrackName) {
  await client.eval(`(() => {
    const lanes = Array.from(document.querySelectorAll('[data-testid="subtrack-lane"]'));
    for (const lane of lanes) {
      if (!(lane.textContent ?? "").includes(${JSON.stringify(subtrackName)})) continue;
      const armBtn = Array.from(lane.querySelectorAll('button')).find((b) => {
        const t = b.textContent?.trim();
        return t === "Arm" || t === "Armed";
      });
      if (!armBtn) continue;
      if (armBtn.textContent?.trim() === "Arm") armBtn.click();
      return true;
    }
    throw new Error("Owned subtrack not found: " + ${JSON.stringify(subtrackName)});
  })()`);
  await sleep(250);
}

async function getClipIds(client) {
  return client.eval(`Array.from(document.querySelectorAll('[data-clip-id]')).map((e) => e.getAttribute('data-clip-id'))`);
}

async function waitForNewClipId(client, prevIds, timeoutMs = 10000) {
  const prevSet = new Set(prevIds);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ids = await getClipIds(client);
    const added = ids.find((id) => !prevSet.has(id));
    if (added) return added;
    await sleep(120);
  }
  throw new Error(`[${client.name}] Timed out waiting for new clip`);
}

async function recordDrumAudioTrack(client, label, wavPath, subtrackName) {
  console.log(`\n=== [${client.name}] Recording AUDIO: ${label} (${subtrackName}) ===`);
  await clickStop(client);
  await armOwnSubtrackByName(client, subtrackName);
  const prevIds = await getClipIds(client);
  await client.eval(`window.__jamsyncEngine.ensureStarted()`);
  const wavB64 = fs.readFileSync(wavPath).toString("base64");
  const info = await client.eval(`window.__jamTest.armDrumWav(${JSON.stringify(wavB64)}, 0)`);
  console.log(`  Armed WAV (${info.duration.toFixed(2)}s @ ${info.sampleRate}Hz, comp=${(info.compSec * 1000).toFixed(1)}ms)`);

  await clickRecord(client);
  await client.eval(`new Promise((resolve, reject) => {
    const engine = window.__jamsyncEngine;
    const loopLen = engine.getLoopBars() * 4;
    let sawHighBeat = false;
    const t0 = performance.now();
    const tick = () => {
      if (performance.now() - t0 > 40000) return reject(new Error("Audio record timeout"));
      const b = engine.getCurrentBeat();
      if (b > loopLen - 3) sawHighBeat = true;
      if (sawHighBeat && b >= 0.45 && b < 2.5) return resolve(b);
      setTimeout(tick, 25);
    };
    tick();
  })`);

  await clickRecord(client);
  await client.eval(`window.__jamTest.stopDrums()`);
  await clickStop(client);
  const newId = await waitForNewClipId(client, prevIds);
  console.log(`  Committed audio clip: ${newId}`);
  return newId;
}

async function recordMidiFromStart(client, label, subtrackName, notes, durationBeats) {
  console.log(`\n=== [${client.name}] Recording MIDI (0 -> ${durationBeats}b): ${label} (${subtrackName}) ===`);
  await clickStop(client);
  await armOwnSubtrackByName(client, subtrackName);
  const prevIds = await getClipIds(client);
  const perfPromise = client.eval(`window.__jamTest.performMidiPart(${JSON.stringify(notes)}, 0, ${durationBeats})`);
  await clickRecord(client);
  const res = await perfPromise;
  await clickRecord(client);
  await clickStop(client);
  const newId = await waitForNewClipId(client, prevIds);
  console.log(`  Played ${res.played} notes -> Committed clip: ${newId}`);
  return newId;
}

async function recordMidiSecondHalf(client, label, subtrackName, notes) {
  const seekBeat = Math.max(0, HALF_BEATS - 4);
  console.log(`\n=== [${client.name}] Recording MIDI (${HALF_BEATS} -> ${LOOP_BEATS}b): ${label} (${subtrackName}) ===`);
  await clickStop(client);
  await armOwnSubtrackByName(client, subtrackName);
  const prevIds = await getClipIds(client);
  await client.eval(`window.__jamsyncEngine.seekToBeat(${seekBeat})`);
  await clickPlay(client);
  await client.eval(`new Promise((resolve, reject) => {
    const t0 = performance.now();
    const tick = () => {
      if (performance.now() - t0 > 15000) {
        return reject(new Error("Timed out waiting for playhead to reach mid-loop punch-in window"));
      }
      const b = window.__jamsyncEngine.getCurrentBeat();
      if (b >= ${seekBeat + 0.8} && b < ${HALF_BEATS - 1.0}) return resolve(b);
      setTimeout(tick, 15);
    };
    tick();
  })`);
  const perfPromise = client.eval(`window.__jamTest.performMidiPart(${JSON.stringify(notes)}, ${HALF_BEATS}, ${LOOP_BEATS})`);
  await clickRecord(client);
  const res = await perfPromise;
  await clickRecord(client);
  await clickStop(client);
  const newId = await waitForNewClipId(client, prevIds);
  console.log(`  Played ${res.played} notes -> Committed clip: ${newId}`);
  return newId;
}

async function main() {
  console.log(`AutomateJam starting for room: ${OPTS.room} (${OPTS.bpm} BPM, ${OPTS.bars} bars)`);
  const maya = await connectToChrome("Maya", OPTS.port1);
  const leo = await connectToChrome("Leo", OPTS.port2);
  const audioClipIds = [];

  try {
    await setupUser(maya, "Maya", "#38bdf8");
    await sleep(600);
    await setupUser(leo, "Leo", "#a78bfa");

    for (let i = 0; i < 30; i++) {
      const mTracks = await maya.eval(`document.querySelectorAll('section').length`);
      const lTracks = await leo.eval(`document.querySelectorAll('section').length`);
      if (mTracks >= 2 && lTracks >= 2) break;
      await sleep(250);
    }

    await setRoomBpmAndLoop(maya, OPTS.bpm, OPTS.bars);
    await setMetronome(leo, false);
    await setMetronome(maya, true);

    audioClipIds.push(await recordDrumAudioTrack(maya, "Kick & Snare Groove", path.join(OPTS.wavDir, "drums_kick_snare.wav"), "Mic / Instrument"));
    await setMetronome(maya, false);
    await sleep(350);

    await recordMidiFromStart(maya, "Warm Rhodes Chords", "PolySynth", buildMayaChords(), LOOP_BEATS);
    await sleep(350);

    audioClipIds.push(await recordDrumAudioTrack(leo, "Hi-Hats, Clap & Shaker", path.join(OPTS.wavDir, "drums_hats_perc.wav"), "Mic / Instrument"));
    await sleep(350);

    await addSubtrack(maya, "midi");
    await recordMidiFromStart(maya, "Deep Pocket Bassline", "Synth 2", buildMayaBass(), LOOP_BEATS);
    await sleep(350);

    await recordMidiFromStart(leo, "Verse Sparkling Arpeggio", "PolySynth", buildLeoVerseArp(), HALF_BEATS);
    await sleep(350);

    await addSubtrack(leo, "midi");
    await recordMidiFromStart(leo, "Lead Melody", "Synth 2", buildLeoLeadMelody(), LOOP_BEATS);
    await sleep(350);

    await addSubtrack(maya, "midi");
    await recordMidiSecondHalf(maya, "Chorus Shimmer Pad/Bells", "Synth 3", buildMayaChorusBells());
    await sleep(350);

    await addSubtrack(leo, "midi");
    await recordMidiSecondHalf(leo, "Chorus 3rd/6th Harmony", "Synth 3", buildLeoChorusHarmony());
    await sleep(600);

    // Active QA Check: Invariant 1 local subtrack mute isolation
    let subtrackMuteQa = "not-present";
    const muteBtnCount = await maya.eval(`document.querySelectorAll('[data-testid="subtrack-mute-btn"]').length`);
    if (muteBtnCount >= 2) {
      await maya.eval(`document.querySelectorAll('[data-testid="subtrack-mute-btn"]')[0].click()`);
      await sleep(200);
      const mayaMuted = await maya.eval(`window.__jamsyncEngine?.debugState()?.mutedClips?.length ?? 0`);
      const leoMuted = await leo.eval(`window.__jamsyncEngine?.debugState()?.mutedClips?.length ?? 0`);
      await maya.eval(`document.querySelectorAll('[data-testid="subtrack-mute-btn"]')[0].click()`);
      await sleep(200);
      subtrackMuteQa = mayaMuted >= 1 && leoMuted === 0 ? "PASS" : `FAIL (mayaMuted=${mayaMuted}, leoMuted=${leoMuted})`;
    }

    // Active QA Check: Invariant 1 local subtrack solo isolation
    let subtrackSoloQa = "not-present";
    const soloBtnCount = await maya.eval(`document.querySelectorAll('[data-testid="subtrack-solo-btn"]').length`);
    if (soloBtnCount >= 2) {
      await maya.eval(`document.querySelectorAll('[data-testid="subtrack-solo-btn"]')[0].click()`);
      await sleep(200);
      const mayaMutedOnSolo = await maya.eval(`window.__jamsyncEngine?.debugState()?.mutedClips?.length ?? 0`);
      const leoMutedOnSolo = await leo.eval(`window.__jamsyncEngine?.debugState()?.mutedClips?.length ?? 0`);
      await maya.eval(`document.querySelectorAll('[data-testid="subtrack-solo-btn"]')[0].click()`);
      await sleep(200);
      subtrackSoloQa = mayaMutedOnSolo >= 1 && leoMutedOnSolo === 0 ? "PASS" : `FAIL (mayaMuted=${mayaMutedOnSolo}, leoMuted=${leoMutedOnSolo})`;
    }

    // Prepare playback & play 1 full preview pass on Maya
    await sleep(800);
    await maya.eval(`window.__jamsyncEngine.preparePlayback()`);
    await leo.eval(`window.__jamsyncEngine.preparePlayback()`);

    console.log("\nPlaying 1 full preview pass on Maya...");
    await clickStop(maya);
    await clickStop(leo);
    await clickPlay(maya);
    const previewTimeoutMs = Math.ceil((LOOP_BEATS * (60 / OPTS.bpm) + 8) * 1000);
    await maya.eval(`new Promise((resolve) => {
      let sawHigh = false;
      const t0 = performance.now();
      const tick = () => {
        if (performance.now() - t0 > ${previewTimeoutMs}) return resolve();
        const b = window.__jamsyncEngine.getCurrentBeat();
        if (b > ${LOOP_BEATS - 3}) sawHigh = true;
        if (sawHigh && b < 0.3) return resolve();
        setTimeout(tick, 30);
      };
      tick();
    })`);
    await clickStop(maya);

    const inspectExpr = `(() => ({
      bpm: window.__jamsyncEngine?.getBpm(),
      loopBars: window.__jamsyncEngine?.getLoopBars(),
      tracks: document.querySelectorAll('section').length,
      lanes: document.querySelectorAll('[data-testid="subtrack-lane"]').length,
      clips: document.querySelectorAll('[data-clip-id]').length,
      statusBanner: document.querySelector('.text-amber-200')?.textContent?.trim() ?? null,
      dbg: window.__jamsyncEngine?.debugState(),
    }))()`;

    const mayaState = await maya.eval(inspectExpr);
    const leoState = await leo.eval(inspectExpr);

    const audioAlignment = {};
    for (const id of audioClipIds) {
      audioAlignment[id] = measureWavOnsetMs(path.join(OPTS.uploadsDir, `${id}.bin`), OPTS.bpm);
    }

    const qaReport = {
      roomUrl: APP_URL,
      syncParity:
        mayaState.tracks === 2 &&
        leoState.tracks === 2 &&
        mayaState.lanes === 8 &&
        leoState.lanes === 8 &&
        mayaState.clips === 8 &&
        leoState.clips === 8 &&
        mayaState.bpm === OPTS.bpm &&
        leoState.bpm === OPTS.bpm &&
        mayaState.loopBars === OPTS.bars &&
        leoState.loopBars === OPTS.bars,
      subtrackMuteQa,
      subtrackSoloQa,
      mayaState,
      leoState,
      audioAlignment,
      telemetry: {
        maya: maya.telemetry,
        leo: leo.telemetry,
      },
    };

    console.log("\n================ QA DIAGNOSTIC REPORT ================");
    console.log(JSON.stringify(qaReport, null, 2));
    console.log("Preview complete! Both Chrome windows remain open for manual inspection & playback.");
  } finally {
    maya.close();
    leo.close();
  }
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
