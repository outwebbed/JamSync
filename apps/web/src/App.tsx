import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BEATS_PER_BAR,
  CONTRIBUTOR_COLORS,
  DEFAULT_BPM,
  DEFAULT_LOOP_BARS,
  beatsToSeconds,
  clampBpm,
  loopDurationSeconds,
  type Clip,
  type ContributorTrack,
  type Subtrack,
} from "@jamsync/shared";
import { audioEngine } from "./audio/engine";
import { synthManager } from "./audio/synth";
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

  const recordTimerRef = useRef<number | null>(null);
  const countInCancelRef = useRef(false);

  // Wire pendingNextLoop notifications from AudioEngine -> Zustand
  useEffect(() => {
    audioEngine.setPendingChangeListener((clipId, pending) => {
      setPendingNextLoop(clipId, pending);
    });
    return () => audioEngine.setPendingChangeListener(null);
  }, [setPendingNextLoop]);

  // Attach computer keyboard + Web MIDI input once joined
  useEffect(() => {
    if (!joined) return;
    const detach = synthManager.attachKeyboardListeners();
    void synthManager.initWebMidi();
    synthManager.setInputLevelCallback((lvl) => setRecordingInputLevel(lvl));
    return () => {
      detach();
      synthManager.setInputLevelCallback(null);
    };
  }, [joined, setRecordingInputLevel]);

  // Sync tracks/mixer & clips into AudioEngine explicitly (no Tone objects in React state)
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

      const midiSubId = createId("sub");
      const audioSubId = createId("sub");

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
        name:
          type === "midi" ? `Synth ${count + 1}` : `Audio ${count + 1}`,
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

  const finishMidiRecording = useCallback(
    (subtrackId: string) => {
      if (recordTimerRef.current !== null) {
        window.clearTimeout(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      const recorded = synthManager.stopCapture(loopBars);
      setIsRecording(false);

      if (recorded.midiNotes.length === 0) return;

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
    [loopBars, setIsRecording, userId]
  );

  const handleToggleRecord = useCallback(async () => {
    const armedSub = subtracks.find(
      (s) => s.id === armedSubtrackId && s.parentId === userId
    );
    if (!armedSub) return;

    // Cancel active count-in or stop active MIDI recording
    if (countInBeat !== null) {
      countInCancelRef.current = true;
      setCountInBeat(null);
      return;
    }
    if (isRecording) {
      if (armedSub.type === "midi") {
        finishMidiRecording(armedSub.id);
      }
      return;
    }

    if (armedSub.type !== "midi") {
      return; // Audio recording wired in Milestone 4
    }

    await audioEngine.ensureStarted();
    setAudioUnlocked(true);
    setShowSynthKeyboard(true);

    // Pause transport cleanly during 1-bar count-in, then start at Beat 0
    audioEngine.stop();
    setIsPlaying(false);
    countInCancelRef.current = false;

    const beatMs = beatsToSeconds(1, bpm) * 1000;
    for (let i = 1; i <= BEATS_PER_BAR; i++) {
      if (countInCancelRef.current) return;
      setCountInBeat(i);
      audioEngine.playCountInClick(i === 1);
      await new Promise((resolve) => window.setTimeout(resolve, beatMs));
    }

    if (countInCancelRef.current) return;
    setCountInBeat(null);
    setIsRecording(true);
    synthManager.startCapture(0);
    await audioEngine.play();
    setIsPlaying(true);

    // Automatically stop at the loop boundary so recorded loop plays back on next cycle
    const loopMs = loopDurationSeconds(loopBars, bpm) * 1000;
    recordTimerRef.current = window.setTimeout(() => {
      finishMidiRecording(armedSub.id);
    }, Math.max(250, loopMs - 40));
  }, [
    armedSubtrackId,
    bpm,
    countInBeat,
    finishMidiRecording,
    isRecording,
    loopBars,
    setAudioUnlocked,
    setCountInBeat,
    setIsPlaying,
    setIsRecording,
    setShowSynthKeyboard,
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
            onDeleteClip={handleDeleteClip}
          />
        ))}
      </TimelineGrid>

      {showSynthKeyboard && <VirtualKeyboard />}
    </div>
  );
}
