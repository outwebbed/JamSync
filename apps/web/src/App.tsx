import { useCallback, useState } from "react";
import {
  DEFAULT_BPM,
  DEFAULT_LOOP_BARS,
  clampBpm,
} from "@jamsync/shared";
import { audioEngine } from "./audio/engine";
import { TimelineGrid } from "./components/TimelineGrid";
import { TransportBar } from "./components/TransportBar";
import { useLocalStore } from "./store/useLocalStore";

export default function App() {
  const [bpm, setBpm] = useState(DEFAULT_BPM);
  const [loopBars, setLoopBars] = useState<number>(DEFAULT_LOOP_BARS);

  const isPlaying = useLocalStore((s) => s.isPlaying);
  const setIsPlaying = useLocalStore((s) => s.setIsPlaying);
  const setAudioUnlocked = useLocalStore((s) => s.setAudioUnlocked);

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
    audioEngine.stop();
    setIsPlaying(false);
  }, [setIsPlaying]);

  const handleChangeBpm = useCallback((next: number) => {
    const safe = clampBpm(next);
    setBpm(safe);
    audioEngine.setBpm(safe);
  }, []);

  const handleChangeLoopBars = useCallback((bars: number) => {
    setLoopBars(bars);
    audioEngine.setLoopBars(bars);
  }, []);

  return (
    <div className="min-h-screen flex flex-col bg-zinc-950 text-zinc-100">
      <TransportBar
        roomId="local-preview"
        bpm={bpm}
        loopBars={loopBars}
        onChangeBpm={handleChangeBpm}
        onChangeLoopBars={handleChangeLoopBars}
        onTogglePlay={handleTogglePlay}
        onStop={handleStop}
      />
      <TimelineGrid loopBars={loopBars} />
    </div>
  );
}
