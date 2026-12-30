import { create } from "zustand";
import {
  parseFreeJamSegmentBars,
  parseTimelineSnapBeats,
  type FreeJamSegmentBars,
  type LiveRecordingAwareness,
  type PartnerMuteMode,
  type TimelineSnapBeats,
} from "@jamsync/shared";
import {
  KEYBOARD_LAYOUTS,
  clampKeyboardOctaveShift,
  parseKeyboardViewSize,
  type KeyboardViewSize,
} from "../audio/keyboardLayout";
import { readPref, writePref } from "../prefs";

export type RecordMode = "continuous" | "countin";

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
  recordMode: RecordMode;
  armedStartBeat: number | null; // continuous mode: armed, waiting for this bar line
  recordStarting: boolean; // continuous mode: waiting for audio / mic permission
  liveRecordingSegment: LiveRecordingAwareness | null;
  armedSubtrackId: string | null;
  snapBeats: TimelineSnapBeats;
  freeJamSegmentBars: FreeJamSegmentBars;
  showSynthKeyboard: boolean;
  keyboardKeyCount: KeyboardViewSize;
  keyboardOctaveShift: number;
  recordingInputLevel: number;
  recordingInputPeak: number;
  recordingInputClipped: boolean;
  pendingNextLoopIds: Record<string, boolean>;
  localMixerOverrides: Record<string, LocalMixerOverride>;
  localSubtrackMutes: Record<string, boolean>;
  localSubtrackSolos: Record<string, boolean>;
  partnerMuteMode: PartnerMuteMode;
  partnerMuteCutoffAt: number | null;
  partnerMuteBaselineClipIds: Record<string, boolean>;
  activeMidiNotes: string[];
  midiDeviceName: string | null;
  statusMessage: string | null;

  setIsPlaying: (playing: boolean) => void;
  setAudioUnlocked: (unlocked: boolean) => void;
  setMetronomeEnabled: (enabled: boolean) => void;
  setIsRecording: (recording: boolean) => void;
  setCountInBeat: (beat: number | null) => void;
  setRecordMode: (mode: RecordMode) => void;
  setArmedStartBeat: (beat: number | null) => void;
  setRecordStarting: (starting: boolean) => void;
  setLiveRecordingSegment: (segment: LiveRecordingAwareness | null) => void;
  setArmedSubtrackId: (subtrackId: string | null) => void;
  setSnapBeats: (snap: TimelineSnapBeats) => void;
  setFreeJamSegmentBars: (seg: FreeJamSegmentBars) => void;
  setShowSynthKeyboard: (show: boolean) => void;
  setKeyboardKeyCount: (count: KeyboardViewSize) => void;
  setKeyboardOctaveShift: (shift: number) => void;
  setRecordingInputLevel: (level: number) => void;
  setRecordingInputMeter: (level: number, peak: number, clipped: boolean) => void;
  setPendingNextLoop: (clipId: string, pending: boolean) => void;
  clearAllPendingNextLoop: () => void;
  setLocalMixerOverride: (
    trackId: string,
    patch: Partial<LocalMixerOverride>
  ) => void;
  setSubtrackMuted: (subtrackId: string, muted: boolean) => void;
  setSubtrackSoloed: (subtrackId: string, soloed: boolean) => void;
  setPartnerMuteMode: (
    mode: PartnerMuteMode,
    currentPartnerClipIds?: string[]
  ) => void;
  addActiveMidiNote: (note: string) => void;
  removeActiveMidiNote: (note: string) => void;
  clearActiveMidiNotes: () => void;
  setMidiDeviceName: (name: string | null) => void;
  setStatusMessage: (msg: string | null) => void;
}

export const useLocalStore = create<LocalState>((set) => ({
  isPlaying: false,
  audioUnlocked: false,
  metronomeEnabled: readPref("jamsync_metronome") !== "off",
  isRecording: false,
  countInBeat: null,
  recordMode: readPref("jamsync_record_mode") === "countin" ? "countin" : "continuous",
  armedStartBeat: null,
  recordStarting: false,
  liveRecordingSegment: null,
  armedSubtrackId: null,
  snapBeats: parseTimelineSnapBeats(readPref("jamsync_snap_beats")),
  freeJamSegmentBars: parseFreeJamSegmentBars(
    readPref("jamsync_freejam_segment_bars")
  ),
  showSynthKeyboard: false,
  keyboardKeyCount: parseKeyboardViewSize(readPref("jamsync_keyboard_keys")),
  keyboardOctaveShift: 0,
  recordingInputLevel: 0,
  recordingInputPeak: 0,
  recordingInputClipped: false,
  pendingNextLoopIds: {},
  localMixerOverrides: {},
  localSubtrackMutes: {},
  localSubtrackSolos: {},
  partnerMuteMode: "off",
  partnerMuteCutoffAt: null,
  partnerMuteBaselineClipIds: {},
  activeMidiNotes: [],
  midiDeviceName: null,
  statusMessage: null,

  setIsPlaying: (isPlaying) => set({ isPlaying }),
  setAudioUnlocked: (audioUnlocked) => set({ audioUnlocked }),
  setMetronomeEnabled: (metronomeEnabled) => {
    writePref("jamsync_metronome", metronomeEnabled ? "on" : "off");
    set({ metronomeEnabled });
  },
  setIsRecording: (isRecording) => set({ isRecording }),
  setCountInBeat: (countInBeat) => set({ countInBeat }),
  setRecordMode: (recordMode) => {
    writePref("jamsync_record_mode", recordMode);
    set({ recordMode });
  },
  setArmedStartBeat: (armedStartBeat) => set({ armedStartBeat }),
  setRecordStarting: (recordStarting) => set({ recordStarting }),
  setLiveRecordingSegment: (liveRecordingSegment) =>
    set({ liveRecordingSegment }),
  setArmedSubtrackId: (armedSubtrackId) => set({ armedSubtrackId }),
  setSnapBeats: (snapBeats) => {
    writePref("jamsync_snap_beats", String(snapBeats));
    set({ snapBeats });
  },
  setFreeJamSegmentBars: (freeJamSegmentBars) => {
    writePref("jamsync_freejam_segment_bars", String(freeJamSegmentBars));
    set({ freeJamSegmentBars });
  },
  setShowSynthKeyboard: (showSynthKeyboard) => set({ showSynthKeyboard }),
  setKeyboardKeyCount: (keyboardKeyCount) => {
    writePref("jamsync_keyboard_keys", String(keyboardKeyCount));
    set((state) => {
      const layout = KEYBOARD_LAYOUTS[keyboardKeyCount];
      const anchorMidi = 60 + state.keyboardOctaveShift * 12;
      const outOfView =
        anchorMidi < layout.startMidi || anchorMidi > layout.endMidi;
      return {
        keyboardKeyCount,
        ...(outOfView ? { keyboardOctaveShift: 0 } : {}),
      };
    });
  },
  setKeyboardOctaveShift: (shift) =>
    set({ keyboardOctaveShift: clampKeyboardOctaveShift(shift) }),
  setRecordingInputLevel: (recordingInputLevel) =>
    set({
      recordingInputLevel,
      recordingInputPeak: recordingInputLevel,
      recordingInputClipped: false,
    }),
  setRecordingInputMeter: (
    recordingInputLevel,
    recordingInputPeak,
    recordingInputClipped
  ) =>
    set({
      recordingInputLevel,
      recordingInputPeak,
      recordingInputClipped,
    }),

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

  setSubtrackMuted: (subtrackId, muted) =>
    set((state) => {
      const next = { ...state.localSubtrackMutes };
      if (muted) {
        next[subtrackId] = true;
      } else {
        delete next[subtrackId];
      }
      return { localSubtrackMutes: next };
    }),

  setSubtrackSoloed: (subtrackId, soloed) =>
    set((state) => {
      const next = { ...state.localSubtrackSolos };
      if (soloed) {
        next[subtrackId] = true;
      } else {
        delete next[subtrackId];
      }
      return { localSubtrackSolos: next };
    }),

  setPartnerMuteMode: (mode, currentPartnerClipIds) =>
    set((state) => {
      if (mode === "off" || mode === "all") {
        return {
          partnerMuteMode: mode,
          partnerMuteCutoffAt: null,
          partnerMuteBaselineClipIds: {},
        };
      }
      // Snapshot the current sibling clip IDs whenever entering "future" or "past"
      // mode so "past" vs "new" is deterministic even across skewed peer clocks.
      const isSwitchingFromTimed =
        state.partnerMuteMode === "future" || state.partnerMuteMode === "past";
      if (isSwitchingFromTimed && !currentPartnerClipIds) {
        return { partnerMuteMode: mode };
      }
      const baseline: Record<string, boolean> = {};
      for (const id of currentPartnerClipIds ?? []) {
        baseline[id] = true;
      }
      return {
        partnerMuteMode: mode,
        partnerMuteCutoffAt: Date.now(),
        partnerMuteBaselineClipIds: baseline,
      };
    }),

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

  clearActiveMidiNotes: () => set({ activeMidiNotes: [] }),

  setMidiDeviceName: (midiDeviceName) => set({ midiDeviceName }),
  setStatusMessage: (statusMessage) => set({ statusMessage }),
}));
