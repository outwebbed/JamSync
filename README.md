# JamSync

[![Latest Version](https://img.shields.io/github/v/tag/outwebbed/JamSync?label=version&sort=semver)](https://github.com/outwebbed/JamSync/releases)
[![Live App](https://img.shields.io/badge/live%20app-outwebbed.github.io%2FJamSync-0ea5e9)](https://outwebbed.github.io/JamSync/)

**JamSync** is a web-based, collaborative loop DAW that neutralizes internet latency by syncing musicians around a shared loop boundary rather than trying to stream live audio in lockstep.

<img src="./jamsync-logo-v0.3.0.png" alt="JamSync Logo" width="220" />

## Table of Contents

- [How JamSync Differs from NINJAM](#how-jamsync-differs-from-ninjam)
  - [Why That Distinction Matters](#why-that-distinction-matters)
- [Core Architectural Invariants](#core-architectural-invariants)
- [Tech Stack & Monorepo Layout](#tech-stack--monorepo-layout)
- [Quick Start](#quick-start)
  - [Prerequisites](#prerequisites)
  - [Install & Run (No Global `pnpm` Required)](#install--run-no-global-pnpm-required)
  - [Testing Real-Time Multiplayer Locally](#testing-real-time-multiplayer-locally)
- [Recording](#recording)
- [Session & Mixer Controls](#session--mixer-controls)
- [Sync (peer-to-peer)](#sync-peer-to-peer)
- [Security & Privacy](#security--privacy)
- [Room Persistence & Lifecycle](#room-persistence--lifecycle)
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
3. **Boundary-Safe Audio Scheduling:** Moving or adding a clip behind the current local playhead—or moving an actively playing clip forward—never glitches, cuts off, or double-triggers mid-pass. The clip displays a pulsing **"Next loop"** amber shimmer (`pendingNextLoop`) and swaps cleanly at the loop boundary (including edits made right before bar 1). Changing the loop length while the playhead remains inside the new loop re-anchors pending swaps cleanly; shortening the loop past the playhead wraps immediately to bar 1, stopping active voices and flushing pending swaps so nothing is stranded past `loopEnd`.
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
- No global `pnpm` install required — the helper scripts (and `npx`) automatically run the pinned `pnpm@10.11.0` version.

### Install & Run (No Global `pnpm` Required)

Use the local helper script for your OS — it automatically installs dependencies on first run (if `node_modules/` is missing) and starts both the server and web app:

```powershell
# Windows (PowerShell)
# If script execution is disabled, allow it for this PowerShell session only:
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\servelocal.ps1
```

```bash
# macOS / Linux (Bash)
./servelocal.sh
```

You can also pass any pnpm command through the script (for example, `.\servelocal.ps1 typecheck` or `./servelocal.sh build`).

If you prefer calling `npx` directly without the helper scripts:

```bash
npx -y pnpm@10.11.0 install   # also builds packages/shared (postinstall)
npx -y pnpm@10.11.0 dev
```

*(If you already have `pnpm` installed globally, `pnpm install` and `pnpm dev` work identically.)*

This starts both services concurrently:
- **Frontend (`apps/web`):** `http://localhost:5173` (proxies `/api` and `/yjs` to the server)
- **Backend (`apps/server`):** `http://localhost:4000` (REST audio blob storage + Yjs WebSocket sync)

### Testing Real-Time Multiplayer Locally

1. Open `http://localhost:5173/?room=friday-jam` in **Browser Window 1** and join as **Mike**.
2. Open `http://localhost:5173/?room=friday-jam` in **Browser Window 2** (same or different browser) and join as **Pablo**.
   *(Each tab maintains its own `sessionStorage` contributor ID so side-by-side tabs behave as separate musicians.)*
3. Press **Play** (or **Spacebar**) on Window 1 to unlock Web Audio and start your local loop clock.
4. Click **Riff** on a MIDI lane (or arm the MIDI lane, hit **Record**, and play notes using keys `A W S E D F T G Y H U J K` or a Web MIDI controller).
5. Arm an **Audio** subtrack and click **Record** to record via microphone (Continuous mode punches in on the next bar line across loop wraps with stacked takes; switch to **Count-in** mode for a 1-bar count-in and single-pass auto-stop).
6. Drag a clip horizontally during active playback:
   - Window 2 sees the dashed ghost outline and live moving clip in real time via `Awareness`.
   - On drop (`pointerup`), audio updates cleanly without clicks — immediately if safe on the current pass, or on the next loop pass (`Next loop` shimmer) if behind or actively playing under the playhead.

## Recording

Pick a mode with the toggle next to **Record** (remembered per browser):

- **Continuous** (default): the loop never stops. Record arms and starts exactly on the next bar line (the Record button counts the beats down and a dashed marker shows the bar on the timeline). If the transport is stopped it starts from bar 1. Recording keeps going across loop wraps and each loop pass becomes its own take (a pass that starts mid-loop is placed where it started; a partial last pass is rounded to the beat grid; takes under one beat are dropped). The newest take is active and earlier passes of the same recording are muted (click the speaker icon on a clip to toggle). Press Record again (or Stop / Pause) to end. Pressing Record while armed cancels. Works for audio and for MIDI (keyboard / Web MIDI).
- **Count-in**: the original behaviour: restart the loop, 1-bar count-in, record one pass.

Continuous audio takes are cut from a single mic stream and stored as 16-bit mono WAV (larger than the Opus takes of Count-in mode, but sample-aligned and gap-free across passes). Wear headphones: the mic will otherwise hear the loop.

**Latency.** Takes are shifted earlier by `baseLatency + outputLatency` (reported by the browser) plus a per-browser offset. Use the gauge button in the transport bar to nudge the offset in ms (0-300) or press **Calibrate latency**: it plays clicks through the speakers, records them with the mic and sets the offset from the measured round trip. Calibration needs audible speakers and a quiet room.

**Input metering & clipping.** An audio-thread `AudioWorklet` meters every microphone input channel independently (avoiding mono-downmix dilution and missed transients between animation frames), driving a color-coded headroom meter (`emerald → amber → rose`) with a sticky **`CLIP`** badge on both your contributor recording badge and the armed audio lane. After a take commits, JamSync also surfaces a non-blocking gain warning when **Count-in** mode's pre-encoding multi-channel input peak or **Continuous** mode's captured mono PCM reaches `≥ 0.99`.

## Session & Mixer Controls

- **Per-Track & Per-Subtrack Local Mute / Solo:** Toggle **`M`** or **`S`** on any contributor track (channel mute/solo) or individual subtrack lane (with smooth `10 ms` gain ramping, dimmed visuals on non-audible clips, and automatic cleanup if a muted or soloed lane is deleted) without affecting other musicians' playback.
- **Subtrack & Clip Management:** Owners can rename or delete their own subtracks, inline-rename any clip (double-click the clip name or click its pencil button), and toggle or switch between stacked takes on a lane.
- **Local 3-Tier Partner Mute Modes:** Use the **Partners** toggle in the presence bar (`Off` / `Mute All` / `Mute New` / `Mute Old`) to locally silence partner tracks or incoming clips without affecting other musicians' playback; toggling back restores clips cleanly.
- **8-Color Contributor Avatars:** Each of the 8 contributor color swatches maps 1:1 to a distinct color-matched character avatar in `ParentTrack` headers that animates during count-in and active recording.
- **In-App Version Changelog & Leave Protection:** Click the version badge in the transport bar to view the current release tag, diff stats, and commit changelog; active sessions also prompt before closing or reloading the tab.

## Sync (peer-to-peer)

No server is required; every member keeps a full copy of what the room has made.

- **Data model:** a Yjs `Y.Doc` per room, saved in the browser with `y-indexeddb` (loads offline; keyed by room, and by PR number on PR previews).
- **Peers:** [Trystero](https://github.com/dmotz/trystero) finds peers through a curated pool of 5 public Nostr relays (overridable via `VITE_NOSTR_RELAYS`), then Yjs updates and presence (Awareness) flow over end-to-end encrypted WebRTC. On join, peers swap state vectors and send each other whatever is missing (large document diffs above 4 MiB are automatically chunked within a bounded 24 MiB sync cap).
- **Audio:** takes are content-addressed. The SHA-256 of the recorded blob is stored in OPFS (`audio/<hash>`) and referenced from the clip as `audioHash`. Missing takes are requested from peers by hash, size-checked (25 MB max), and SHA-256 verified before they are stored; the clip shows "fetching…" meanwhile.
- **Optional server:** if `VITE_SERVER_URL` is set, `y-websocket` and audio upload run in addition to P2P for **open (unkeyed) rooms** only; private `#key=` rooms bypass the server and stay strictly end-to-end encrypted P2P with key-scoped local storage.
- **Dev/tests:** `?transport=bc` syncs tabs of one browser over `BroadcastChannel` (default in `pnpm dev`; use `?transport=nostr` there for real P2P). It is also the fallback if Trystero fails to load.
- **Private rooms & local history:** New sessions automatically prefill a collision-resistant room ID (`<adjective>-<noun>-<6-char>`) and generate a 128-bit `#key=<secret>` URL fragment (never sent to a server). It becomes the Trystero E2E room password **and** is hashed with `roomId` to derive an opaque Nostr `#x` signaling topic so `?room=`-only observers cannot monitor room presence or spam offers (preserved by the copy-link button). Returning visitors can pick from a dropdown of previously visited local sessions (discovered from `localStorage` and browser `IndexedDB`) or start a new room. Without a key, anyone who knows the room name can join.
- **TURN & IP privacy:** optionally configure `VITE_TURN_URLS` together with both `VITE_TURN_USERNAME` and `VITE_TURN_CREDENTIAL` for strict NATs (incomplete TURN configs are safely ignored to preserve the no-TURN fallback). When TURN is configured, setting `VITE_ICE_RELAY_ONLY=true` (or `?ice=relay`) forces `iceTransportPolicy: "relay"` so peers never expose direct IP addresses to one another.
- **Browser hardening:** production builds emit a strict `Content-Security-Policy` allowlisting only the configured Nostr relay origins (and `VITE_SERVER_URL` if set) alongside `Referrer-Policy: no-referrer`, and P2P handlers enforce strict frame size bounds and per-peer blob-serve cooldowns.

Limitations: peers must be online at the same time to exchange takes (nobody is hosting), and peers behind strict NATs need a TURN relay (configured via `VITE_TURN_URLS` / `JAMSYNC_TURN_URLS`).

## Security & Privacy

### How Nostr Relays Are Used (Signaling Only)

In serverless P2P mode, JamSync uses [Trystero](https://github.com/dmotz/trystero) to connect to a curated pool of 5 public Nostr relays (overridable via `VITE_NOSTR_RELAYS`):

- `wss://bucket.coracle.social`
- `wss://nostr.overmind.lol`
- `wss://relay.ditto.pub`
- `wss://relay.primal.net`
- `wss://relay.snort.social`

- **What crosses Nostr relays:** Only lightweight, ephemeral (`kind` 20000–29999) WebRTC matchmaking messages—hashed topic tags (`#x`), presence pings, and **AES-256-GCM encrypted** SDP offers, answers, and ICE candidates—signed by throwaway per-room keys.
- **What never touches Nostr relays:** Zero DAW state (tracks, clips, MIDI notes, display names, live drags) and zero audio recordings ever pass through Nostr. Once peers complete ICE/DTLS negotiation (using public STUN servers `stun.l.google.com:19302` and `stun.cloudflare.com:3478`, plus optional TURN), all Yjs updates and audio blobs travel directly peer-to-peer over **DTLS-encrypted WebRTC DataChannels**.

### Built-In Protections

- **Private `#key=` rooms (default):** New sessions generate a collision-resistant room slug and a 128-bit `#key=` URL fragment that is never sent to HTTP servers. `#key=` both derives the PBKDF2-SHA256 + HKDF + AES-256-GCM signaling key **and** hashes with `roomId` (`priv:<base64url>`) to hide the Nostr `#x` topic from `?room=`-only observers. Private rooms also isolate local `IndexedDB`/`BroadcastChannel` storage by key fingerprint and disable WebSocket sync and local audio uploads to `apps/server`; peer-supplied `audioUrl` values can still trigger HTTP audio downloads when a backend is configured.
- **Bounded P2P frames & abuse limits:** Trystero's `maxReceiveBytes` is capped at `25 MiB + 64 B` (matching `apps/server`), with per-channel limits (`64 KiB` state vectors/awareness, `4 MiB` single Yjs updates, `24 MiB` max chunked sync diffs across `2 MiB` chunks with a `48 MiB` global in-flight cap and 30s transfer expiry). Audio transfers enforce `1 B–25 MiB` bounds (including streaming byte caps on HTTP server reads, with immediate P2P fallback on non-retryable integrity or `4xx` errors) and SHA-256 digest checks before OPFS writes, decouple local OPFS lookups from the 256-slot remote fetch queue (with deferred promotion), and rate-limit blob serving via fail-closed per-peer cooldowns (`256`/peer, `512` global, 2s window) that never evict active entries.
- **Browser headers:** Production builds inject a `Content-Security-Policy` allowlisting `'self'`, `blob:` (for Tone.js Workers and `AudioWorklet`), and strictly the configured Nostr relay origins (plus `VITE_SERVER_URL` when set), alongside `<meta name="referrer" content="no-referrer" />`.

### Threat Model & Practical Caveats

- **IP address visibility:** Direct WebRTC reveals participant IP addresses to other peers in the room unless TURN (`VITE_TURN_URLS` + `VITE_TURN_USERNAME` + `VITE_TURN_CREDENTIAL`) and `VITE_ICE_RELAY_ONLY=true` (or `?ice=relay`) are enabled. Public Nostr relays and STUN servers also observe connection IPs and timestamps; self-hosting a relay via `VITE_NOSTR_RELAYS` removes third-party relay visibility.
- **Trusted-peer room model:** Track ownership checks in the UI are convenience guardrails rather than cryptographic ACLs—Yjs applies updates from any peer admitted to the room. Treat the full invite URL (`?room=...#key=...`) as a read/write capability link and share it only with trusted bandmates.
- **Local key storage & PR previews:** Saved room `#key=` secrets are persisted in browser `localStorage` (`jamsync_rooms`) for the Previous Sessions dropdown. GitHub Pages PR previews (`/pr-preview/pr-<N>/`) namespace their own storage keys and rooms, but share the same `outwebbed.github.io` browser origin as the main site.
- **Private-room version compatibility:** Because `v0.12.0` derives opaque `#key=` signaling topics (`priv:<hash>`), peers joining the same private `#key=` room must all run `v0.12.0` or newer (open rooms without `#key=` remain cross-version compatible).

## Room Persistence & Lifecycle

JamSync has **no room host or central owner**—every contributor who joins a room becomes an equal peer holding a full local replica of the session. **If the original creator leaves, the room continues to exist for everyone else**; only the creator's ephemeral online presence disappears while their tracks and clips remain intact.

### What Keeps a Room Alive

- **Every Peer's Browser (Local-First — GitHub Pages P2P & Server Modes):**
  - **Room state (`Y.Doc`):** Tracks, clips, MIDI notes, BPM, and loop length are saved locally per room in each member's browser via **IndexedDB** (`y-indexeddb`).
  - **Audio takes (WAV / WebM):** Takes recorded locally, received over P2P, or fetched from `apps/server` (`/api/audio/:clipId`) in open rooms are SHA-256 verified and cached by content hash in the browser's **OPFS** (`audio/<hash>`, falling back to memory when OPFS is unavailable or writing fails), so reloads continue playing seamlessly even if the server goes offline or restarts.
  - **Peer handoff:** Online peers sync the full Yjs CRDT state; any peer holding the requested audio hash in its local cache can answer `want(hash)` requests—it does not need to be the original recorder.
- **Optional Backend Server (`apps/server`, not used on static GitHub Pages):**
  - Holds the room's `Y.Doc` in RAM while any client is connected, plus a **30-minute idle TTL** after the last client disconnects, and saves uploaded audio takes on disk (`data/uploads/`) for HTTP fallback.
  - Even after the 30-minute idle TTL or a server restart, the first returning browser automatically re-syncs its IndexedDB copy back into the server.

### What to Expect Across Scenarios (Pure P2P / GitHub Pages)

| Scenario | Behavior |
|---|---|
| **Creator leaves while others stay online** | Everything persists seamlessly. Remaining peers keep jamming and serve the full room state and cached audio blobs to newcomers. |
| **Creator closes their tab *before* anyone else finishes downloading a new audio take** | The clip stays visible on the timeline as `fetching…` until the creator (or any peer that already received that hash) comes back online. |
| **Everyone leaves, then a past member rejoins later (same browser with retained storage)** | The browser restores its saved room state from **IndexedDB** and cached takes from **OPFS**, then syncs them to subsequent joiners. Takes it never downloaded, or stored only in memory, remain unavailable until a peer holding them rejoins. |
| **Everyone leaves, then a brand-new user (or Incognito tab) opens `?room=...` alone** | They see a fresh empty room until a prior member rejoins, at which point Yjs merges both states automatically. *(With `apps/server`, the server bridges up to 30 minutes of complete emptiness in memory.)* |

## Useful Scripts

```bash
# Using the local helper (no global pnpm needed)
./servelocal.sh dev        # or .\servelocal.ps1 dev (default with no args)
./servelocal.sh typecheck  # or .\servelocal.ps1 typecheck
./servelocal.sh build      # or .\servelocal.ps1 build

# Equivalent raw npx commands
npx -y pnpm@10.11.0 dev        # Run server + web concurrently
npx -y pnpm@10.11.0 typecheck  # Strict TypeScript check across all packages
npx -y pnpm@10.11.0 build      # Build shared, server, and web production bundles
```

## Deploy

The web app is a static build deployed with GitHub Pages from the `gh-pages` branch:

- **Main site:** every push to `main` publishes to the root of `gh-pages` (`.github/workflows/pages.yml`) at `https://outwebbed.github.io/JamSync/`.
- **PR previews:** every pull request gets a live preview at `https://outwebbed.github.io/JamSync/pr-preview/pr-<N>/`, removed when the PR closes (`.github/workflows/pr-preview.yml`). Previews share the site's origin, so browser storage is shared with the main site.
- **Server & P2P deploy variables:** GitHub Pages can't run the Hono/Yjs server. Configure optional repository variables under *Settings → Secrets and variables → Actions → Variables*:
  - `JAMSYNC_SERVER_URL` → `VITE_SERVER_URL` (optional backend base URL; set `JAMSYNC_CORS_ORIGIN` on the server to restrict allowed origins, default `*`).
  - `JAMSYNC_NOSTR_RELAYS` → `VITE_NOSTR_RELAYS` (optional comma-separated `wss://` relay list overriding the 5-relay default pool; rejects fragment-bearing URLs and updates the production CSP `connect-src` allowlist automatically).
  - `JAMSYNC_TURN_URLS`, `JAMSYNC_TURN_USERNAME`, `JAMSYNC_TURN_CREDENTIAL`, `JAMSYNC_ICE_RELAY_ONLY` → `VITE_TURN_*` / `VITE_ICE_RELAY_ONLY` (optional RFC 7065 `turn:`/`turns:` relay without `//` for strict NATs or relay-only IP privacy; **both** username and credential are required or TURN is safely skipped to preserve the no-TURN fallback. Note that `VITE_*` values are embedded in the static bundle, so use rate-limited or scoped TURN credentials).
- **URL query overrides:** `?room=<id>` joins a specific room (`#key=<secret>` enables E2E encryption & topic isolation), `?transport=bc|nostr` overrides P2P vs. same-browser `BroadcastChannel`, and `?ice=relay|all` overrides `VITE_ICE_RELAY_ONLY` when TURN is configured.
- In local dev, leave `VITE_SERVER_URL` unset and the Vite proxy is used.
