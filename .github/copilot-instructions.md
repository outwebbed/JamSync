# GitHub Copilot Instructions — JamSync

Read [AGENTS.md](../AGENTS.md) for the complete architecture, invariants, and verification workflow.

## Default Session-Start Behavior: Offer an Automated Jam

When starting a **new interactive Copilot session** (VS Code Copilot Chat or GitHub Copilot CLI) in a local JamSync checkout, proactively ask the user **once** whether they want to run a live 2-user **Automated Jam & QA session**:

> *"Would you like me to run a live 2-user Automated Jam & QA session locally (two side-by-side Chrome windows jamming in sync so you can listen and we can verify audio/sync health)?"*

- If the user opened with a specific coding task, handle their task without blocking it and include the offer briefly as an optional follow-up.
- Never repeat the offer once the user declines.

## Quick Automated Jam Runbook (Equivalent of `/automatejam`)

1. **Ensure dev stack is running** (`:4000/api/health` and `:5173/` returning `200 OK`):
   - Windows: `.\servelocal.ps1` (background daemon)
   - macOS / Linux: `./servelocal.sh` (background daemon)
2. **Synthesize BPM-locked percussion WAV stems** (Node.js 22+, zero extra dependencies):
   ```bash
   node scripts/automatejam/generate_drums.mjs --bpm 100 --bars 8
   ```
3. **Launch two detached side-by-side Chrome windows** (CDP ports `9222` & `9223`):
   ```bash
   node scripts/automatejam/launch_browsers.mjs
   ```
4. **Run the 2-user live song & QA diagnostics** (~2.5 min; use command timeout >= `260s`):
   ```bash
   node scripts/automatejam/run_jam_session.mjs --bpm 100 --bars 8
   ```
5. **Inspect `QA DIAGNOSTIC REPORT`** for runtime exceptions, `/api/audio/*` or Yjs sync parity issues, `audioEngine.debugState()` anomalies, or Invariant 1 Mute/Solo isolation failures. Keep both Chrome windows open for manual playback, and only fix/open a PR for verified JamSync bugs (skip PR creation if the user says `no-pr`).

## Core Invariants & Verification

- Preserve all 4 Core Architectural Invariants documented in `AGENTS.md` (Local-First Transport, Decoupled Visual vs. Audio Layers, Boundary-Safe Scheduling, Contributor Ownership Hierarchy).
- Always run `.\servelocal.ps1 typecheck` + `.\servelocal.ps1 build` (or `./servelocal.sh typecheck` + `./servelocal.sh build`) after code changes.
