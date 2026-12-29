import type { PartnerMuteMode } from "@jamsync/shared";

export type ShortcutActionId =
  | "toggle-play"
  | "stop"
  | "toggle-record"
  | "toggle-record-mode"
  | "toggle-metronome"
  | "toggle-synth"
  | "toggle-snap"
  | "split-clip-at-playhead"
  | "cycle-loop-bars"
  | "cycle-partner-mute"
  | "open-project-transfer"
  | "open-audio-export"
  | "open-external-bridge"
  | "toggle-help";

export interface ShortcutEntry {
  id: string;
  keys: string[];
  altKeys?: string[];
  label: string;
  description: string;
}

export interface ShortcutSection {
  title: string;
  items: ShortcutEntry[];
}

export interface QuickTip {
  title: string;
  body: string;
}

export const PARTNER_MUTE_CYCLE: readonly PartnerMuteMode[] = [
  "off",
  "all",
  "future",
  "past",
];

export function nextPartnerMuteMode(current: PartnerMuteMode): PartnerMuteMode {
  const idx = PARTNER_MUTE_CYCLE.indexOf(current);
  return PARTNER_MUTE_CYCLE[(idx + 1) % PARTNER_MUTE_CYCLE.length] ?? "off";
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

export function isCompositeWidgetTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest('[role="toolbar"], [role="menu"], [role="tablist"]')
  );
}

/**
 * Resolve a capture-phase keydown event into a JamSync global shortcut action.
 *
 * Uses unmodified `R` (free of all MIDI synth bindings), `?` (Help), `Home`
 * (outside toolbars), and `Shift + <key>` combinations so global controls never
 * collide with the computer QWERTY PolySynth notes (`A–K`, `Z–M`, `1–6`, etc.)
 * or browser/OS `Ctrl`/`Cmd`/`Alt` shortcuts.
 *
 * Unshifted `Space` (Play/Pause) is intentionally handled in the bubble phase
 * so focused buttons that stop `Space` propagation still activate cleanly.
 */
export function matchCaptureShortcut(e: {
  key: string;
  code: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  inCompositeWidget?: boolean;
}): ShortcutActionId | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;

  if (e.key === "?") {
    return "toggle-help";
  }

  const lowerKey = e.key.toLowerCase();

  if (!e.shiftKey) {
    if (lowerKey === "r") {
      return "toggle-record";
    }
    if (
      (e.key === "Home" || e.code === "Home") &&
      !e.inCompositeWidget
    ) {
      return "stop";
    }
    return null;
  }

  // Shift-modified shortcuts follow the active keyboard layout (`e.key.toLowerCase()`)
  // so non-QWERTY layouts (Workman, Dvorak, Colemak, AZERTY) match the labeled keys
  // and stay Caps Lock-safe via `e.shiftKey`.
  if (e.code === "Space" || e.key === " ") return "stop";
  if (lowerKey === "r") return "toggle-record-mode";
  if (lowerKey === "m") return "toggle-metronome";
  if (lowerKey === "k") return "toggle-synth";
  if (lowerKey === "g") return "toggle-snap";
  if (lowerKey === "s") return "split-clip-at-playhead";
  if (lowerKey === "l") return "cycle-loop-bars";
  if (lowerKey === "p") return "cycle-partner-mute";
  if (lowerKey === "b") return "open-project-transfer";
  if (lowerKey === "e") return "open-audio-export";
  if (lowerKey === "i") return "open-external-bridge";

  return null;
}

export const SHORTCUT_SECTIONS: readonly ShortcutSection[] = [
  {
    title: "Transport & Recording",
    items: [
      {
        id: "play",
        keys: ["Space"],
        label: "Play / Pause",
        description: "Toggle your local transport without affecting partners",
      },
      {
        id: "stop",
        keys: ["Shift", "Space"],
        altKeys: ["Home"],
        label: "Stop & Rewind",
        description: "Stop local playback and return playhead to bar 1.1",
      },
      {
        id: "record",
        keys: ["R"],
        label: "Record / Stop Rec",
        description: "Start or stop recording into your currently armed subtrack",
      },
      {
        id: "record-mode",
        keys: ["Shift", "R"],
        label: "Record Mode",
        description: "Switch between Continuous loop passes and 1-bar Count-in",
      },
      {
        id: "loop-bars",
        keys: ["Shift", "L"],
        label: "Loop Length",
        description: "Cycle SyncLoop length (2 → 4 → 8 → 16 → 32 bars)",
      },
    ],
  },
  {
    title: "Mix, Grid & Tools",
    items: [
      {
        id: "metronome",
        keys: ["Shift", "M"],
        label: "Metronome Click",
        description: "Toggle your local metronome click on or off",
      },
      {
        id: "synth",
        keys: ["Shift", "K"],
        label: "Synth Keyboard",
        description: "Show or hide the built-in PolySynth keyboard drawer",
      },
      {
        id: "snap",
        keys: ["Shift", "G"],
        label: "Snap Grid",
        description: "Cycle clip drag & resize snap grid (1/4 → 1/8 → 1/16 measure)",
      },
      {
        id: "split-clip",
        keys: ["Shift", "S"],
        label: "Split Clip",
        description: "Split your clip under the playhead on the armed subtrack",
      },
      {
        id: "partner-mute",
        keys: ["Shift", "P"],
        label: "Partner Mute",
        description: "Cycle local partner mute (Off → Mute All → Mute New → Mute Old)",
      },
      {
        id: "project",
        keys: ["Shift", "B"],
        label: "Project Backup",
        description: "Open .jamsync project export / import dialog",
      },
      {
        id: "export",
        keys: ["Shift", "E"],
        label: "Audio Export",
        description: "Open Master Mix & Stems WAV / MP3 export dialog",
      },
      {
        id: "external-bridge",
        keys: ["Shift", "I"],
        label: "External VST / MIDI Bridge",
        description: "Configure MIDI Output (REAPER / Keyscape) & Audio Loopback input",
      },
      {
        id: "help",
        keys: ["?"],
        label: "Shortcuts & Help",
        description: "Open or close this quick reference dialog",
      },
      {
        id: "esc",
        keys: ["Esc"],
        label: "Dismiss",
        description: "Close any open modal dialog or popover",
      },
    ],
  },
  {
    title: "Built-in PolySynth & MIDI",
    items: [
      {
        id: "synth-home",
        keys: ["A", "W", "S", "E", "D", "F", "T", "G", "Y", "H", "U", "J", "K"],
        label: "Play C4–C5",
        description: "Play built-in PolySynth notes directly from your QWERTY keyboard",
      },
    ],
  },
];

export const QUICK_TIPS: readonly QuickTip[] = [
  {
    title: "Local-first playback & mixing",
    body: "Play, Pause, Metronome, Volume, Mute (M), Solo (S), and Partner Mute only affect your local speakers—collaborators keep listening uninterrupted.",
  },
  {
    title: "Glitch-free live clip edits",
    body: "Drag clips horizontally to rearrange them on the beat grid. Moving an actively playing clip shows an amber Next loop badge and swaps cleanly at the loop boundary.",
  },
  {
    title: "SyncLoop vs. FreeJam mode",
    body: "Use SyncLoop for tight 2–32 bar repeating grooves, or switch to FreeJam to record linearly up to 5 minutes—choosing 1b, 2b, 4b, 6b, 8b, or Unbounded segments in the toolbar.",
  },
  {
    title: "Split & merge recording segments",
    body: "Double-click any of your clips (or click ⋯) to Split at the playhead/midpoint or Merge adjacent segments; Shift+Click multiple clips on a lane to merge any custom selection into one clip.",
  },
  {
    title: "Continuous vs. Count-in takes",
    body: "Continuous waits for the next bar line and saves one take per loop pass while muting older takes; Count-in restarts from 1.1 with a 1-bar count-in for a single take.",
  },
  {
    title: "Invite collaborators in one click",
    body: "Click the room pill next to the Help button to copy the shareable invite link—including the #key fragment for end-to-end encrypted private rooms.",
  },
  {
    title: "External MIDI & per-owner lanes",
    body: "Plug in any USB or Bluetooth Web MIDI controller to play immediately. Double-click any clip or lane name inside your own track to rename it.",
  },
];
