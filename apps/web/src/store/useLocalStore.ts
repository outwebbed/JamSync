import { create } from "zustand";

export interface LocalMixerOverride {
  volume?: number;
  muted?: boolean;
  solo?: boolean;
}

interface LocalState {
  isPlaying: boolean;
  audioUnlocked: boolean;
  metronomeEnabled: boolean;
  isRecording: boolean;
  countInBeat: number | null; // 1..4 during count-in
  armedSubtrackId: string | null;
  snapBeats: 0.5 | 1;
  showSynthKeyboard: boolean;
  recordingInputLevel: number;
  pendingNextLoopIds: Record<string, boolean>;
  localMixerOverrides: Record<string, LocalMixerOverride>;
  activeMidiNotes: string[];
  midiDeviceName: string | null;
  statusMessage: string | null;

  setIsPlaying: (playing: boolean) => void;
  setAudioUnlocked: (unlocked: boolean) => void;
  setMetronomeEnabled: (enabled: boolean) => void;
  setIsRecording: (recording: boolean) => void;
  setCountInBeat: (beat: number | null) => void;
  setArmedSubtrackId: (subtrackId: string | null) => void;
  setSnapBeats: (snap: 0.5 | 1) => void;
  setShowSynthKeyboard: (show: boolean) => void;
  setRecordingInputLevel: (level: number) => void;
  setPendingNextLoop: (clipId: string, pending: boolean) => void;
  clearAllPendingNextLoop: () => void;
  setLocalMixerOverride: (
    trackId: string,
    patch: Partial<LocalMixerOverride>
  ) => void;
  addActiveMidiNote: (note: string) => void;
  removeActiveMidiNote: (note: string) => void;
  setMidiDeviceName: (name: string | null) => void;
  setStatusMessage: (msg: string | null) => void;
}

export const useLocalStore = create<LocalState>((set) => ({
  isPlaying: false,
  audioUnlocked: false,
  metronomeEnabled: true,
  isRecording: false,
  countInBeat: null,
  armedSubtrackId: null,
  snapBeats: 0.5,
  showSynthKeyboard: false,
  recordingInputLevel: 0,
  pendingNextLoopIds: {},
  localMixerOverrides: {},
  activeMidiNotes: [],
  midiDeviceName: null,
  statusMessage: null,

  setIsPlaying: (isPlaying) => set({ isPlaying }),
  setAudioUnlocked: (audioUnlocked) => set({ audioUnlocked }),
  setMetronomeEnabled: (metronomeEnabled) => set({ metronomeEnabled }),
  setIsRecording: (isRecording) => set({ isRecording }),
  setCountInBeat: (countInBeat) => set({ countInBeat }),
  setArmedSubtrackId: (armedSubtrackId) => set({ armedSubtrackId }),
  setSnapBeats: (snapBeats) => set({ snapBeats }),
  setShowSynthKeyboard: (showSynthKeyboard) => set({ showSynthKeyboard }),
  setRecordingInputLevel: (recordingInputLevel) => set({ recordingInputLevel }),

  setPendingNextLoop: (clipId, pending) =>
    set((state) => {
      const next = { ...state.pendingNextLoopIds };
      if (pending) {
        next[clipId] = true;
      } else {
        delete next[clipId];
      }
      return { pendingNextLoopIds: next };
    }),

  clearAllPendingNextLoop: () => set({ pendingNextLoopIds: {} }),

  setLocalMixerOverride: (trackId, patch) =>
    set((state) => ({
      localMixerOverrides: {
        ...state.localMixerOverrides,
        [trackId]: {
          ...state.localMixerOverrides[trackId],
          ...patch,
        },
      },
    })),

  addActiveMidiNote: (note) =>
    set((state) =>
      state.activeMidiNotes.includes(note)
        ? state
        : { activeMidiNotes: [...state.activeMidiNotes, note] }
    ),

  removeActiveMidiNote: (note) =>
    set((state) => ({
      activeMidiNotes: state.activeMidiNotes.filter((n) => n !== note),
    })),

  setMidiDeviceName: (midiDeviceName) => set({ midiDeviceName }),
  setStatusMessage: (statusMessage) => set({ statusMessage }),
}));
