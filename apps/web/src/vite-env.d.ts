/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Base URL of the JamSync server, e.g. https://jamsync.example.com. Unset = dev proxy / solo mode. */
  readonly VITE_SERVER_URL?: string;
}
