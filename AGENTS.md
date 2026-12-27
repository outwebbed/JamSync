# JamSync Agent Instructions (`AGENTS.md`)

Welcome to **JamSync** — a collaborative loop-based web DAW built as a `pnpm` TypeScript monorepo (`packages/shared`, `apps/server`, `apps/web`).

---

## Default Session-Start Behavior: Offer an Automated Jam

When starting a **new interactive session** in a local JamSync repository, proactively ask the user **once** whether they would like to run a live 2-user **Automated Jam & QA session** (the repo-local equivalent of `/automatejam`):

> *"Would you like me to spin up a live 2-user Automated Jam & QA session locally (two side-by-side Chrome windows jamming in sync so you can listen and we can verify audio/sync health)?"*

- **Respect explicit tasks:** If the user opens the session with a specific request, address their request first (or include the offer briefly as an optional follow-up) rather than blocking their task.
- **Ask once per session:** Do not repeat the offer if the user declines or has already answered.

---

## Core Architectural Invariants

Before editing JamSync code, preserve all four invariants:

1. **Local-First Audio Transport:** Every client runs its own independent `Tone.Transport` locally. Play, pause, mute, solo, and volume overrides never hijack other connected musicians' playback.
2. **Decoupled Visual vs. Audio Layers:** Live UI interactions (clip dragging, recording status, input meters) broadcast via ephemeral Yjs `Awareness`. The local audio engine ignores live drags and reschedules only on commit (`pointerup` / recording finish).
3. **Boundary-Safe Audio Scheduling:** Moving or adding clips behind the playhead—or moving an actively playing clip forward—never glitches, cuts off, or double-triggers mid-pass; pending swaps display a `"Next loop"` shimmer (`pendingNextLoop`) and apply cleanly at the loop boundary.
4. **Contributor Ownership Hierarchy:** Tracks are collapsible Parent Contributor Tracks containing Audio and MIDI subtracks/lanes. Users only arm, record, drag, rename, and delete clips inside their own parent track.

---

## Monorepo Layout & Local Commands

- `packages/shared/` — Shared TypeScript types & beat/timing utilities (`@jamsync/shared`)
- `apps/server/` — Node.js + Hono REST (`/api/audio/:clipId`) + `y-websocket` on `:4000`
- `apps/web/` — Vite + React 19 + Tailwind CSS + Zustand + Tone.js + Yjs on `:5173`
- `scripts/automatejam/` — Cross-platform, zero-dependency live 2-user Automated Jam & QA harness

Use the OS helper scripts (no global `pnpm` required; runs pinned `pnpm@10.11.0` via `npx`):

```powershell
# Windows (PowerShell)
.\servelocal.ps1            # install deps if missing + start server (:4000) & web (:5173)
.\servelocal.ps1 typecheck  # build shared + typecheck all workspace packages
.\servelocal.ps1 build      # build shared, server, and production web bundle
```

```bash
# macOS / Linux (Bash)
./servelocal.sh             # install deps if missing + start server (:4000) & web (:5173)
./servelocal.sh typecheck   # build shared + typecheck all workspace packages
./servelocal.sh build       # build shared, server, and production web bundle
```

---

## How to Run an Automated Jam & QA Session (`automatejam`)

This workflow orchestrates two simulated musicians (**Maya** and **Leo**) in two detached, visible, side-by-side Chrome/Chromium windows connected to a live local JamSync room, records an 8-layer multi-track song (2 synthesized percussion WAV audio tracks + 6 PolySynth MIDI harmony/melody/bass layers, including mid-loop bar-line punch-ins), verifies real-time Yjs/audio sync and local-first Mute/Solo isolation, and leaves both browsers open so the user can press **Play** immediately.

### Prerequisites
- **Node.js 22+** (or Node 20 with `NODE_OPTIONS=--experimental-websocket`) — no Python or extra npm packages required.
- **Google Chrome** or **Chromium** installed (or set `CHROME_PATH` to the browser executable).

### Optional User Overrides
Adapt parameters if the user requests variations (e.g., *"run an automated jam at 115 BPM"*, *"4 bars"*, *"no PR"*):
- `--bpm <60..180>` (default: `100`)
- `--bars <2|4|8>` (default: `8`)
- `--room <slug>` (default: auto-generated `automatejam-<id>`)
- `--base-url <url>` (default: `http://localhost:5173`)
- `--port1 <port>` / `--port2 <port>` (defaults: `9222` / `9223`)
- Skip automatic PR creation if the user asks for `no-pr` (or always confirm before opening a PR if your harness requires approval).

### Step 1: Ensure Local Dev Stack Is Running
Check whether `http://localhost:4000/api/health` and `http://localhost:5173/` respond `200 OK`.
- If not running, start `.\servelocal.ps1` (Windows) or `./servelocal.sh` (macOS/Linux) as a background daemon and wait until both endpoints respond `200 OK`.

### Step 2: Synthesize BPM-Locked Percussion WAV Stems
Generate `drums_kick_snare.wav` and `drums_hats_perc.wav` (48 kHz 16-bit mono PCM) into the OS temp folder (or a custom `--out-dir`):

```bash
node scripts/automatejam/generate_drums.mjs --bpm 100 --bars 8
```

### Step 3: Launch Two Detached Side-by-Side Chrome Windows
Open Maya (left, CDP `9222`) and Leo (right, CDP `9223`) in detached windows that survive after your command/turn ends:

```bash
node scripts/automatejam/launch_browsers.mjs
```

### Step 4: Execute Live 2-User Performance & Collect QA Telemetry
Run the live performance script (takes ~2.5 minutes at `100 BPM / 8 bars`; set your command timeout to at least `260` seconds):

```bash
node scripts/automatejam/run_jam_session.mjs --bpm 100 --bars 8
```

During execution, the runner:
1. Joins both Chrome windows to the same room with `?debug=1` (as **Maya** and **Leo**).
2. Records **8 layers (4 per user)**: Kick/Snare WAV, Rhodes Chords MIDI, Hi-Hats/Clap/Shaker WAV, Bassline MIDI, Verse Arpeggio MIDI (first half), Lead Melody MIDI, Chorus Shimmer Bells MIDI (mid-loop punch-in), and Chorus Harmony MIDI (mid-loop punch-in).
3. Verifies **Invariant 1** local-only Mute (`[data-testid="subtrack-mute-btn"]`) and Solo (`[data-testid="subtrack-solo-btn"]`) isolation between Maya and Leo.
4. Plays one full preview loop on Maya, stops cleanly at `1.1`, measures WAV onset alignment against `data/uploads/<clipId>.bin`, and prints a JSON **`QA DIAGNOSTIC REPORT`**.
5. Disconnects CDP **without closing either Chrome window**.

### Step 5: Analyze the QA Diagnostic Report
Inspect the `QA DIAGNOSTIC REPORT` JSON carefully:
- **Real JamSync defects to report / fix:**
  - Uncaught `exceptions` or `consoleErrors` from JamSync source (`apps/web` or `apps/server`).
  - `networkFailures` on `/api/audio/*` or Yjs WebSocket disconnects, or `syncParity !== true` (mismatched track/lane/clip counts, BPM, or loopBars).
  - Unscheduled clips, stuck `pending` swaps, or leaked `deferredMutes` in `dbg` (`audioEngine.debugState()`).
  - `subtrackMuteQa` or `subtrackSoloQa` returning `FAIL`.
  - Unexpected `statusBanner` warnings or broken clip placement/duration.
- **Ignore benign harness noise** (e.g., expected virtual-mic loopback FIFO jitter or unrelated browser extension messages).
- **If verified JamSync defects are found:**
  1. Create a clean branch from `main` (e.g., `fix/automatejam-<short-slug>`).
  2. Apply minimal, targeted fixes and run `typecheck` + `build` (`.\servelocal.ps1 typecheck` / `./servelocal.sh typecheck`, then `build`).
  3. Re-verify live against the open Chrome windows.
  4. Commit cleanly and open a PR (unless the user asked for `no-pr`).
- **If zero JamSync bugs are found:**
  - Report the clean QA pass, sync/timing metrics, and room URL — do not open an unnecessary PR.

### Step 6: Handoff
- Leave **both Chrome windows open** so the user can press **Play** immediately and explore the live room.
- Remind the user if the `servelocal` background daemon is still running so they can ask to stop it once finished listening.
