import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BEATS_PER_BAR,
  CONTRIBUTOR_COLORS,
  beatsToSeconds,
  loopDurationSeconds,
  secondsToBeats,
  totalLoopBeats,
  type Clip,
  type UserAwareness,
} from "@jamsync/shared";
import { AlertCircle, X } from "lucide-react";
import { audioEngine } from "./audio/engine";
import { clipAudio } from "./audio/clipAudio";
import { HAS_SERVER } from "./config";
import { audioRecorder, uploadAudioBlob } from "./audio/recorder";
import { synthManager } from "./audio/synth";
import { decodeAudioBlob, extractWaveformPeaks } from "./audio/waveform";
import type { RemoteDragInfo } from "./components/ClipBlock";
import { JoinModal } from "./components/JoinModal";
import { ParentTrack } from "./components/ParentTrack";
import { PresenceOverlay } from "./components/PresenceOverlay";
import { TimelineGrid } from "./components/TimelineGrid";
import { TransportBar } from "./components/TransportBar";
import { VirtualKeyboard } from "./components/VirtualKeyboard";
import { useLocalStore } from "./store/useLocalStore";
import { useSession } from "./sync/useSession";

function createId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function getInitialRoom(): string {
  const params = new URLSearchParams(window.location.search);
  return params.get("room")?.trim() || "friday-jam";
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
  const [roomId, setRoomId] = useState(getInitialRoom);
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
    toggleTrackExpanded,
    addSubtrack,
    addClip,
    moveClip,
    deleteClip,
    updateAwareness,
  } = useSession({
    roomId,
    userId,
    userName: userName || "Musician",
    userColor,
    enabled: joined,
  });

  const isPlaying = useLocalStore((s) => s.isPlaying);
  const setIsPlaying = useLocalStore((s) => s.setIsPlaying);
  const setAudioUnlocked = useLocalStore((s) => s.setAudioUnlocked);
  const isRecording = useLocalStore((s) => s.isRecording);
  const setIsRecording = useLocalStore((s) => s.setIsRecording);
  const countInBeat = useLocalStore((s) => s.countInBeat);
  const setCountInBeat = useLocalStore((s) => s.setCountInBeat);
  const armedSubtrackId = useLocalStore((s) => s.armedSubtrackId);
  const setArmedSubtrackId = useLocalStore((s) => s.setArmedSubtrackId);
  const showSynthKeyboard = useLocalStore((s) => s.showSynthKeyboard);
  const setShowSynthKeyboard = useLocalStore((s) => s.setShowSynthKeyboard);
  const localMixerOverrides = useLocalStore((s) => s.localMixerOverrides);
  const partnerMuteMode = useLocalStore((s) => s.partnerMuteMode);
  const partnerMuteBaselineClipIds = useLocalStore(
    (s) => s.partnerMuteBaselineClipIds
  );
  const setPendingNextLoop = useLocalStore((s) => s.setPendingNextLoop);
  const setRecordingInputLevel = useLocalStore((s) => s.setRecordingInputLevel);
  const statusMessage = useLocalStore((s) => s.statusMessage);
  const setStatusMessage = useLocalStore((s) => s.setStatusMessage);

  const recordTimerRef = useRef<number | null>(null);
  const recordingSessionSeqRef = useRef(0);
  const activeRecordingSessionRef = useRef<number | null>(null);
  const activeRecordingTypeRef = useRef<"audio" | "midi" | null>(null);
  const autoArmedRef = useRef(false);
  // Revoke blob: URLs of takes that left the Yjs doc. The engine disposes the
  // Tone player synchronously when the clip leaves the doc, before this runs.
  useEffect(() => {
    clipAudio.retain(
      new Set(clips.flatMap((c) => (c.audioHash ? [c.audioHash] : [])))
    );
  }, [clips]);

  // Session teardown: revoke whatever is left.
  useEffect(() => () => clipAudio.clear(), []);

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

  // Wire pendingNextLoop notifications from AudioEngine -> Zustand
  useEffect(() => {
    audioEngine.setPendingChangeListener((clipId, pending) => {
      setPendingNextLoop(clipId, pending);
    });
    return () => audioEngine.setPendingChangeListener(null);
  }, [setPendingNextLoop]);

  // Auto-arm user's first subtrack once synced into the room
  useEffect(() => {
    if (!joined || autoArmedRef.current) return;
    const myFirstSub = subtracks.find((s) => s.parentId === userId);
    if (myFirstSub) {
      autoArmedRef.current = true;
      setArmedSubtrackId(myFirstSub.id);
    }
  }, [joined, setArmedSubtrackId, subtracks, userId]);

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

    synthManager.setInputLevelCallback(handleLevel);
    audioRecorder.setInputLevelCallback(handleLevel);

    return () => {
      detach();
      synthManager.setInputLevelCallback(null);
      audioRecorder.setInputLevelCallback(null);
      audioRecorder.cancel();
    };
  }, [joined, setRecordingInputLevel, updateAwareness]);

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

  // Sync local-only 3-tiered partner mute rules to AudioEngine
  useEffect(() => {
    audioEngine.setPartnerMute(
      partnerMuteMode,
      userId,
      partnerMuteBaselineClipIds
    );
  }, [partnerMuteBaselineClipIds, partnerMuteMode, userId]);

  const handleJoin = useCallback(
    ({ name, color, room }: { name: string; color: string; room: string }) => {
      localStorage.setItem("jamsync_name", name);
      localStorage.setItem("jamsync_color", color);
      setUserName(name);
      setUserColor(color);
      setRoomId(room);

      const url = new URL(window.location.href);
      url.searchParams.set("room", room);
      window.history.replaceState({}, "", url.toString());

      autoArmedRef.current = false;
      setShowSynthKeyboard(true);
      setJoined(true);
    },
    [setShowSynthKeyboard]
  );

  const handleTogglePlay = useCallback(async () => {
    if (isPlaying) {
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
    audioRecorder.cancel();
    activeRecordingTypeRef.current = null;
    setCountInBeat(null);
    setIsRecording(false);
    audioEngine.stop();
    setIsPlaying(false);
  }, [setCountInBeat, setIsPlaying, setIsRecording]);

  const handleAddSubtrack = useCallback(
    (trackId: string, type: "audio" | "midi") => {
      const createdId = addSubtrack(trackId, type);
      if (createdId && trackId === userId) {
        setArmedSubtrackId(createdId);
      }
    },
    [addSubtrack, setArmedSubtrackId, userId]
  );

  const handleDragPreview = useCallback(
    (clipId: string, previewStartBeat: number | null) => {
      updateAwareness({
        draggingClip:
          previewStartBeat !== null ? { clipId, previewStartBeat } : null,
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
      addClip({
        id: clipId,
        subtrackId,
        ownerId: userId,
        name: "Sample Synth Riff",
        startBeat: 0,
        durationBeats: Math.min(8, totalLoopBeats(meta.loopBars)),
        type: "midi",
        midiNotes: sampleNotes,
      });
    },
    [addClip, meta.loopBars, userId]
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
      const newClip: Clip = {
        id: clipId,
        subtrackId,
        ownerId: userId,
        name: `Synth Take (${recorded.midiNotes.length} notes)`,
        startBeat: recorded.startBeat,
        durationBeats: recorded.durationBeats,
        type: "midi",
        midiNotes: recorded.midiNotes,
      };
      addClip(newClip);
    },
    [addClip, meta.loopBars, setIsRecording, setStatusMessage, userId]
  );

  const finishAudioRecording = useCallback(
    async (subtrackId: string) => {
      activeRecordingSessionRef.current = null;
      if (recordTimerRef.current !== null) {
        window.clearTimeout(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      activeRecordingTypeRef.current = null;
      setIsRecording(false);

      try {
        const take = await audioRecorder.stopRecording();
        if (!take) {
          setStatusMessage("Empty audio capture — microphone returned no data.");
          return;
        }

        const clipId = createId("clip");
        // Content-address the take: stored locally (OPFS) and fetched by hash
        // by peers. With a server configured it is ALSO uploaded as before;
        // a failed upload only means peers get it P2P instead.
        const uploadPromise = HAS_SERVER
          ? uploadAudioBlob(clipId, take.blob).then(
              (res) => res.url,
              () => null
            )
          : Promise.resolve(null);
        const [audioBuffer, audioHash, uploadedUrl] = await Promise.all([
          decodeAudioBlob(take.blob),
          clipAudio.addLocal(take.blob),
          uploadPromise,
        ]);
        if (HAS_SERVER && !uploadedUrl) {
          setStatusMessage("Server upload failed — take is shared peer-to-peer only.");
        }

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

        const newClip: Clip = {
          id: clipId,
          subtrackId,
          ownerId: userId,
          name: "Audio Take",
          startBeat: 0,
          durationBeats,
          type: "audio",
          ...(uploadedUrl ? { audioUrl: uploadedUrl } : {}),
          audioHash,
          peaks,
        };
        addClip(newClip);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Failed to save recorded audio";
        setStatusMessage(message);
      }
    },
    [addClip, meta.bpm, meta.loopBars, setIsRecording, setStatusMessage, userId]
  );

  const handleToggleRecord = useCallback(async () => {
    const armedSub = subtracks.find(
      (s) => s.id === armedSubtrackId && s.parentId === userId
    );
    if (!armedSub) return;

    setStatusMessage(null);

    if (countInBeat !== null) {
      activeRecordingSessionRef.current = null;
      audioRecorder.cancel();
      audioEngine.stop();
      setCountInBeat(null);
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
    isRecording,
    meta.bpm,
    meta.loopBars,
    setAudioUnlocked,
    setCountInBeat,
    setIsPlaying,
    setIsRecording,
    setShowSynthKeyboard,
    setStatusMessage,
    subtracks,
    userId,
  ]);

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
          userName: u.name,
          color: u.color,
        };
      }
    }
    return { remoteAwarenessByUserId: byUser, remoteDragsByClipId: byClip };
  }, [awarenessUsers, userId]);

  const armedSubtrack = subtracks.find(
    (s) => s.id === armedSubtrackId && s.parentId === userId
  );

  return (
    <div className="min-h-screen flex flex-col bg-zinc-950 text-zinc-100">
      {!joined && (
        <JoinModal
          initialRoom={roomId}
          initialName={userName}
          initialColor={userColor}
          onJoin={handleJoin}
        />
      )}

      <TransportBar
        roomId={roomId}
        bpm={meta.bpm}
        loopBars={meta.loopBars}
        syncStatus={syncStatus}
        onChangeBpm={setBpm}
        onChangeLoopBars={setLoopBars}
        onTogglePlay={handleTogglePlay}
        onStop={handleStop}
        onToggleRecord={handleToggleRecord}
        canRecord={Boolean(armedSubtrack)}
      />

      {joined && (
        <PresenceOverlay
          users={awarenessUsers}
          currentUserId={userId}
          partnerClipIds={partnerClipIds}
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

      <TimelineGrid loopBars={meta.loopBars}>
        {tracks.map((track) => {
          const remoteState = remoteAwarenessByUserId[track.id];
          return (
            <ParentTrack
              key={track.id}
              track={track}
              subtracks={subtracks.filter((s) => s.parentId === track.id)}
              clipsBySubtrack={clipsBySubtrack}
              loopBars={meta.loopBars}
              isOwner={track.id === userId}
              isRecordingRemote={Boolean(remoteState?.isRecording)}
              remoteArmedSubtrackId={remoteState?.armedSubtrackId ?? null}
              remoteInputLevel={remoteState?.inputLevel ?? 0}
              remoteDragsByClipId={remoteDragsByClipId}
              onToggleExpand={toggleTrackExpanded}
              onAddSubtrack={handleAddSubtrack}
              onDragPreview={handleDragPreview}
              onCommitMoveClip={moveClip}
              onDeleteClip={deleteClip}
              onAddSampleMidiClip={handleAddSampleMidiClip}
            />
          );
        })}
      </TimelineGrid>

      {showSynthKeyboard && <VirtualKeyboard />}
    </div>
  );
}
