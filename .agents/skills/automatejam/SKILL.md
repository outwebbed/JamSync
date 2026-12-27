---
name: automatejam
description: >-
  Runs a live 2-user collaborative JamSync song simulation across two side-by-side
  Chrome windows (with synthesized percussion WAVs, real-time PolySynth MIDI
  harmonies, and live Yjs/audio sync), actively inspects runtime/sync/audio QA
  telemetry, keeps both browsers open for manual playback, and optionally opens a
  PR for verified JamSync bugs. Use whenever the user invokes /automatejam or asks
  to run an automated 2-user JamSync test locally.
---

# JamSync Live 2-User Automated Jam & QA Skill (`/automatejam`)

Runs the portable, zero-dependency repo harness in `scripts/automatejam/` (see root `AGENTS.md` for full JamSync invariants and defect triage criteria).

## Execution Steps

1. **Verify Local Dev Stack:** Ensure `http://localhost:4000/api/health` and `http://localhost:5173/` respond `200 OK`. If not running, start `.\servelocal.ps1` (Windows) or `./servelocal.sh` (macOS/Linux) as a background daemon and wait until both endpoints are healthy.
2. **Synthesize Percussion WAV Stems:**
   ```bash
   node scripts/automatejam/generate_drums.mjs --bpm 100 --bars 8
   ```
   *(Override `--bpm` `60..180` or `--bars` `2|4|8` if requested by the user.)*
3. **Launch Two Detached Side-by-Side Chrome Windows:**
   ```bash
   node scripts/automatejam/launch_browsers.mjs
   ```
4. **Execute Live 2-User Song & QA Telemetry** (allow timeout >= `260s`):
   ```bash
   node scripts/automatejam/run_jam_session.mjs --bpm 100 --bars 8
   ```
5. **Review `QA DIAGNOSTIC REPORT` & Hand Off:**
   - Check `syncParity`, `subtrackMuteQa`, `subtrackSoloQa`, `audioAlignment`, `dbg` (`audioEngine.debugState()`), `statusBanner`, and `telemetry` (`exceptions`, `consoleErrors`, `networkFailures`).
   - Only create a branch/PR when verified JamSync defects are found (skip PR if the user says `no-pr`).
   - Keep **both Chrome windows open** so the user can press **Play** immediately, and mention if the `servelocal` dev daemon is still running.
