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
  /** Optional comma-separated list of Nostr WebSocket relay URLs overriding the default Trystero pool. */
  readonly VITE_NOSTR_RELAYS?: string;
}
