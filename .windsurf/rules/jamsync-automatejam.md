---
trigger: always_on
---

# JamSync Workspace Rule

Follow `AGENTS.md` as the canonical project reference for JamSync's four architectural invariants, `servelocal` commands, and automated QA workflow.

## Session-Start Proactive Offer
When starting a new interactive session in a local JamSync repo, proactively ask the user **once** whether they would like to run a live 2-user **Automated Jam & QA session** (`scripts/automatejam/`):
- Ask politely once at session start (or briefly alongside your response if they opened with a specific task—never block explicit work).
- Do not repeat if declined.

## Running the Automated Jam (Equivalent of `/automatejam`)
1. Ensure `:4000/api/health` and `:5173/` are up (start `.\servelocal.ps1` on Windows or `./servelocal.sh` on macOS/Linux as a background daemon if needed).
2. `node scripts/automatejam/generate_drums.mjs --bpm 100 --bars 8`
3. `node scripts/automatejam/launch_browsers.mjs`
4. `node scripts/automatejam/run_jam_session.mjs --bpm 100 --bars 8` (allow >= `260s` timeout)
5. Inspect `QA DIAGNOSTIC REPORT`, keep both Chrome windows open for manual playback, and fix/PR only verified JamSync defects (unless `no-pr` was requested).
