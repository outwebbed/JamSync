/// <reference types="vite/client" />

interface ReleaseCommit {
  readonly hash: string;
  readonly subject: string;
  readonly author: string;
  readonly date: string;
}

interface ReleaseFileStat {
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
}

interface AppReleaseInfo {
  readonly version: string;
  readonly currentTag: string | null;
  readonly currentTagDate: string | null;
  readonly previousTag: string | null;
  readonly previousTagDate: string | null;
  readonly repoUrl: string | null;
  readonly compareUrl: string | null;
  readonly commits: readonly ReleaseCommit[];
  readonly diffStat: ReleaseFileStat | null;
}

declare const __APP_VERSION__: string;
declare const __RELEASE_INFO__: AppReleaseInfo;

interface ImportMetaEnv {
  /** Base URL of the JamSync server, e.g. https://jamsync.example.com. Unset = dev proxy / solo mode. */
  readonly VITE_SERVER_URL?: string;
  /** Optional comma-separated list of Nostr WebSocket relay URLs overriding the default curated pool. */
  readonly VITE_NOSTR_RELAYS?: string;
  /** Optional comma-separated TURN relay URLs (`turn:` / `turns:`) for strict NATs or IP privacy. */
  readonly VITE_TURN_URLS?: string;
  /** Optional TURN server username (required with VITE_TURN_CREDENTIAL; bundled client-side — use ephemeral/rate-limited credentials). */
  readonly VITE_TURN_USERNAME?: string;
  /** Optional TURN server credential (required with VITE_TURN_USERNAME; bundled client-side — use ephemeral/rate-limited credentials). */
  readonly VITE_TURN_CREDENTIAL?: string;
  /** Set to `"true"` to force `iceTransportPolicy: "relay"` when TURN is configured (hides peer IPs). */
  readonly VITE_ICE_RELAY_ONLY?: string;
}
