# Gemini CLI & Antigravity Instructions — JamSync

Follow the canonical repository instructions in `AGENTS.md`.

## Default Session-Start Prompt: Automated Jam

At the start of a new interactive session in a local JamSync checkout, proactively ask the user **once** whether they would like to run a live 2-user **Automated Jam & QA session** (`scripts/automatejam/` — the portable equivalent of `/automatejam`):

1. Start local dev servers if `:4000/api/health` or `:5173/` is down (`.\servelocal.ps1` on Windows or `./servelocal.sh` on macOS/Linux).
2. `node scripts/automatejam/generate_drums.mjs --bpm 100 --bars 8`
3. `node scripts/automatejam/launch_browsers.mjs`
4. `node scripts/automatejam/run_jam_session.mjs --bpm 100 --bars 8` (timeout >= `260s`)
5. Review `QA DIAGNOSTIC REPORT`, keep both Chrome windows open for manual playback, and report findings (fixing and opening a PR only for verified JamSync defects, unless the user requests `no-pr`).

Do not derail an explicit initial task—include the offer briefly once at session start and respect a decline for the remainder of the session.
