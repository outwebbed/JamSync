# JamSync v0.1.0 — Build Plan & Agent Guidelines

This document tracks the v0.1.0 MVP implementation of **JamSync** based on the V1 Project Specification.

## Core Invariants
1. **Local-First Audio Transport:** Every client runs its own independent `Tone.Transport` locally. Play, pause, mute, and solo never hijack other connected users' playback.
2. **Decoupled Visual vs. Audio Layers:** Live UI interactions (dragging clips, cursors, recording status) broadcast at 30–60 fps via ephemeral presence (`Awareness`). The local audio engine ignores live drags and only reschedules audio on **commit** (`pointerup` / recording finish).
3. **Boundary-Safe Audio Scheduling:** When a clip is added or moved, if the local playhead has already passed the clip's new `startBeat`, the engine flags it `pendingNextLoop` visually and schedules it cleanly for the next loop cycle via `Tone.Transport.scheduleOnce`.
4. **Contributor Ownership Hierarchy:** Parent Contributor Tracks contain collapsible Subtracks/Lanes (audio or MIDI). By default, users only edit clips inside their own parent track.

## Milestones
- [x] **M1:** Monorepo Scaffold & Sync Backend (`packages/shared`, `apps/server` Hono + `y-websocket`, `/api/audio/:id`, Vite proxy)
- [x] **M2:** Transport Bar, Metronome & Timeline Grid (`Tone.Transport`, Play/Pause, BPM 60–180, Loop 2/4/8 bars, `Tone.MembraneSynth`, rAF playhead)
- [x] **M3:** Hierarchical Tracks & Built-In MIDI Synth (`ParentTrack`, `SubtrackLane`, Mute/Solo/Volume, `Tone.PolySynth`, keyboard + Web MIDI recording)
- [x] **M4:** Live Audio Recording & Waveform Rendering (`MediaRecorder`, 1-bar count-in, auto-stop at loop end, peak extraction, HTML5 `<canvas>` waveform)
- [x] **M5:** Drag-and-Drop Timeline & Safe Rescheduling (beat-snapping horizontal drag, ghost outline, boundary-safe rescheduling + `pendingNextLoop` shimmer)
- [x] **M6:** Real-Time Multiplayer & Live Presence (`Y.Doc` + `Awareness`, `/?room=` URL routing, live drag ghosts & recording meters)

## Agent Operating Guidelines
- **TypeScript Strictness:** Run `pnpm typecheck` after every milestone; fix all type errors before proceeding.
- **No Stale Audio Closures:** Keep `Tone.js` instances and scheduling maps in a dedicated singleton/class (`audio/engine.ts`), never inside React `useState`. Sync React state to the engine via explicit methods (`engine.syncClips(clips)`).
- **Memory Hygiene:** Always call `.dispose()` on removed `Tone.Player` and `Tone.Part` instances to prevent Web Audio memory leaks during long jam sessions.
- **Clean Commits:** Commit after each completed milestone with a clear message (e.g., `feat(m3): parent/subtrack hierarchy and MIDI synth recording`).
