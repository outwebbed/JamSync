import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BEATS_PER_BAR,
  CONTRIBUTOR_COLORS,
  MAX_FREEJAM_SECONDS,
  beatsToSeconds,
  computeClipSplitBeat,
  computeFreeJamFollowBeat,
  computeFreeJamTimelineBars,
  formatBarBeat,
  formatElapsedClock,
  loopDurationSeconds,
  mergeMidiClips,
  parseSessionMode,
  secondsToBeats,
  splitClipAtBeat,
  totalLoopBeats,
  type AppendLoopPlacement,
  type AppendLoopRepeats,
  type Clip,
  type LiveRecordingAwareness,
  type SessionMode,
  type UserAwareness,
} from "@jamsync/shared";
import { AlertCircle, X } from "lucide-react";
import {
  gcOrphanedOpfsAudio,
  setStorageWarningHandler,
} from "./audio/blobStore";
import { audioEngine } from "./audio/engine";
import { clipAudio } from "./audio/clipAudio";
import { stitchAudioClipsToWav } from "./audio/clipStitch";
import { continuousRecorder, type ContinuousTake } from "./audio/continuousRecord";
import { getRoomKey, HAS_SERVER } from "./config";
import { audioRecorder, uploadAudioBlob } from "./audio/recorder";
import { synthManager } from "./audio/synth";
import { encodeWavChannels, measurePcmPeak } from "./audio/wav";
import { decodeAudioBlob, extractWaveformPeaks } from "./audio/waveform";
import { AppendLoopDialog } from "./components/AppendLoopDialog";
import { AudioExportDialog } from "./components/AudioExportDialog";
import type { RemoteDragInfo } from "./components/ClipBlock";
import { JoinModal } from "./components/JoinModal";
import type { LiveRecordingOverlayInfo } from "./components/LiveRecordingBlock";
import { ParentTrack } from "./components/ParentTrack";
import { PresenceOverlay } from "./components/PresenceOverlay";
import {
  ProjectTransferDialog,
  type ImportOwnershipMode,
} from "./components/ProjectTransferDialog";
import { TimelineGrid } from "./components/TimelineGrid";
import { TransportBar } from "./components/TransportBar";
import { VirtualKeyboard } from "./components/VirtualKeyboard";
import { useLocalStore } from "./store/useLocalStore";
import { normalizeExistingRoomId, recordLocalRoom } from "./sync/roomHistory";
import type { ParsedProjectBundle } from "./sync/projectArchive";
import { useSession } from "./sync/useSession";

function createId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function getInitialUrlRoom(): string | null {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("room")?.trim();
  if (!raw) return null;
  const clean = normalizeExistingRoomId(raw);
  return clean || null;
}

function getOrCreateTabUserId(): string {
  const existing = sessionStorage.getItem("jamsync_tab_user_id");
  if (existing) return existing;
  const fresh = createId("user");
  sessionStorage.setItem("jamsync_tab_user_id", fresh);
  return fresh;
}

export default function App() {
  const [joined, setJoined] = useState(false);
  const [initialUrlRoom] = useState(getInitialUrlRoom);
  const [initialUrlRoomKey] = useState(getRoomKey);
  const [roomId, setRoomId] = useState(() => initialUrlRoom ?? "");
  const [activeRoomKey, setActiveRoomKey] = useState(() => initialUrlRoomKey);
  const [userId] = useState(getOrCreateTabUserId);
  const [userName, setUserName] = useState(
    () => localStorage.getItem("jamsync_name") ?? ""
  );
  const [userColor, setUserColor] = useState(
    () => localStorage.getItem("jamsync_color") ?? CONTRIBUTOR_COLORS[0]
  );

  const {
    syncStatus,
    meta,
    tracks,
    subtracks,
    clips,
    awarenessUsers,
    setBpm,
    setLoopBars,
    setSessionMode,
    toggleTrackExpanded,
    addSubtrack,
    renameSubtrack,
    deleteSubtrack,
    addClip,
    setClipMuted,
    setClipsMuted,
    setClipAudioUrl,
    setImportedClipAudioUrl,
    renameClip,
    moveClip,
    resizeClip,
    quantizeClip,
    deleteClip,
    replaceClipsOnSubtrack,
    importProject,
    appendSyncLoopToFreeJam,
    updateAwareness,
  } = useSession({
    roomId,
    roomKey: activeRoomKey,
    userId,
    userName: userName || "Musician",
    userColor,
    enabled: joined,
  });

  const isPlaying = useLocalStore((s) => s.isPlaying);
  const setIsPlaying = useLocalStore((s) => s.setIsPlaying);
  const setAudioUnlocked = useLocalStore((s) => s.setAudioUnlocked);
  const metronomeEnabled = useLocalStore((s) => s.metronomeEnabled);
  const isRecording = useLocalStore((s) => s.isRecording);
  const setIsRecording = useLocalStore((s) => s.setIsRecording);
  const countInBeat = useLocalStore((s) => s.countInBeat);
  const setCountInBeat = useLocalStore((s) => s.setCountInBeat);
  const recordMode = useLocalStore((s) => s.recordMode);
  const armedStartBeat = useLocalStore((s) => s.armedStartBeat);
  const setArmedStartBeat = useLocalStore((s) => s.setArmedStartBeat);
  const recordStarting = useLocalStore((s) => s.recordStarting);
  const setRecordStarting = useLocalStore((s) => s.setRecordStarting);
  const liveRecordingSegment = useLocalStore((s) => s.liveRecordingSegment);
  const setLiveRecordingSegment = useLocalStore(
    (s) => s.setLiveRecordingSegment
  );
  const armedSubtrackId = useLocalStore((s) => s.armedSubtrackId);
  const setArmedSubtrackId = useLocalStore((s) => s.setArmedSubtrackId);
  const showSynthKeyboard = useLocalStore((s) => s.showSynthKeyboard);
  const setShowSynthKeyboard = useLocalStore((s) => s.setShowSynthKeyboard);
  const localMixerOverrides = useLocalStore((s) => s.localMixerOverrides);
  const localSubtrackMutes = useLocalStore((s) => s.localSubtrackMutes);
  const setSubtrackMuted = useLocalStore((s) => s.setSubtrackMuted);
  const localSubtrackSolos = useLocalStore((s) => s.localSubtrackSolos);
  const setSubtrackSoloed = useLocalStore((s) => s.setSubtrackSoloed);
  const partnerMuteMode = useLocalStore((s) => s.partnerMuteMode);
  const partnerMuteBaselineClipIds = useLocalStore(
    (s) => s.partnerMuteBaselineClipIds
  );
  const setPendingNextLoop = useLocalStore((s) => s.setPendingNextLoop);
  const setRecordingInputLevel = useLocalStore((s) => s.setRecordingInputLevel);
  const setRecordingInputMeter = useLocalStore((s) => s.setRecordingInputMeter);
  const statusMessage = useLocalStore((s) => s.statusMessage);
  const setStatusMessage = useLocalStore((s) => s.setStatusMessage);

  const [freeJamPlayheadBar, setFreeJamPlayheadBar] = useState(0);
  const [isMergingClips, setIsMergingClips] = useState(false);
  const [recentLiveClipIds, setRecentLiveClipIds] = useState<
    Record<string, boolean>
  >({});
  const knownClipIdsRef = useRef<Set<string> | null>(null);
  const joinedAtMsRef = useRef<number>(0);
  const recentClipTimersRef = useRef<Map<string, number>>(new Map());
  const recordTimerRef = useRef<number | null>(null);
  const recordingSessionSeqRef = useRef(0);
  const activeRecordingSessionRef = useRef<number | null>(null);
  const activeRecordingTypeRef = useRef<"audio" | "midi" | null>(null);
  const autoArmedRef = useRef(false);
  const audioExportDialogRef = useRef<HTMLDialogElement | null>(null);
  const projectDialogRef = useRef<HTMLDialogElement | null>(null);
  const appendLoopDialogRef = useRef<HTMLDialogElement | null>(null);
  const opfsGcRanRef = useRef(false);
  const pendingSavesBySubtrackRef = useRef<Record<string, number>>({});
  const clipsRef = useRef(clips);
  clipsRef.current = clips;
  const subtracksRef = useRef(subtracks);
  subtracksRef.current = subtracks;

  const beginPendingSave = useCallback((subtrackId: string) => {
    pendingSavesBySubtrackRef.current[subtrackId] =
      (pendingSavesBySubtrackRef.current[subtrackId] ?? 0) + 1;
  }, []);

  const endPendingSave = useCallback((subtrackId: string) => {
    const next = (pendingSavesBySubtrackRef.current[subtrackId] ?? 0) - 1;
    if (next <= 0) {
      delete pendingSavesBySubtrackRef.current[subtrackId];
    } else {
      pendingSavesBySubtrackRef.current[subtrackId] = next;
    }
  }, []);

  const getSubtrackName = useCallback(
    (subtrackId: string, fallback: string) =>
      subtracksRef.current.find((s) => s.id === subtrackId)?.name.trim() ||
      fallback,
    []
  );
  // Revoke blob: URLs of takes that left the Yjs doc. The engine disposes the
  // Tone player synchronously when the clip leaves the doc, before this runs.
  useEffect(() => {
    clipAudio.retain(
      new Set(clips.flatMap((c) => (c.audioHash ? [c.audioHash] : [])))
    );
  }, [clips]);

  // Session teardown: revoke whatever is left.
  useEffect(() => () => clipAudio.clear(), []);

  // Surface a clear warning if OPFS falls back to in-memory storage (quota / private mode).
  useEffect(() => {
    setStorageWarningHandler(({ message }) => setStatusMessage(message));
    return () => setStorageWarningHandler(null);
  }, [setStatusMessage]);

  // Run one deferred, fail-closed cross-room OPFS orphan GC pass per tab session.
  useEffect(() => {
    if (!joined || opfsGcRanRef.current) return;
    const timerId = window.setTimeout(() => {
      if (opfsGcRanRef.current) return;
      opfsGcRanRef.current = true;
      const liveHashes = new Set(
        clipsRef.current.flatMap((c) => (c.audioHash ? [c.audioHash] : []))
      );
      void gcOrphanedOpfsAudio(liveHashes).catch(() => undefined);
    }, 12_000);
    return () => window.clearTimeout(timerId);
  }, [joined]);

  // Warn before accidentally closing or reloading an active JamSync session.
  useEffect(() => {
    if (!joined) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Kept for legacy browser compatibility to trigger the native prompt.
      event.returnValue = "Leave this session?";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [joined]);

  const sessionMode = parseSessionMode(meta.mode);
  const isFreeJam = sessionMode === "freejam";

  // Wire pendingNextLoop notifications from AudioEngine -> Zustand
  useEffect(() => {
    audioEngine.setPendingChangeListener((clipId, pending) => {
      setPendingNextLoop(clipId, pending);
    });
    return () => audioEngine.setPendingChangeListener(null);
  }, [setPendingNextLoop]);

  // Wire FreeJam 5-minute ceiling auto-pause notification (finalize active
  // continuous recording too so BPM-induced cap reductions never leave mic capture open).
  useEffect(() => {
    audioEngine.setOnMaxDurationReached(() => {
      if (continuousRecorder.phase !== "idle") {
        void continuousRecorder.stop();
      }
      setIsPlaying(false);
      setStatusMessage(
        `FreeJam reached the ${formatElapsedClock(MAX_FREEJAM_SECONDS)} limit — press Stop to rewind or Export Audio to save your session.`
      );
    });
    return () => audioEngine.setOnMaxDurationReached(null);
  }, [setIsPlaying, setStatusMessage]);

  // If a remote peer switches session mode while a Count-in recording is in
  // progress, cancel/finalize it cleanly so timers and mic leases never strand.
  const prevSessionModeRef = useRef<SessionMode>(sessionMode);
  useEffect(() => {
    const prev = prevSessionModeRef.current;
    prevSessionModeRef.current = sessionMode;
    if (prev === sessionMode) return;
    if (
      activeRecordingSessionRef.current !== null ||
      activeRecordingTypeRef.current !== null
    ) {
      activeRecordingSessionRef.current = null;
      if (recordTimerRef.current !== null) {
        window.clearTimeout(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      if (activeRecordingTypeRef.current === "midi") {
        synthManager.stopCapture(meta.loopBars);
      } else {
        audioRecorder.cancel();
      }
      activeRecordingTypeRef.current = null;
      setCountInBeat(null);
      setIsRecording(false);
      setStatusMessage(
        `Room switched to ${sessionMode === "freejam" ? "FreeJam" : "SyncLoop"} mode — stopped count-in recording.`
      );
    } else if (continuousRecorder.phase !== "idle") {
      setStatusMessage(
        `Room switched to ${sessionMode === "freejam" ? "FreeJam" : "SyncLoop"} mode — finalized your current take.`
      );
    }
  }, [meta.loopBars, sessionMode, setCountInBeat, setIsRecording, setStatusMessage]);

  // Expand FreeJam timeline cleanly ahead of the live playhead (updates only on bar crossings).
  useEffect(() => {
    if (!isFreeJam) {
      setFreeJamPlayheadBar(0);
      return;
    }
    const timer = window.setInterval(() => {
      const bar = Math.floor(audioEngine.getCurrentBeat() / BEATS_PER_BAR);
      setFreeJamPlayheadBar((prev) => (prev === bar ? prev : bar));
    }, 250);
    return () => window.clearInterval(timer);
  }, [isFreeJam]);

  // Pulse newly arriving FreeJam trailing live-feed clips briefly as they lock in
  // (clock-skew free: only clips seen after initial room hydration animate).
  useEffect(() => {
    if (!joined) {
      knownClipIdsRef.current = null;
      joinedAtMsRef.current = 0;
      return;
    }
    if (knownClipIdsRef.current === null) {
      knownClipIdsRef.current = new Set(clips.map((c) => c.id));
      joinedAtMsRef.current = performance.now();
      return;
    }
    const known = knownClipIdsRef.current;
    // Skip arrival pulse for initial room hydration right after joining.
    const hydratingInitialRoom =
      known.size === 0 && performance.now() - joinedAtMsRef.current < 2000;
    const newlyArrived: string[] = [];
    for (const clip of clips) {
      if (!known.has(clip.id)) {
        known.add(clip.id);
        if (!hydratingInitialRoom && clip.freeJamStreamId && !clip.muted) {
          newlyArrived.push(clip.id);
        }
      }
    }
    if (newlyArrived.length === 0) return;

    setRecentLiveClipIds((prev) => {
      const next = { ...prev };
      for (const id of newlyArrived) next[id] = true;
      return next;
    });
    for (const id of newlyArrived) {
      const prevTimer = recentClipTimersRef.current.get(id);
      if (prevTimer !== undefined) window.clearTimeout(prevTimer);
      const timerId = window.setTimeout(() => {
        recentClipTimersRef.current.delete(id);
        setRecentLiveClipIds((prev) => {
          if (!prev[id]) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }, 1400);
      recentClipTimersRef.current.set(id, timerId);
    }
  }, [clips, joined]);

  useEffect(() => {
    const timers = recentClipTimersRef.current;
    return () => {
      for (const timerId of timers.values()) {
        window.clearTimeout(timerId);
      }
      timers.clear();
    };
  }, []);

  // Broadcast live FreeJam recording beat heartbeat via ephemeral Awareness (~6 Hz)
  // so remote collaborators watch the active recording segment grow smoothly.
  useEffect(() => {
    if (!joined || !liveRecordingSegment || liveRecordingSegment.mode !== "freejam") {
      return;
    }
    const sendHeartbeat = () => {
      const beat = Math.max(
        liveRecordingSegment.startBeat,
        audioEngine.getCurrentBeat()
      );
      updateAwareness({
        liveRecording: {
          ...liveRecordingSegment,
          currentBeat: Number(beat.toFixed(3)),
        },
      });
    };
    sendHeartbeat();
    const timer = window.setInterval(sendHeartbeat, 150);
    return () => window.clearInterval(timer);
  }, [joined, liveRecordingSegment, updateAwareness]);

  // Auto-arm user's first subtrack once synced into the room
  useEffect(() => {
    if (!joined || autoArmedRef.current) return;
    const myFirstSub = subtracks.find((s) => s.parentId === userId);
    if (myFirstSub) {
      autoArmedRef.current = true;
      setArmedSubtrackId(myFirstSub.id);
    }
  }, [joined, setArmedSubtrackId, subtracks, userId]);

  // Keep AudioEngine aware of the local user ID for External MIDI Out clip scoping.
  useEffect(() => {
    audioEngine.setLocalUserId(joined ? userId : null);
  }, [joined, userId]);

  // FreeJam linear-recording guardrail: suppress time-shifted past-bar remote
  // live auditions while this musician is armed or recording linearly so takes
  // never land out-of-phase against shifted bars.
  const localRecordingBusy =
    isRecording ||
    armedStartBeat !== null ||
    countInBeat !== null ||
    recordStarting;
  useEffect(() => {
    audioEngine.setLocalRecordingActive(joined && localRecordingBusy);
    return () => {
      audioEngine.setLocalRecordingActive(false);
    };
  }, [joined, localRecordingBusy]);

  // Attach computer keyboard, Web MIDI, and live level broadcasts once joined
  useEffect(() => {
    if (!joined) return;
    const detach = synthManager.attachKeyboardListeners();
    void synthManager.initWebMidi();

    const handleLevel = (lvl: number) => {
      setRecordingInputLevel(lvl);
      if (useLocalStore.getState().isRecording) {
        updateAwareness({ inputLevel: lvl });
      }
    };

    const handleMeter = ({
      level,
      peak,
      clipped,
    }: {
      level: number;
      peak: number;
      clipped: boolean;
    }) => {
      setRecordingInputMeter(level, peak, clipped);
      if (useLocalStore.getState().isRecording) {
        updateAwareness({ inputLevel: level });
      }
    };

    synthManager.setInputLevelCallback(handleLevel);
    audioRecorder.setInputMeterCallback(handleMeter);

    return () => {
      detach();
      synthManager.setInputLevelCallback(null);
      audioRecorder.setInputMeterCallback(null);
      audioRecorder.cancel();
      continuousRecorder.abort();
      pendingSavesBySubtrackRef.current = {};
    };
  }, [joined, setRecordingInputLevel, setRecordingInputMeter, updateAwareness]);

  // Sync recording & armed status into Awareness (ephemeral presence)
  useEffect(() => {
    if (!joined) return;
    updateAwareness({
      isRecording: isRecording || countInBeat !== null,
      armedSubtrackId,
      inputLevel: isRecording ? useLocalStore.getState().recordingInputLevel : 0,
    });
  }, [armedSubtrackId, countInBeat, isRecording, joined, updateAwareness]);

  // Sync local-first mixer state (Mute/Solo/Volume) to AudioEngine channels
  useEffect(() => {
    audioEngine.syncMixer(tracks, localMixerOverrides);
  }, [tracks, localMixerOverrides]);

  // Sync persisted/local metronome toggle to AudioEngine
  useEffect(() => {
    audioEngine.setMetronomeEnabled(metronomeEnabled);
  }, [metronomeEnabled]);

  // Sync local-only per-subtrack mute overrides to AudioEngine
  useEffect(() => {
    audioEngine.setMutedSubtracks(localSubtrackMutes);
  }, [localSubtrackMutes]);

  // Sync local-only per-subtrack solo overrides to AudioEngine
  useEffect(() => {
    audioEngine.setSoloedSubtracks(localSubtrackSolos);
  }, [localSubtrackSolos]);

  // Prune stale local mute/solo overrides if a peer deletes a subtrack so an
  // orphaned solo can never silently mute the rest of the room.
  useEffect(() => {
    if (!joined || subtracks.length === 0) return;
    const liveIds = new Set(subtracks.map((s) => s.id));
    for (const id of Object.keys(localSubtrackMutes)) {
      if (!liveIds.has(id)) setSubtrackMuted(id, false);
    }
    for (const id of Object.keys(localSubtrackSolos)) {
      if (!liveIds.has(id)) setSubtrackSoloed(id, false);
    }
  }, [
    joined,
    localSubtrackMutes,
    localSubtrackSolos,
    setSubtrackMuted,
    setSubtrackSoloed,
    subtracks,
  ]);

  // Sync local-only 3-tiered partner mute rules to AudioEngine
  useEffect(() => {
    audioEngine.setPartnerMute(
      partnerMuteMode,
      userId,
      partnerMuteBaselineClipIds
    );
  }, [partnerMuteBaselineClipIds, partnerMuteMode, userId]);

  const handleJoin = useCallback(
    ({
      name,
      color,
      room,
      roomKey,
    }: {
      name: string;
      color: string;
      room: string;
      roomKey: string;
    }) => {
      localStorage.setItem("jamsync_name", name);
      localStorage.setItem("jamsync_color", color);
      setUserName(name);
      setUserColor(color);
      setRoomId(room);
      setActiveRoomKey(roomKey);

      const url = new URL(window.location.href);
      url.searchParams.set("room", room);
      url.hash = roomKey.length > 0 ? `key=${encodeURIComponent(roomKey)}` : "";
      window.history.replaceState({}, "", url.toString());

      recordLocalRoom(room, roomKey);

      autoArmedRef.current = false;
      setShowSynthKeyboard(true);
      setJoined(true);
    },
    [setShowSynthKeyboard]
  );

  const handleChangeSessionMode = useCallback(
    (nextMode: SessionMode) => {
      const s = useLocalStore.getState();
      const busy =
        s.recordStarting ||
        s.isRecording ||
        s.armedStartBeat !== null ||
        s.countInBeat !== null;
      if (busy) {
        setStatusMessage("Stop recording before switching JamSync mode.");
        return;
      }
      setStatusMessage(null);
      setSessionMode(nextMode);
    },
    [setSessionMode, setStatusMessage]
  );

  const handleFollowLivePeer = useCallback(
    async (liveRec: LiveRecordingAwareness) => {
      const s = useLocalStore.getState();
      if (
        s.recordStarting ||
        s.isRecording ||
        s.armedStartBeat !== null ||
        s.countInBeat !== null
      ) {
        setStatusMessage("Stop recording before jumping to a collaborator's live feed.");
        return;
      }
      const targetBeat = computeFreeJamFollowBeat(
        liveRec,
        clipsRef.current,
        meta.bpm
      );
      await audioEngine.ensureStarted();
      setAudioUnlocked(true);
      audioEngine.seekToBeat(targetBeat);
      if (!audioEngine.isPlaying()) {
        const started = await audioEngine.play();
        if (started) setIsPlaying(true);
      }
    },
    [meta.bpm, setAudioUnlocked, setIsPlaying, setStatusMessage]
  );

  const handleTogglePlay = useCallback(async () => {
    if (isPlaying) {
      void continuousRecorder.stop(); // pausing ends a continuous recording
      audioEngine.pause();
      setIsPlaying(false);
    } else {
      const started = await audioEngine.play();
      if (started) {
        setAudioUnlocked(true);
        setIsPlaying(true);
      }
    }
  }, [isPlaying, setAudioUnlocked, setIsPlaying]);

  const handleStop = useCallback(() => {
    activeRecordingSessionRef.current = null;
    if (recordTimerRef.current !== null) {
      window.clearTimeout(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    // Count-in / MediaRecorder cancel. Only drops the count-in mic lease; a
    // continuous session keeps its own lease until its final take is captured.
    audioRecorder.cancel();
    // Closes the partial pass synchronously, before the transport resets.
    void continuousRecorder.stop();
    activeRecordingTypeRef.current = null;
    setCountInBeat(null);
    setIsRecording(false);
    audioEngine.stop();
    setIsPlaying(false);
  }, [setCountInBeat, setIsPlaying, setIsRecording]);

  const handleAddSubtrack = useCallback(
    (trackId: string, type: "audio" | "midi") => {
      const createdId = addSubtrack(trackId, type);
      const s = useLocalStore.getState();
      const busy =
        s.recordStarting ||
        s.isRecording ||
        s.armedStartBeat !== null ||
        s.countInBeat !== null;
      if (createdId && trackId === userId && !busy) {
        setArmedSubtrackId(createdId);
      }
    },
    [addSubtrack, setArmedSubtrackId, userId]
  );

  const handleDeleteSubtrack = useCallback(
    (subtrackId: string) => {
      const s = useLocalStore.getState();
      const busy =
        s.recordStarting ||
        s.isRecording ||
        s.armedStartBeat !== null ||
        s.countInBeat !== null;
      if (busy && s.armedSubtrackId === subtrackId) {
        setStatusMessage("Stop recording before deleting the armed subtrack.");
        return;
      }
      if ((pendingSavesBySubtrackRef.current[subtrackId] ?? 0) > 0) {
        setStatusMessage(
          "Wait for the recorded take to finish saving before deleting this subtrack."
        );
        return;
      }

      const deleted = deleteSubtrack(subtrackId);
      if (!deleted) return;

      setSubtrackMuted(subtrackId, false);
      setSubtrackSoloed(subtrackId, false);
      if (s.armedSubtrackId === subtrackId) {
        const fallback = subtracksRef.current.find(
          (st) => st.parentId === userId && st.id !== subtrackId
        );
        setArmedSubtrackId(fallback?.id ?? null);
      }
    },
    [
      deleteSubtrack,
      setArmedSubtrackId,
      setStatusMessage,
      setSubtrackMuted,
      setSubtrackSoloed,
      userId,
    ]
  );

  const handleDragPreview = useCallback(
    (
      clipId: string,
      previewStartBeat: number | null,
      previewDurationBeats?: number,
      previewSourceOffsetBeats?: number
    ) => {
      updateAwareness({
        draggingClip:
          previewStartBeat !== null
            ? {
                clipId,
                previewStartBeat,
                ...(previewDurationBeats !== undefined
                  ? { previewDurationBeats }
                  : {}),
                ...(previewSourceOffsetBeats !== undefined
                  ? { previewSourceOffsetBeats }
                  : {}),
              }
            : null,
      });
    },
    [updateAwareness]
  );

  const handleAddSampleMidiClip = useCallback(
    (subtrackId: string) => {
      const clipId = createId("clip");
      const sampleNotes = [
        { note: "C4", timeBeat: 0, durationBeats: 0.75, velocity: 0.85 },
        { note: "E4", timeBeat: 1, durationBeats: 0.75, velocity: 0.8 },
        { note: "G4", timeBeat: 2, durationBeats: 0.75, velocity: 0.85 },
        { note: "B4", timeBeat: 3, durationBeats: 0.75, velocity: 0.78 },
        { note: "A4", timeBeat: 4, durationBeats: 0.75, velocity: 0.85 },
        { note: "G4", timeBeat: 5, durationBeats: 0.75, velocity: 0.8 },
        { note: "E4", timeBeat: 6, durationBeats: 1.5, velocity: 0.82 },
      ];
      const subName = getSubtrackName(subtrackId, "Synth");
      addClip({
        id: clipId,
        subtrackId,
        ownerId: userId,
        name: `${subName} · Sample Riff`,
        startBeat: 0,
        durationBeats: Math.min(8, totalLoopBeats(meta.loopBars)),
        type: "midi",
        midiNotes: sampleNotes,
      });
    },
    [addClip, getSubtrackName, meta.loopBars, userId]
  );

  const finishMidiRecording = useCallback(
    (subtrackId: string, earlyStopBeat?: number) => {
      activeRecordingSessionRef.current = null;
      if (recordTimerRef.current !== null) {
        window.clearTimeout(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      const recorded = synthManager.stopCapture(meta.loopBars, earlyStopBeat);
      activeRecordingTypeRef.current = null;
      setIsRecording(false);

      if (recorded.midiNotes.length === 0) {
        setStatusMessage("No MIDI notes recorded during that pass.");
        return;
      }

      const clipId = createId("clip");
      const subName = getSubtrackName(subtrackId, "Synth");
      const newClip: Clip = {
        id: clipId,
        subtrackId,
        ownerId: userId,
        name: `${subName} · Take (${recorded.midiNotes.length} notes)`,
        startBeat: recorded.startBeat,
        durationBeats: recorded.durationBeats,
        type: "midi",
        midiNotes: recorded.midiNotes,
      };
      addClip(newClip);
    },
    [addClip, getSubtrackName, meta.loopBars, setIsRecording, setStatusMessage, userId]
  );

  /**
   * With a server, ALSO upload the take, in the background: the clip is already
   * committed by hash, so a slow or failed upload never holds anything up.
   */
  const shareViaServer = useCallback(
    (clipId: string, blob: Blob, audioHash?: string) => {
      // Private `#key=` rooms stay strictly E2E P2P — never upload plaintext audio to an unauthenticated server.
      if (!HAS_SERVER || activeRoomKey.length > 0) return;
      uploadAudioBlob(clipId, blob).then(
        (res) => setClipAudioUrl(clipId, res.url, audioHash),
        () =>
          setStatusMessage(
            "Server upload failed — take is shared peer-to-peer only."
          )
      );
    },
    [activeRoomKey, setClipAudioUrl, setStatusMessage]
  );

  const uploadImportedAudioBounded = useCallback(
    (items: Array<{ clipId: string; blob: Blob }>) => {
      if (!HAS_SERVER || activeRoomKey.length > 0 || items.length === 0) return;
      const MAX_CONCURRENT_IMPORT_UPLOADS = 2;
      let cursor = 0;
      let anyFailed = false;

      const runWorker = async () => {
        while (cursor < items.length) {
          const item = items[cursor++];
          if (!item) break;
          try {
            const res = await uploadAudioBlob(item.clipId, item.blob);
            setImportedClipAudioUrl(item.clipId, res.url);
          } catch {
            anyFailed = true;
          }
        }
      };

      const workerCount = Math.min(MAX_CONCURRENT_IMPORT_UPLOADS, items.length);
      void Promise.all(Array.from({ length: workerCount }, () => runWorker())).then(
        () => {
          if (anyFailed) {
            setStatusMessage(
              "Some imported audio takes could not be uploaded to the server — they are shared peer-to-peer."
            );
          }
        }
      );
    },
    [activeRoomKey, setImportedClipAudioUrl, setStatusMessage]
  );

  const handleImportBundle = useCallback(
    async (options: {
      bundle: ParsedProjectBundle;
      ownershipMode: ImportOwnershipMode;
      applyTempoAndLoop: boolean;
    }) => {
      const result = await importProject(options);
      uploadImportedAudioBounded(result.uploadedAudioClips);
      setStatusMessage(
        `Imported ${result.importedClips} clip${result.importedClips === 1 ? "" : "s"}${
          result.importedAudio > 0
            ? ` and ${result.importedAudio} verified audio take${result.importedAudio === 1 ? "" : "s"}`
            : ""
        } from "${options.bundle.manifest.sourceRoomId}".`
      );
      return {
        importedClips: result.importedClips,
        importedAudio: result.importedAudio,
      };
    },
    [importProject, setStatusMessage, uploadImportedAudioBounded]
  );

  const finishAudioRecording = useCallback(
    async (subtrackId: string) => {
      beginPendingSave(subtrackId);
      activeRecordingSessionRef.current = null;
      if (recordTimerRef.current !== null) {
        window.clearTimeout(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      activeRecordingTypeRef.current = null;
      setIsRecording(false);

      const pinHolder: { release: (() => void) | null; settled: boolean } = {
        release: null,
        settled: false,
      };
      try {
        const take = await audioRecorder.stopRecording();
        if (!take) {
          setStatusMessage("Empty audio capture — microphone returned no data.");
          return;
        }

        const clipId = createId("clip");
        // Content-address the take: stored locally (OPFS) and fetched by hash
        // by peers. Hold pin + cross-tab save lock until clip is published.
        const [audioBuffer, saved] = await Promise.all([
          decodeAudioBlob(take.blob),
          clipAudio.addLocalPinned(take.blob).then((s) => {
            if (pinHolder.settled) {
              s.release();
            } else {
              pinHolder.release = s.release;
            }
            return s;
          }),
        ]);
        const audioHash = saved.hash;

        const peaks = extractWaveformPeaks(audioBuffer, 128);
        const loopLen = totalLoopBeats(meta.loopBars);
        const rawBeats = secondsToBeats(
          audioBuffer.duration || take.durationSec,
          meta.bpm
        );
        const durationBeats = Number(
          Math.min(loopLen, Math.max(1, Math.round(rawBeats * 2) / 2)).toFixed(
            2
          )
        );

        const subName = getSubtrackName(subtrackId, "Audio");
        const newClip: Clip = {
          id: clipId,
          subtrackId,
          ownerId: userId,
          name: `${subName} · Take`,
          startBeat: 0,
          durationBeats,
          type: "audio",
          audioHash,
          peaks,
        };
        if (addClip(newClip)) {
          shareViaServer(clipId, take.blob, audioHash);
          if (take.clipped) {
            setStatusMessage(
              "Input clipped during take — consider lowering mic or interface gain."
            );
          }
        }
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Failed to save recorded audio";
        setStatusMessage(message);
      } finally {
        pinHolder.settled = true;
        pinHolder.release?.();
        endPendingSave(subtrackId);
      }
    },
    [
      addClip,
      beginPendingSave,
      endPendingSave,
      getSubtrackName,
      meta.bpm,
      meta.loopBars,
      setIsRecording,
      setStatusMessage,
      shareViaServer,
      userId,
    ]
  );

  /** Continuous mode: the transport keeps looping; one take per loop pass. */
  const handleContinuousRecord = useCallback(
    async (subtrackId: string, kind: "audio" | "midi") => {
      if (continuousRecorder.phase !== "idle") {
        await continuousRecorder.stop();
        return;
      }
      if (kind === "midi") setShowSynthKeyboard(true);
      setAudioUnlocked(true);

      const takeIds: string[] = [];
      const saveTake = async (take: ContinuousTake, signal: AbortSignal) => {
        beginPendingSave(subtrackId);
        let releaseAudioPin: (() => void) | null = null;
        try {
          const clipId = createId("clip");
          const n = takeIds.length + 1;
          const subName = getSubtrackName(
            subtrackId,
            take.kind === "midi" ? "Synth" : "Audio"
          );
          const startBar = Math.floor(take.startBeat / BEATS_PER_BAR) + 1;
          const endBar = Math.max(
            startBar,
            Math.ceil((take.startBeat + take.durationBeats) / BEATS_PER_BAR)
          );
          const barRangeLabel =
            startBar === endBar
              ? `Bar ${startBar}`
              : `Bars ${startBar}–${endBar}`;
          const labelBase = take.isFreeJamChunk
            ? `${subName} · ${barRangeLabel}`
            : `${subName} · Take ${n}`;
          let clip: Clip;
          let upload: Blob | null = null;
          let takeClipped = false;
          if (take.kind === "midi") {
            clip = {
              id: clipId,
              subtrackId,
              ownerId: userId,
              name: `${labelBase} (${take.midiNotes.length} notes)`,
              startBeat: take.startBeat,
              durationBeats: take.durationBeats,
              type: "midi",
              midiNotes: take.midiNotes,
              ...(take.freeJamStreamId
                ? {
                    freeJamStreamId: take.freeJamStreamId,
                    freeJamStreamSeq: take.freeJamStreamSeq,
                  }
                : {}),
            };
          } else {
            const channels = take.channels.length > 0 ? take.channels : [take.pcm];
            takeClipped = channels.some((ch) => measurePcmPeak(ch) >= 0.99);
            const blob = encodeWavChannels(channels, take.sampleRate);
            const buffer = new AudioBuffer({
              numberOfChannels: channels.length,
              length: channels[0]!.length,
              sampleRate: take.sampleRate,
            });
            for (let chIdx = 0; chIdx < channels.length; chIdx++) {
              buffer.copyToChannel(channels[chIdx]!, chIdx);
            }
            const saved = await clipAudio.addLocalPinned(blob);
            releaseAudioPin = saved.release;
            const audioHash = saved.hash;
            upload = blob;
            clip = {
              id: clipId,
              subtrackId,
              ownerId: userId,
              name: labelBase,
              startBeat: take.startBeat,
              durationBeats: take.durationBeats,
              type: "audio",
              audioHash,
              peaks: extractWaveformPeaks(buffer, 128),
              ...(take.freeJamStreamId
                ? {
                    freeJamStreamId: take.freeJamStreamId,
                    freeJamStreamSeq: take.freeJamStreamSeq,
                  }
                : {}),
            };
          }
          if (signal.aborted) return; // unmounted / room changed meanwhile
          // In FreeJam mode, each sequential chunk stays unmuted so collaborators
          // hear the continuous jam; in SyncLoop mode, earlier loop passes mute.
          const mutePrevIds = take.isFreeJamChunk ? [] : takeIds;
          if (addClip(clip, mutePrevIds)) {
            if (!take.isFreeJamChunk) {
              takeIds.push(clipId);
            }
            if (upload) shareViaServer(clipId, upload, clip.audioHash);
            if (takeClipped) {
              setStatusMessage(
                "Input clipped during take — consider lowering mic or interface gain."
              );
            }
          }
        } finally {
          releaseAudioPin?.();
          endPendingSave(subtrackId);
        }
      };

      await continuousRecorder.start(kind, {
        onStarting: () => setRecordStarting(true),
        onArmed: (startBeat) => {
          setRecordStarting(false);
          setArmedStartBeat(startBeat);
          setIsPlaying(true);
        },
        onStarted: () => {
          setArmedStartBeat(null);
          setIsRecording(true);
        },
        onSegmentChange: (seg) => {
          if (seg && seg.mode === "freejam") {
            const live: LiveRecordingAwareness = {
              subtrackId,
              ...(seg.streamId ? { streamId: seg.streamId } : {}),
              startBeat: seg.startBeat,
              sessionStartBeat: seg.sessionStartBeat,
              currentBeat: Number(
                Math.max(seg.startBeat, audioEngine.getCurrentBeat()).toFixed(3)
              ),
              segmentBars: seg.segmentBars,
              mode: seg.mode,
            };
            setLiveRecordingSegment(live);
            updateAwareness({ liveRecording: live });
          } else {
            setLiveRecordingSegment(null);
            updateAwareness({ liveRecording: null });
          }
        },
        onTake: async (take, signal) => {
          try {
            await saveTake(take, signal);
          } catch (err) {
            setStatusMessage(
              err instanceof Error ? err.message : "Failed to save take"
            );
          }
        },
        onFinished: () => {
          setRecordStarting(false);
          setArmedStartBeat(null);
          setIsRecording(false);
          setLiveRecordingSegment(null);
          updateAwareness({ liveRecording: null });
        },
        onMaxDurationReached: () => {
          setIsPlaying(false);
          setStatusMessage(
            `FreeJam recording reached the ${formatElapsedClock(MAX_FREEJAM_SECONDS)} cap and finalized cleanly.`
          );
        },
        onError: setStatusMessage,
      });
    },
    [
      addClip,
      beginPendingSave,
      endPendingSave,
      getSubtrackName,
      setArmedStartBeat,
      setAudioUnlocked,
      setIsPlaying,
      setIsRecording,
      setLiveRecordingSegment,
      setRecordStarting,
      setShowSynthKeyboard,
      setStatusMessage,
      shareViaServer,
      updateAwareness,
      userId,
    ]
  );

  const handleToggleRecord = useCallback(async () => {
    // A live continuous session can always be stopped, even if the lane was
    // disarmed meanwhile.
    if (continuousRecorder.phase !== "idle") {
      await continuousRecorder.stop();
      return;
    }
    if (countInBeat !== null) {
      activeRecordingSessionRef.current = null;
      audioRecorder.cancel();
      audioEngine.stop();
      setCountInBeat(null);
      return;
    }
    const armedSub = subtracks.find(
      (s) => s.id === armedSubtrackId && s.parentId === userId
    );
    if (!armedSub) return;

    setStatusMessage(null);

    if (isFreeJam || recordMode === "continuous") {
      await handleContinuousRecord(armedSub.id, armedSub.type);
      return;
    }

    if (isRecording) {
      if (activeRecordingTypeRef.current === "midi") {
        finishMidiRecording(armedSub.id, audioEngine.getCurrentBeat());
      } else if (activeRecordingTypeRef.current === "audio") {
        await finishAudioRecording(armedSub.id);
      }
      return;
    }

    const sessionId = ++recordingSessionSeqRef.current;
    activeRecordingSessionRef.current = sessionId;
    const isActiveSession = () =>
      activeRecordingSessionRef.current === sessionId;

    await audioEngine.ensureStarted();
    if (!isActiveSession()) return;
    setAudioUnlocked(true);

    if (armedSub.type === "audio") {
      try {
        await audioRecorder.acquireStream();
      } catch (err) {
        if (isActiveSession()) {
          activeRecordingSessionRef.current = null;
          const message =
            err instanceof Error
              ? err.message
              : "Microphone permission was denied.";
          setStatusMessage(message);
        }
        return;
      }
      if (!isActiveSession()) {
        if (activeRecordingSessionRef.current === null) {
          audioRecorder.cancel();
        }
        return;
      }
    } else {
      setShowSynthKeyboard(true);
    }

    audioEngine.stop();
    setIsPlaying(false);

    // Prepare audio buffers before count-in so capture and backing tracks start together.
    const buffersReady = await audioEngine.preparePlayback();
    if (!buffersReady || !isActiveSession()) {
      if (isActiveSession()) {
        activeRecordingSessionRef.current = null;
        audioRecorder.cancel();
      }
      return;
    }

    const beatMs = beatsToSeconds(1, meta.bpm) * 1000;
    for (let i = 1; i <= BEATS_PER_BAR; i++) {
      if (!isActiveSession()) {
        return;
      }
      setCountInBeat(i);
      audioEngine.playCountInClick(i === 1);
      await new Promise((resolve) => window.setTimeout(resolve, beatMs));
    }

    if (!isActiveSession()) {
      return;
    }

    // Re-check readiness in case a peer added/replaced a clip during count-in.
    const postCountInReady = await audioEngine.preparePlayback();
    if (!postCountInReady || !isActiveSession()) {
      if (isActiveSession()) {
        activeRecordingSessionRef.current = null;
        audioRecorder.cancel();
        setCountInBeat(null);
      }
      return;
    }

    setCountInBeat(null);
    setIsRecording(true);
    activeRecordingTypeRef.current = armedSub.type;

    if (armedSub.type === "midi") {
      synthManager.startCapture(0);
    } else {
      audioRecorder.startRecording();
    }

    const started = await audioEngine.play({ waitForBuffers: false });
    if (!started || !isActiveSession()) {
      if (isActiveSession()) {
        activeRecordingSessionRef.current = null;
        if (armedSub.type === "midi") {
          synthManager.stopCapture(meta.loopBars);
        } else {
          audioRecorder.cancel();
        }
        activeRecordingTypeRef.current = null;
        setIsRecording(false);
      } else if (started && activeRecordingSessionRef.current === null) {
        audioEngine.stop();
      }
      return;
    }
    setIsPlaying(true);

    const loopMs = loopDurationSeconds(meta.loopBars, meta.bpm) * 1000;
    recordTimerRef.current = window.setTimeout(() => {
      if (!isActiveSession()) return;
      if (armedSub.type === "midi") {
        finishMidiRecording(armedSub.id);
      } else {
        void finishAudioRecording(armedSub.id);
      }
    }, Math.max(250, loopMs - 30));
  }, [
    armedSubtrackId,
    countInBeat,
    finishAudioRecording,
    finishMidiRecording,
    handleContinuousRecord,
    isFreeJam,
    isRecording,
    meta.bpm,
    meta.loopBars,
    recordMode,
    setAudioUnlocked,
    setCountInBeat,
    setIsPlaying,
    setIsRecording,
    setShowSynthKeyboard,
    setStatusMessage,
    subtracks,
    userId,
  ]);

  const handleSplitClip = useCallback(
    (clipId: string, splitBeat: number) => {
      const clip = clipsRef.current.find(
        (c) => c.id === clipId && c.ownerId === userId && !c.muted
      );
      if (!clip) return;
      const result = splitClipAtBeat(clip, splitBeat, createId("clip"));
      if (!result) {
        setStatusMessage("Clip is too short to split at that position.");
        return;
      }
      if (
        replaceClipsOnSubtrack(clip.subtrackId, [clip.id], [
          result.left,
          result.right,
        ])
      ) {
        setStatusMessage(null);
      }
    },
    [replaceClipsOnSubtrack, setStatusMessage, userId]
  );

  const handleSplitAtPlayhead = useCallback(() => {
    const armedSub = subtracks.find(
      (s) => s.id === armedSubtrackId && s.parentId === userId
    );
    if (!armedSub) {
      setStatusMessage(
        "Arm one of your subtracks and move the playhead inside a clip to split with Shift+S."
      );
      return;
    }
    const playheadBeat = audioEngine.getCurrentBeat();
    const snap = useLocalStore.getState().snapBeats;
    const target = clipsRef.current.find(
      (c) =>
        c.ownerId === userId &&
        !c.muted &&
        c.subtrackId === armedSub.id &&
        playheadBeat > c.startBeat + 0.125 &&
        playheadBeat < c.startBeat + c.durationBeats - 0.125
    );
    if (!target) {
      setStatusMessage(
        `No clip on armed subtrack "${armedSub.name}" under the playhead to split with Shift+S.`
      );
      return;
    }
    const splitBeat = computeClipSplitBeat(target, playheadBeat, snap);
    if (splitBeat === null) {
      setStatusMessage("Clip is too short to split at the playhead.");
      return;
    }
    handleSplitClip(target.id, splitBeat);
  }, [armedSubtrackId, handleSplitClip, setStatusMessage, subtracks, userId]);

  const handleMergeClips = useCallback(
    async (clipIds: string[]) => {
      if (isMergingClips) return;
      const uniqueIds = Array.from(new Set(clipIds));
      if (uniqueIds.length < 2) return;

      const selected = uniqueIds
        .map((id) => clipsRef.current.find((c) => c.id === id))
        .filter(
          (c): c is Clip => Boolean(c && c.ownerId === userId && !c.muted)
        );
      if (selected.length < 2) return;

      const first = selected[0]!;
      const sameLane = selected.every(
        (c) => c.subtrackId === first.subtrackId && c.type === first.type
      );
      if (!sameLane) {
        setStatusMessage(
          "Only clips on the same subtrack can be merged together."
        );
        return;
      }

      const subtrackId = first.subtrackId;
      const subName = getSubtrackName(
        subtrackId,
        first.type === "midi" ? "Synth" : "Audio"
      );
      const sorted = [...selected].sort((a, b) => a.startBeat - b.startBeat);
      const minStart = sorted[0]!.startBeat;
      const maxEnd = sorted.reduce(
        (acc, c) => Math.max(acc, c.startBeat + c.durationBeats),
        minStart
      );
      const startBar = Math.floor(minStart / BEATS_PER_BAR) + 1;
      const endBar = Math.max(startBar, Math.ceil(maxEnd / BEATS_PER_BAR));
      const barLabel =
        startBar === endBar ? `Bar ${startBar}` : `Bars ${startBar}–${endBar}`;

      if (first.type === "midi") {
        const mergedId = createId("clip");
        const merged = mergeMidiClips(
          sorted,
          mergedId,
          `${subName} · ${barLabel}`
        );
        if (!merged) return;
        const withCount: Clip = {
          ...merged,
          name: `${subName} · ${barLabel} (${merged.midiNotes?.length ?? 0} notes)`.slice(
            0,
            48
          ),
        };
        if (
          replaceClipsOnSubtrack(
            subtrackId,
            sorted.map((c) => c.id),
            [withCount]
          )
        ) {
          setStatusMessage(null);
        }
        return;
      }

      // Audio merge: sample-accurate stitch into a single WAV clip in OPFS
      const renderBpm = meta.bpm;
      const expectedClips = sorted.map((c) => ({ ...c }));
      setIsMergingClips(true);
      beginPendingSave(subtrackId);
      let releasePin: (() => void) | null = null;
      try {
        const stitched = await stitchAudioClipsToWav(
          expectedClips,
          renderBpm,
          activeRoomKey.length > 0
        );
        const saved = await clipAudio.addLocalPinned(stitched.blob);
        releasePin = saved.release;

        const mergedClipId = createId("clip");
        const mergedClip: Clip = {
          id: mergedClipId,
          subtrackId,
          ownerId: userId,
          name: `${subName} · ${barLabel}`.slice(0, 48),
          startBeat: stitched.startBeat,
          durationBeats: stitched.durationBeats,
          sourceDurationBeats: stitched.durationBeats,
          type: "audio",
          audioHash: saved.hash,
          peaks: stitched.peaks,
        };
        if (
          replaceClipsOnSubtrack(
            subtrackId,
            expectedClips.map((c) => c.id),
            [mergedClip],
            { expectedClips, expectedBpm: renderBpm }
          )
        ) {
          shareViaServer(mergedClipId, stitched.blob, saved.hash);
          setStatusMessage(null);
        } else {
          setStatusMessage(
            "Merge cancelled because one of the selected clips or the session tempo changed while rendering."
          );
        }
      } catch (err) {
        setStatusMessage(
          err instanceof Error
            ? err.message
            : `Failed to merge audio clips at ${formatBarBeat(minStart)}.`
        );
      } finally {
        releasePin?.();
        endPendingSave(subtrackId);
        setIsMergingClips(false);
      }
    },
    [
      activeRoomKey.length,
      beginPendingSave,
      endPendingSave,
      getSubtrackName,
      isMergingClips,
      meta.bpm,
      replaceClipsOnSubtrack,
      setStatusMessage,
      shareViaServer,
      userId,
    ]
  );

  const clipsBySubtrack = useMemo(() => {
    const map: Record<string, Clip[]> = {};
    for (const c of clips) {
      if (!map[c.subtrackId]) map[c.subtrackId] = [];
      map[c.subtrackId].push(c);
    }
    return map;
  }, [clips]);

  const partnerClipIds = useMemo(
    () => clips.filter((c) => c.ownerId !== userId).map((c) => c.id),
    [clips, userId]
  );

  // Index remote users' awareness by userId and active draggingClip by clipId
  const { remoteAwarenessByUserId, remoteDragsByClipId } = useMemo(() => {
    const byUser: Record<string, UserAwareness> = {};
    const byClip: Record<string, RemoteDragInfo> = {};

    for (const u of awarenessUsers) {
      if (u.userId === userId) continue;
      byUser[u.userId] = u;
      if (u.draggingClip) {
        byClip[u.draggingClip.clipId] = {
          previewStartBeat: u.draggingClip.previewStartBeat,
          previewDurationBeats: u.draggingClip.previewDurationBeats,
          previewSourceOffsetBeats: u.draggingClip.previewSourceOffsetBeats,
          userName: u.name,
          color: u.color,
        };
      }
    }
    return { remoteAwarenessByUserId: byUser, remoteDragsByClipId: byClip };
  }, [awarenessUsers, userId]);

  // Index live FreeJam recording blocks (both local and remote via Awareness) by subtrackId
  const { liveRecordingsBySubtrack, maxRemoteLiveBeat } = useMemo(() => {
    const bySub: Record<string, LiveRecordingOverlayInfo> = {};
    let maxBeat = 0;
    if (!isFreeJam) {
      return { liveRecordingsBySubtrack: bySub, maxRemoteLiveBeat: 0 };
    }
    if (liveRecordingSegment && liveRecordingSegment.mode === "freejam") {
      bySub[liveRecordingSegment.subtrackId] = {
        subtrackId: liveRecordingSegment.subtrackId,
        startBeat: liveRecordingSegment.startBeat,
        sessionStartBeat: liveRecordingSegment.sessionStartBeat,
        currentBeat: liveRecordingSegment.currentBeat,
        segmentBars: liveRecordingSegment.segmentBars,
        isLocal: true,
        recorderName: userName || "You",
        inputLevel: 0,
      };
      maxBeat = Math.max(maxBeat, liveRecordingSegment.currentBeat);
    }
    for (const u of awarenessUsers) {
      if (u.userId === userId) continue;
      const lr = u.liveRecording;
      if (lr && lr.mode === "freejam") {
        bySub[lr.subtrackId] = {
          subtrackId: lr.subtrackId,
          startBeat: lr.startBeat,
          sessionStartBeat: lr.sessionStartBeat,
          currentBeat: lr.currentBeat,
          segmentBars: lr.segmentBars,
          isLocal: false,
          recorderName: u.name,
          inputLevel: u.inputLevel,
        };
        maxBeat = Math.max(maxBeat, lr.currentBeat);
      }
    }
    return { liveRecordingsBySubtrack: bySub, maxRemoteLiveBeat: maxBeat };
  }, [awarenessUsers, isFreeJam, liveRecordingSegment, userId, userName]);

  const displayedBars = useMemo(() => {
    if (!isFreeJam) return meta.loopBars;
    const furthestPlayhead = Math.max(
      freeJamPlayheadBar * BEATS_PER_BAR,
      maxRemoteLiveBeat
    );
    return computeFreeJamTimelineBars(meta.bpm, clips, furthestPlayhead);
  }, [clips, freeJamPlayheadBar, isFreeJam, maxRemoteLiveBeat, meta.bpm, meta.loopBars]);

  const handleAppendLoopToFreeJam = useCallback(
    (options: {
      repeats: AppendLoopRepeats;
      placement: AppendLoopPlacement;
      sectionLabel?: string;
      switchToFreeJam: boolean;
    }) => {
      const res = appendSyncLoopToFreeJam(options);
      if (!res.applied) {
        setStatusMessage(
          "No active clips found inside the current loop to append."
        );
        return;
      }
      const label = options.sectionLabel?.trim()
        ? `"${options.sectionLabel.trim()}" `
        : "";
      const barSpan = `Bars ${res.resultStartBar}–${res.resultEndBar}`;
      const suffix = res.truncatedByCeiling
        ? " (clamped to the 5:00 FreeJam ceiling)"
        : "";
      if (res.createdClips === 0 && res.switchedToFreeJam) {
        setStatusMessage(
          `Switched to FreeJam with your loop ready at ${barSpan}.`
        );
      } else if (res.switchedToFreeJam) {
        setStatusMessage(
          `Appended ${label}(${barSpan} · ${res.createdClips} clip${res.createdClips === 1 ? "" : "s"}) and switched to FreeJam${suffix}.`
        );
      } else {
        setStatusMessage(
          `Appended ${label}(${barSpan} · ${res.createdClips} clip${res.createdClips === 1 ? "" : "s"}) to the arrangement${suffix}.`
        );
      }
    },
    [appendSyncLoopToFreeJam, setStatusMessage]
  );

  const armedSubtrack = subtracks.find(
    (s) => s.id === armedSubtrackId && s.parentId === userId
  );

  return (
    <div className="min-h-dvh w-full max-w-full flex flex-col bg-zinc-950 text-zinc-100">
      {!joined && (
        <JoinModal
          urlRoom={initialUrlRoom}
          urlRoomKey={initialUrlRoomKey}
          initialName={userName}
          initialColor={userColor}
          onJoin={handleJoin}
        />
      )}

      <TransportBar
        roomId={roomId}
        roomKey={activeRoomKey}
        bpm={meta.bpm}
        loopBars={meta.loopBars}
        sessionMode={sessionMode}
        syncStatus={syncStatus}
        shortcutsEnabled={joined}
        partnerClipIds={partnerClipIds}
        onChangeBpm={setBpm}
        onChangeLoopBars={setLoopBars}
        onChangeSessionMode={handleChangeSessionMode}
        onTogglePlay={handleTogglePlay}
        onStop={handleStop}
        onToggleRecord={handleToggleRecord}
        onSplitAtPlayhead={handleSplitAtPlayhead}
        canRecord={Boolean(armedSubtrack)}
        onOpenAppendLoop={() => {
          if (appendLoopDialogRef.current && !appendLoopDialogRef.current.open) {
            appendLoopDialogRef.current.showModal();
          }
        }}
        onOpenProjectTransfer={() => projectDialogRef.current?.showModal()}
        onOpenAudioExport={() => audioExportDialogRef.current?.showModal()}
      />

      <AppendLoopDialog
        dialogRef={appendLoopDialogRef}
        clips={clips}
        loopBars={meta.loopBars}
        bpm={meta.bpm}
        onConfirmAppend={handleAppendLoopToFreeJam}
      />

      <ProjectTransferDialog
        dialogRef={projectDialogRef}
        roomId={roomId}
        isPrivateRoom={activeRoomKey.length > 0}
        meta={meta}
        tracks={tracks}
        subtracks={subtracks}
        clips={clips}
        onImportBundle={handleImportBundle}
      />

      <AudioExportDialog
        dialogRef={audioExportDialogRef}
        roomId={roomId}
        isPrivateRoom={activeRoomKey.length > 0}
        userId={userId}
        meta={meta}
        tracks={tracks}
        subtracks={subtracks}
        clips={clips}
      />

      {joined && (
        <PresenceOverlay
          users={awarenessUsers}
          currentUserId={userId}
          partnerClipIds={partnerClipIds}
          sessionMode={sessionMode}
          onFollowLivePeer={handleFollowLivePeer}
        />
      )}

      {statusMessage && (
        <div className="bg-amber-500/15 border-b border-amber-500/30 px-4 py-2 flex items-center justify-between text-xs text-amber-200">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-400" />
            <span>{statusMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusMessage(null)}
            className="p-0.5 rounded hover:bg-amber-500/20 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <TimelineGrid loopBars={displayedBars} sessionMode={sessionMode}>
        {tracks.map((track) => {
          const remoteState = remoteAwarenessByUserId[track.id];
          return (
            <ParentTrack
              key={track.id}
              track={track}
              subtracks={subtracks.filter((s) => s.parentId === track.id)}
              clipsBySubtrack={clipsBySubtrack}
              loopBars={displayedBars}
              bpm={meta.bpm}
              isOwner={track.id === userId}
              isRecordingRemote={Boolean(remoteState?.isRecording)}
              remoteArmedSubtrackId={remoteState?.armedSubtrackId ?? null}
              remoteInputLevel={remoteState?.inputLevel ?? 0}
              liveRecordingsBySubtrack={liveRecordingsBySubtrack}
              recentLiveClipIds={recentLiveClipIds}
              remoteDragsByClipId={remoteDragsByClipId}
              onToggleExpand={toggleTrackExpanded}
              onAddSubtrack={handleAddSubtrack}
              onRenameSubtrack={renameSubtrack}
              onDeleteSubtrack={handleDeleteSubtrack}
              onDragPreview={handleDragPreview}
              onCommitMoveClip={moveClip}
              onCommitResizeClip={resizeClip}
              onQuantizeClip={quantizeClip}
              onRenameClip={renameClip}
              onDeleteClip={deleteClip}
              onToggleMuteClip={setClipMuted}
              onSetClipsMuted={setClipsMuted}
              onAddSampleMidiClip={handleAddSampleMidiClip}
              isMerging={isMergingClips}
              onSplitClip={handleSplitClip}
              onMergeClips={handleMergeClips}
            />
          );
        })}
      </TimelineGrid>

      {showSynthKeyboard && <VirtualKeyboard />}
    </div>
  );
}
