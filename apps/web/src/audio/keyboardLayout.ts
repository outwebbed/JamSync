export const KEYBOARD_VIEW_SIZES = [13, 26, 39, 52, 65] as const;

export type KeyboardViewSize = (typeof KEYBOARD_VIEW_SIZES)[number];

export const DEFAULT_KEYBOARD_VIEW_SIZE: KeyboardViewSize = 26;
export const MIN_KEYBOARD_OCTAVE_SHIFT = -2;
export const MAX_KEYBOARD_OCTAVE_SHIFT = 2;

export const MIN_PLAYABLE_MIDI = 21; // A0
export const MAX_PLAYABLE_MIDI = 108; // C8

const NOTE_NAMES = [
  "C",
  "C#",
  "D",
  "D#",
  "E",
  "F",
  "F#",
  "G",
  "G#",
  "A",
  "A#",
  "B",
] as const;

const SHARP_SEMITONES = new Set([1, 3, 6, 8, 10]);

export function midiNumberToNoteName(midiNum: number): string {
  const octave = Math.floor(midiNum / 12) - 1;
  const noteName = NOTE_NAMES[((midiNum % 12) + 12) % 12] ?? "C";
  return `${noteName}${octave}`;
}

/**
 * Convert a pitch name (e.g. "C4", "F#3", "A0") to a standard MIDI note number (0–127),
 * or null if malformed or out of MIDI range.
 */
export function noteNameToMidiNumber(note: string): number | null {
  const match = /^([A-G]#?)(-?\d+)$/.exec(note.trim());
  if (!match) return null;
  const pitchIdx = (NOTE_NAMES as readonly string[]).indexOf(match[1] ?? "");
  const octave = Number(match[2]);
  if (pitchIdx < 0 || !Number.isInteger(octave)) return null;
  const midi = (octave + 1) * 12 + pitchIdx;
  if (midi < 0 || midi > 127) return null;
  return midi;
}

export function isSharpMidi(midiNum: number): boolean {
  return SHARP_SEMITONES.has(((midiNum % 12) + 12) % 12);
}

export function parseKeyboardViewSize(raw: string | null | undefined): KeyboardViewSize {
  const parsed = Number(raw);
  if ((KEYBOARD_VIEW_SIZES as readonly number[]).includes(parsed)) {
    return parsed as KeyboardViewSize;
  }
  return DEFAULT_KEYBOARD_VIEW_SIZE;
}

export function clampKeyboardOctaveShift(shift: number): number {
  if (!Number.isFinite(shift)) return 0;
  return Math.min(
    MAX_KEYBOARD_OCTAVE_SHIFT,
    Math.max(MIN_KEYBOARD_OCTAVE_SHIFT, Math.round(shift))
  );
}

export interface KeyboardLayoutSpec {
  size: KeyboardViewSize;
  startMidi: number;
  endMidi: number;
  rangeLabel: string;
}

/**
 * Every selectable keyboard view starts and ends on a white key so no black
 * key ever clips off the left or right edge, while expanding naturally around
 * Middle C (C4, MIDI 60) up to 5x the original 13-key span (65 keys).
 */
export const KEYBOARD_LAYOUTS: Record<KeyboardViewSize, KeyboardLayoutSpec> = {
  13: { size: 13, startMidi: 60, endMidi: 72, rangeLabel: "C4–C5" },
  26: { size: 26, startMidi: 47, endMidi: 72, rangeLabel: "B2–C5" },
  39: { size: 39, startMidi: 48, endMidi: 86, rangeLabel: "C3–D6" },
  52: { size: 52, startMidi: 33, endMidi: 84, rangeLabel: "A1–C6" },
  65: { size: 65, startMidi: 36, endMidi: 100, rangeLabel: "C2–E7" },
};

export interface QwertyBinding {
  /** Normalized lowercase `KeyboardEvent.key` value. */
  key: string;
  /** Compact keycap display label shown on the piano key. */
  label: string;
  /** Base MIDI note number when `octaveShift === 0`. */
  baseMidi: number;
}

/**
 * 34 collision-free QWERTY bindings centered on JamSync's classic C4–C5 home
 * octave (`A W S E D F T G Y H U J K`):
 * - Lower octave (`B2–B3`): `` ` `` + `Z X C V B N M` (whites) & `1 2 4 5 6` (sharps)
 * - Home octave (`C4–C5`):  `A S D F G H J K` (whites) & `W E T Y U` (sharps)
 * - Upper extension (`C#5–G#5`): `L ; ' ]` (whites) & `O P [ \` (sharps)
 * - Octave shift: `-` (down) / `=` (up), sliding all 34 keys across the full 65-key span.
 */
export const QWERTY_BINDINGS: readonly QwertyBinding[] = [
  // Lower octave (B2–B3) — covers 100% of the default 26-key view alongside C4–C5
  { key: "`", label: "`", baseMidi: 47 }, // B2
  { key: "z", label: "Z", baseMidi: 48 }, // C3
  { key: "1", label: "1", baseMidi: 49 }, // C#3
  { key: "x", label: "X", baseMidi: 50 }, // D3
  { key: "2", label: "2", baseMidi: 51 }, // D#3
  { key: "c", label: "C", baseMidi: 52 }, // E3
  { key: "v", label: "V", baseMidi: 53 }, // F3
  { key: "4", label: "4", baseMidi: 54 }, // F#3
  { key: "b", label: "B", baseMidi: 55 }, // G3
  { key: "5", label: "5", baseMidi: 56 }, // G#3
  { key: "n", label: "N", baseMidi: 57 }, // A3
  { key: "6", label: "6", baseMidi: 58 }, // A#3
  { key: "m", label: "M", baseMidi: 59 }, // B3

  // Home octave (C4–C5) — exact original JamSync mapping
  { key: "a", label: "A", baseMidi: 60 }, // C4
  { key: "w", label: "W", baseMidi: 61 }, // C#4
  { key: "s", label: "S", baseMidi: 62 }, // D4
  { key: "e", label: "E", baseMidi: 63 }, // D#4
  { key: "d", label: "D", baseMidi: 64 }, // E4
  { key: "f", label: "F", baseMidi: 65 }, // F4
  { key: "t", label: "T", baseMidi: 66 }, // F#4
  { key: "g", label: "G", baseMidi: 67 }, // G4
  { key: "y", label: "Y", baseMidi: 68 }, // G#4
  { key: "h", label: "H", baseMidi: 69 }, // A4
  { key: "u", label: "U", baseMidi: 70 }, // A#4
  { key: "j", label: "J", baseMidi: 71 }, // B4
  { key: "k", label: "K", baseMidi: 72 }, // C5

  // Upper continuation (C#5–G#5)
  { key: "o", label: "O", baseMidi: 73 }, // C#5
  { key: "l", label: "L", baseMidi: 74 }, // D5
  { key: "p", label: "P", baseMidi: 75 }, // D#5
  { key: ";", label: ";", baseMidi: 76 }, // E5
  { key: "'", label: "'", baseMidi: 77 }, // F5
  { key: "[", label: "[", baseMidi: 78 }, // F#5
  { key: "]", label: "]", baseMidi: 79 }, // G5
  { key: "\\", label: "\\", baseMidi: 80 }, // G#5
];

const QWERTY_KEY_TO_BASE_MIDI = new Map<string, number>(
  QWERTY_BINDINGS.map((b) => [b.key, b.baseMidi])
);

/** Resolve a lowercase QWERTY key at the given octave shift to a note name (or null). */
export function resolveQwertyKeyToNote(
  key: string,
  octaveShift = 0
): string | null {
  const baseMidi = QWERTY_KEY_TO_BASE_MIDI.get(key.toLowerCase());
  if (baseMidi === undefined) return null;
  const shiftedMidi = baseMidi + clampKeyboardOctaveShift(octaveShift) * 12;
  if (shiftedMidi < MIN_PLAYABLE_MIDI || shiftedMidi > MAX_PLAYABLE_MIDI) {
    return null;
  }
  return midiNumberToNoteName(shiftedMidi);
}

export interface KeyboardKeySpec {
  /** QWERTY key binding (empty string if outside current QWERTY octave window). */
  key: string;
  /** Compact uppercase keycap label for UI display. */
  keyLabel: string;
  note: string;
  midi: number;
  isSharp: boolean;
}

/**
 * Backward-compatible default 13-key spec (`C4–C5` -> `A W S E D F T G Y H U J K`).
 */
export const KEYBOARD_MAP: KeyboardKeySpec[] = getKeyboardKeys(13, 0);

/**
 * Build the ordered list of piano keys for any selectable view size
 * (`13 | 26 | 39 | 52 | 65`), annotated with live QWERTY keycaps for the
 * current octave shift.
 */
export function getKeyboardKeys(
  size: KeyboardViewSize,
  octaveShift = 0
): KeyboardKeySpec[] {
  const layout = KEYBOARD_LAYOUTS[size];
  const shiftSemitones = clampKeyboardOctaveShift(octaveShift) * 12;
  const midiToBinding = new Map<number, QwertyBinding>();
  for (const b of QWERTY_BINDINGS) {
    const midi = b.baseMidi + shiftSemitones;
    if (midi >= MIN_PLAYABLE_MIDI && midi <= MAX_PLAYABLE_MIDI) {
      midiToBinding.set(midi, b);
    }
  }

  const keys: KeyboardKeySpec[] = [];
  for (let midi = layout.startMidi; midi <= layout.endMidi; midi += 1) {
    const binding = midiToBinding.get(midi);
    keys.push({
      key: binding?.key ?? "",
      keyLabel: binding?.label ?? "",
      note: midiNumberToNoteName(midi),
      midi,
      isSharp: isSharpMidi(midi),
    });
  }
  return keys;
}
