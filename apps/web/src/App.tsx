import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BEATS_PER_BAR,
  CONTRIBUTOR_COLORS,
  DEFAULT_BPM,
  DEFAULT_LOOP_BARS,
  beatsToSeconds,
  clampBpm,
  loopDurationSeconds,
  secondsToBeats,
  totalLoopBeats,
  type Clip,
  type ContributorTrack,
  type Subtrack,
} from "@jamsync/shared";
import { AlertCircle, X } from "lucide-react";
import { audioEngine } from "./audio/engine";
import { audioRecorder, uploadAudioBlob } from "./audio/recorder";
import { synthManager } from "./audio/synth";
import { decodeAudioBlob, extractWaveformPeaks } from "./audio/waveform";
import { JoinModal } from "./components/JoinModal";
import { ParentTrack } from "./components/ParentTrack";
import { TimelineGrid } from "./components/TimelineGrid";
import { TransportBar } from "./components/TransportBar";
import { VirtualKeyboard } from "./components/VirtualKeyboard";
import { useLocalStore } from "./store/useLocalStore";

function createId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function getInitialRoom(): string {
  const params = new URLSearchParams(window.location.search);
  return params.get("room")?.trim() || "friday-jam";
}

export default function App() {
  const [joined, setJoined] = useState(false);
  const [roomId, setRoomId] = useState(getInitialRoom);
  const [userId] = useState(() => createId("user"));
  const [bpm, setBpm] = useState(DEFAULT_BPM);
  const [loopBars, setLoopBars] = useState<number>(DEFAULT_LOOP_BARS);

  const [tracks, setTracks] = useState<ContributorTrack[]>([]);
  const [subtracks, setSubtracks] = useState<Subtrack[]>([]);
  const [clips, setClips] = useState<Clip[]>([]);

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
  const setPendingNextLoop = useLocalStore((s) => s.setPendingNextLoop);
  const setRecordingInputLevel = useLocalStore((s) => s.setRecordingInputLevel);
  const statusMessage = useLocalStore((s) => s.statusMessage);
  const setStatusMessage = useLocalStore((s) => s.setStatusMessage);

  const recordTimerRef = useRef<number | null>(null);
  const countInCancelRef = useRef(false);
  const activeRecordingTypeRef = useRef<"audio" | "midi" | null>(null);

  useEffect(() => {
    audioEngine.setPendingChangeListener((clipId, pending) => {
      setPendingNextLoop(clipId, pending);
    });
    return () => audioEngine.setPendingChangeListener(null);
  }, [setPendingNextLoop]);

  useEffect(() => {
    if (!joined) return;
    const detach = synthManager.attachKeyboardListeners();
    void synthManager.initWebMidi();
    synthManager.setInputLevelCallback((lvl) => setRecordingInputLevel(lvl));
    audioRecorder.setInputLevelCallback((lvl) => setRecordingInputLevel(lvl));
    return () => {
      detach();
      synthManager.setInputLevelCallback(null);
      audioRecorder.setInputLevelCallback(null);
      audioRecorder.cancel();
    };
  }, [joined, setRecordingInputLevel]);

  useEffect(() => {
    audioEngine.syncMixer(tracks, localMixerOverrides);
  }, [tracks, localMixerOverrides]);

  useEffect(() => {
    audioEngine.syncClips(clips);
  }, [clips]);

  const handleJoin = useCallback(
    ({ name, color, room }: { name: string; color: string; room: string }) => {
      localStorage.setItem("jamsync_name", name);
      localStorage.setItem("jamsync_color", color);
      setRoomId(room);

      const url = new URL(window.location.href);
      url.searchParams.set("room", room);
      window.history.replaceState({}, "", url.toString());

      const audioSubId = createId("sub");
      const midiSubId = createId("sub");

      setTracks([
        {
          id: userId,
          name,
          color,
          volume: 0.9,
          muted: false,
          solo: false,
          isExpanded: true,
          subtrackIds: [midiSubId, audioSubId],
        },
      ]);
      setSubtracks([
        {
          id: midiSubId,
          parentId: userId,
          name: "PolySynth",
          type: "midi",
          clipIds: [],
        },
        {
          id: audioSubId,
          parentId: userId,
          name: "Mic / Instrument",
          type: "audio",
          clipIds: [],
        },
      ]);
      setArmedSubtrackId(midiSubId);
      setShowSynthKeyboard(true);
      setJoined(true);
    },
    [setArmedSubtrackId, setShowSynthKeyboard, userId]
  );

  const handleTogglePlay = useCallback(async () => {
    if (isPlaying) {
      audioEngine.pause();
      setIsPlaying(false);
    } else {
      await audioEngine.play();
      setAudioUnlocked(true);
      setIsPlaying(true);
    }
  }, [isPlaying, setAudioUnlocked, setIsPlaying]);

  const handleStop = useCallback(() => {
    countInCancelRef.current = true;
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

  const handleChangeBpm = useCallback((next: number) => {
    const safe = clampBpm(next);
    setBpm(safe);
    audioEngine.setBpm(safe);
  }, []);

  const handleChangeLoopBars = useCallback((bars: number) => {
    setLoopBars(bars);
    audioEngine.setLoopBars(bars);
  }, []);

  const handleToggleExpand = useCallback((trackId: string) => {
    setTracks((prev) =>
      prev.map((t) =>
        t.id === trackId ? { ...t, isExpanded: !t.isExpanded } : t
      )
    );
  }, []);

  const handleAddSubtrack = useCallback(
    (trackId: string, type: "audio" | "midi") => {
      const subId = createId("sub");
      const count = subtracks.filter(
        (s) => s.parentId === trackId && s.type === type
      ).length;
      const newSub: Subtrack = {
        id: subId,
        parentId: trackId,
        name: type === "midi" ? `Synth ${count + 1}` : `Audio ${count + 1}`,
        type,
        clipIds: [],
      };
      setSubtracks((prev) => [...prev, newSub]);
      setTracks((prev) =>
        prev.map((t) =>
          t.id === trackId
            ? { ...t, isExpanded: true, subtrackIds: [...t.subtrackIds, subId] }
            : t
        )
      );
      if (trackId === userId) {
        setArmedSubtrackId(subId);
      }
    },
    [setArmedSubtrackId, subtracks, userId]
  );

  const handleDeleteClip = useCallback((clipId: string) => {
    setClips((prev) => prev.filter((c) => c.id !== clipId));
  }, []);

  const handleCommitMoveClip = useCallback(
    (clipId: string, newStartBeat: number) => {
      setClips((prev) =>
        prev.map((c) =>
          c.id === clipId && c.ownerId === userId
            ? { ...c, startBeat: newStartBeat }
            : c
        )
      );
    },
    [userId]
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
      setClips((prev) => [
        ...prev,
        {
          id: clipId,
          subtrackId,
          ownerId: userId,
          name: "Sample Synth Riff",
          startBeat: 0,
          durationBeats: Math.min(8, totalLoopBeats(loopBars)),
          type: "midi",
          midiNotes: sampleNotes,
        },
      ]);
    },
    [loopBars, userId]
  );

  const finishMidiRecording = useCallback(
    (subtrackId: string) => {
      if (recordTimerRef.current !== null) {
        window.clearTimeout(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      const recorded = synthManager.stopCapture(loopBars);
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
      setClips((prev) => [...prev, newClip]);
    },
    [loopBars, setIsRecording, setStatusMessage, userId]
  );

  const finishAudioRecording = useCallback(
    async (subtrackId: string) => {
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
        const [audioBuffer, uploadRes] = await Promise.all([
          decodeAudioBlob(take.blob),
          uploadAudioBlob(clipId, take.blob),
        ]);

        const peaks = extractWaveformPeaks(audioBuffer, 128);
        const loopLen = totalLoopBeats(loopBars);
        const rawBeats = secondsToBeats(audioBuffer.duration || take.durationSec, bpm);
        const durationBeats = Number(
          Math.min(loopLen, Math.max(1, Math.round(rawBeats * 2) / 2)).toFixed(2)
        );

        const newClip: Clip = {
          id: clipId,
          subtrackId,
          ownerId: userId,
          name: `Audio Take`,
          startBeat: 0,
          durationBeats,
          type: "audio",
          audioUrl: uploadRes.url,
          peaks,
        };
        setClips((prev) => [...prev, newClip]);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Failed to save recorded audio";
        setStatusMessage(message);
      }
    },
    [bpm, loopBars, setIsRecording, setStatusMessage, userId]
  );

  const handleToggleRecord = useCallback(async () => {
    const armedSub = subtracks.find(
      (s) => s.id === armedSubtrackId && s.parentId === userId
    );
    if (!armedSub) return;

    setStatusMessage(null);

    // Cancel active count-in
    if (countInBeat !== null) {
      countInCancelRef.current = true;
      audioRecorder.cancel();
      setCountInBeat(null);
      return;
    }

    // Stop active recording early
    if (isRecording) {
      if (activeRecordingTypeRef.current === "midi") {
        finishMidiRecording(armedSub.id);
      } else if (activeRecordingTypeRef.current === "audio") {
        await finishAudioRecording(armedSub.id);
      }
      return;
    }

    await audioEngine.ensureStarted();
    setAudioUnlocked(true);

    // Acquire mic permission BEFORE the count-in so count-in timing stays rock-solid
    if (armedSub.type === "audio") {
      try {
        await audioRecorder.acquireStream();
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Microphone permission was denied.";
        setStatusMessage(message);
        return;
      }
    } else {
      setShowSynthKeyboard(true);
    }

    audioEngine.stop();
    setIsPlaying(false);
    countInCancelRef.current = false;

    const beatMs = beatsToSeconds(1, bpm) * 1000;
    for (let i = 1; i <= BEATS_PER_BAR; i++) {
      if (countInCancelRef.current) {
        audioRecorder.cancel();
        return;
      }
      setCountInBeat(i);
      audioEngine.playCountInClick(i === 1);
      await new Promise((resolve) => window.setTimeout(resolve, beatMs));
    }

    if (countInCancelRef.current) {
      audioRecorder.cancel();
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

    await audioEngine.play();
    setIsPlaying(true);

    // Auto-stop cleanly at the loop boundary
    const loopMs = loopDurationSeconds(loopBars, bpm) * 1000;
    recordTimerRef.current = window.setTimeout(() => {
      if (armedSub.type === "midi") {
        finishMidiRecording(armedSub.id);
      } else {
        void finishAudioRecording(armedSub.id);
      }
    }, Math.max(250, loopMs - 30));
  }, [
    armedSubtrackId,
    bpm,
    countInBeat,
    finishAudioRecording,
    finishMidiRecording,
    isRecording,
    loopBars,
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

  const armedSubtrack = subtracks.find(
    (s) => s.id === armedSubtrackId && s.parentId === userId
  );

  return (
    <div className="min-h-screen flex flex-col bg-zinc-950 text-zinc-100">
      {!joined && (
        <JoinModal
          initialRoom={roomId}
          initialName={localStorage.getItem("jamsync_name") ?? ""}
          initialColor={
            localStorage.getItem("jamsync_color") ?? CONTRIBUTOR_COLORS[0]
          }
          onJoin={handleJoin}
        />
      )}

      <TransportBar
        roomId={roomId}
        bpm={bpm}
        loopBars={loopBars}
        onChangeBpm={handleChangeBpm}
        onChangeLoopBars={handleChangeLoopBars}
        onTogglePlay={handleTogglePlay}
        onStop={handleStop}
        onToggleRecord={handleToggleRecord}
        canRecord={Boolean(armedSubtrack)}
      />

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

      <TimelineGrid loopBars={loopBars}>
        {tracks.map((track) => (
          <ParentTrack
            key={track.id}
            track={track}
            subtracks={subtracks.filter((s) => s.parentId === track.id)}
            clipsBySubtrack={clipsBySubtrack}
            loopBars={loopBars}
            isOwner={track.id === userId}
            onToggleExpand={handleToggleExpand}
            onAddSubtrack={handleAddSubtrack}
            onCommitMoveClip={handleCommitMoveClip}
            onDeleteClip={handleDeleteClip}
            onAddSampleMidiClip={handleAddSampleMidiClip}
          />
        ))}
      </TimelineGrid>

      {showSynthKeyboard && <VirtualKeyboard />}
    </div>
  );
}
