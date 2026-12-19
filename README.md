# JamSync (v0.1.0)

**JamSync** is a web-based, collaborative loop DAW that neutralizes internet latency by syncing musicians around a shared loop boundary rather than trying to stream live audio in lockstep.

<img src="./jamsync-logo-v1.jpeg" alt="JamSync Logo" width="280" />

## Table of Contents

- [How JamSync Differs from NINJAM](#how-jamsync-differs-from-ninjam)
  - [Why That Distinction Matters](#why-that-distinction-matters)
- [Core Architectural Invariants](#core-architectural-invariants)
- [Tech Stack & Monorepo Layout](#tech-stack--monorepo-layout)
- [Quick Start](#quick-start)
  - [Prerequisites](#prerequisites)
  - [Install & Run (Single Command)](#install--run-single-command)
  - [Testing Real-Time Multiplayer Locally](#testing-real-time-multiplayer-locally)
- [Useful Scripts](#useful-scripts)
- [Deploy](#deploy)

## How JamSync Differs from NINJAM

The core difference is **ephemeral live improv vs. persistent collaborative building**.

**NINJAM** is a live improvisational relay: you play along to what everyone else played one interval ago, and once that interval passes, it's gone—you have to keep playing to keep the sound going. **JamSync** is a persistent, visual loop DAW: you record a take, it locks onto your track as a waveform or MIDI clip, and it keeps looping and stacking until you mute, edit, or replace it.

| Dimension | NINJAM (by Justin Frankel / Cockos) | JamSync |
|---|---|---|
| **Core Loop Model** | **Continuous relay:** You hear everyone's previous interval while you play the current one. If you stop playing, your channel goes silent on the next pass. | **Persistent overdubbing:** You arm a track, record a part, and it automatically loops on subsequent passes while you sit back, listen, or layer another part. |
| **Editing & Timeline** | **None live.** It's an audio-stream mixer (volume, pan, mute, solo). To edit or arrange takes, you have to export/import the session into Reaper afterward. | **Live DAW timeline.** Contributors can shift clips around the timeline, punch in on specific measures, and visually see waveforms stacked across tracks. |
| **Track Structure** | **Flat mixer channels**—one or more live audio streams per connected user. | **Hierarchical tracks:** Named parent tracks per contributor (e.g., Mike, Pablo, Raph) with collapsible subtracks/lanes for multiple takes or instruments. |
| **MIDI & Instruments** | **Audio-only streams.** If you want VSTs or MIDI, you have to run them locally inside your own DAW and route the audio into the NINJAM plugin. | **Native Audio + MIDI.** MIDI data can be recorded, edited, and wired directly to built-in/online instruments inside the app. |
| **Setup Friction** | **High.** Requires installing a standalone client or DAW plugin (like ReaNINJAM), configuring audio routing, and connecting to a server. | **Low (Web-first).** Share a link, open in a browser, arm a track, and start layering. |

### Why That Distinction Matters

NINJAM is great for free-flowing, stream-of-consciousness jamming (blues, jazz, ambient), but musicians frequently note that it's tough to use for actual songwriting or structured arrangements—and the technical setup scares off casual bandmates.

JamSync borrows the smartest part of NINJAM's math (using a shared measure/loop boundary to neutralize internet latency) and applies it to a modern, Figma-like collaborative DAW. Instead of forcing everyone to play continuously in a one-cycle delay, contributors can build a real arrangement together—layering drums, bass, chords, and leads at their own pace while still feeling like they're in the same room.

## Core Architectural Invariants

1. **Local-First Audio Transport:** Every client runs its own independent `Tone.Transport` locally. Play, pause, mute, solo, and volume overrides never hijack other connected musicians' playback.
2. **Decoupled Visual vs. Audio Layers:** Live UI interactions (clip dragging, recording status, input meters) broadcast at 30–60 fps via ephemeral Yjs `Awareness`. The local audio engine ignores live drags and only reschedules audio on commit (`pointerup` / recording finish).
3. **Boundary-Safe Audio Scheduling:** Moving or adding a clip behind the current local playhead never glitches or jumps mid-clip. The clip displays a pulsing **"Next loop"** amber shimmer (`pendingNextLoop`) and swaps cleanly right before the next loop cycle.
4. **Contributor Ownership Hierarchy:** Tracks are organized as collapsible **Parent Contributor Tracks** containing Audio and MIDI **Subtracks/Lanes**. Users only arm, record, drag, and delete clips inside their own parent track.

## Tech Stack & Monorepo Layout

```text
jamsync/
├── package.json              # pnpm workspaces + concurrently dev script
├── pnpm-workspace.yaml
├── packages/shared/          # Shared TypeScript types & beat/timing utilities
├── apps/server/              # Node.js + Hono REST (/api/audio/:clipId) + y-websocket on port 4000
├── apps/web/                 # Vite + React 19 + Tailwind CSS + Zustand + Tone.js + Yjs
└── data/uploads/             # Gitignored local WebM/Opus audio blob storage
```

## Quick Start

### Prerequisites
- Node.js 20+ (tested on Node 24)
- `pnpm` 10+

### Install & Run (Single Command)

```bash
pnpm install   # also builds packages/shared (postinstall)
pnpm dev
```

This starts both services concurrently:
- **Frontend (`apps/web`):** `http://localhost:5173` (proxies `/api` and `/yjs` to the server)
- **Backend (`apps/server`):** `http://localhost:4000` (REST audio blob storage + Yjs WebSocket sync)

### Testing Real-Time Multiplayer Locally

1. Open `http://localhost:5173/?room=friday-jam` in **Browser Window 1** and join as **Mike**.
2. Open `http://localhost:5173/?room=friday-jam` in **Browser Window 2** (same or different browser) and join as **Pablo**.
   *(Each tab maintains its own `sessionStorage` contributor ID so side-by-side tabs behave as separate musicians.)*
3. Press **Play** (or **Spacebar**) on Window 1 to unlock Web Audio and start your local loop clock.
4. Click **Riff** on a MIDI lane (or arm the MIDI lane, hit **Record**, and play notes using keys `A W S E D F T G Y H U J K` or a Web MIDI controller).
5. Arm an **Audio** subtrack and click **Record** to record via microphone (1-bar audible & visual count-in, auto-stop at the loop boundary, instant canvas waveform rendering).
6. Drag a clip horizontally during active playback:
   - Window 2 sees the dashed ghost outline and live moving clip in real time via `Awareness`.
   - On drop (`pointerup`), audio updates cleanly without clicks — immediately if ahead of the playhead, or on the next loop pass (`Next loop` shimmer) if behind.

## Useful Scripts

```bash
pnpm dev        # Run server + web concurrently
pnpm typecheck  # Strict TypeScript check across all packages
pnpm build      # Build shared, server, and web production bundles
```

## Deploy

The web app is a static build deployed with GitHub Pages from the `gh-pages` branch:

- **Main site:** every push to `main` publishes to the root of `gh-pages` (`.github/workflows/pages.yml`) at `https://outwebbed.github.io/JamSync/`.
- **PR previews:** every pull request gets a live preview at `https://outwebbed.github.io/JamSync/pr-preview/pr-<N>/`, removed when the PR closes (`.github/workflows/pr-preview.yml`). Previews share the site's origin, so browser storage is shared with the main site.
- **Server:** GitHub Pages can't run the Hono/Yjs server. Once it is hosted somewhere, set the repository variable `JAMSYNC_SERVER_URL` (Settings → Secrets and variables → Actions → Variables) to its base URL, e.g. `https://jamsync.example.com`; it is passed to the build as `VITE_SERVER_URL`. Until then the Pages build runs solo/offline ("Offline — solo mode"): you can record and play locally, but nothing is shared. Set `JAMSYNC_CORS_ORIGIN` on the server to restrict allowed origins (default `*`).
- In local dev, leave `VITE_SERVER_URL` unset and the Vite proxy is used.
