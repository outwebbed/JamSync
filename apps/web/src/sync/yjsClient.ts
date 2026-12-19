import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import {
  DEFAULT_BPM,
  DEFAULT_LOOP_BARS,
  type Clip,
  type ContributorTrack,
  type SessionMeta,
  type Subtrack,
  type UserAwareness,
} from "@jamsync/shared";

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

function resolveWebSocketBaseUrl(): string {
  const envUrl = import.meta.env.VITE_WS_URL as string | undefined;
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.replace(/\/+$/, "");
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/yjs`;
}

export class JamSyncYjsClient {
  readonly doc: Y.Doc;
  readonly provider: WebsocketProvider;
  readonly roomId: string;

  readonly metaMap: Y.Map<unknown>;
  readonly tracksMap: Y.Map<ContributorTrack>;
  readonly trackOrder: Y.Array<string>;
  readonly subtracksMap: Y.Map<Subtrack>;
  readonly clipsMap: Y.Map<Clip>;

  private localAwarenessState: UserAwareness;
  private lastLevelBroadcastMs = 0;

  constructor(roomId: string, initialUser: UserAwareness) {
    this.roomId = roomId;
    this.localAwarenessState = { ...initialUser };

    this.doc = new Y.Doc();
    this.metaMap = this.doc.getMap<unknown>("meta");
    this.tracksMap = this.doc.getMap<ContributorTrack>("tracks");
    this.trackOrder = this.doc.getArray<string>("trackOrder");
    this.subtracksMap = this.doc.getMap<Subtrack>("subtracks");
    this.clipsMap = this.doc.getMap<Clip>("clips");

    const wsUrl = resolveWebSocketBaseUrl();
    this.provider = new WebsocketProvider(wsUrl, roomId, this.doc, {
      connect: true,
    });

    this.provider.awareness.setLocalState(this.localAwarenessState);
  }

  getMeta(): SessionMeta {
    const bpmVal = this.metaMap.get("bpm");
    const loopBarsVal = this.metaMap.get("loopBars");
    return {
      id: this.roomId,
      bpm: typeof bpmVal === "number" ? bpmVal : DEFAULT_BPM,
      loopBars:
        typeof loopBarsVal === "number" ? loopBarsVal : DEFAULT_LOOP_BARS,
    };
  }

  getTracks(): ContributorTrack[] {
    const orderedIds = this.trackOrder.toArray();
    const seen = new Set<string>();
    const result: ContributorTrack[] = [];

    for (const id of orderedIds) {
      if (seen.has(id)) continue;
      const track = this.tracksMap.get(id);
      if (track) {
        seen.add(id);
        result.push(track);
      }
    }

    // Include any tracks added concurrently that weren't in trackOrder yet
    this.tracksMap.forEach((track, id) => {
      if (!seen.has(id)) {
        seen.add(id);
        result.push(track);
      }
    });

    return result;
  }

  getSubtracks(): Subtrack[] {
    const list: Subtrack[] = [];
    this.subtracksMap.forEach((sub) => list.push(sub));
    return list;
  }

  getClips(): Clip[] {
    const list: Clip[] = [];
    this.clipsMap.forEach((clip) => list.push(clip));
    return list;
  }

  getAllAwarenessUsers(): UserAwareness[] {
    const users: UserAwareness[] = [];
    this.provider.awareness.getStates().forEach((state) => {
      const candidate = state as Partial<UserAwareness> | null;
      if (candidate && typeof candidate.userId === "string") {
        users.push({
          userId: candidate.userId,
          name: candidate.name ?? "Musician",
          color: candidate.color ?? "#38bdf8",
          isRecording: Boolean(candidate.isRecording),
          armedSubtrackId: candidate.armedSubtrackId ?? null,
          inputLevel:
            typeof candidate.inputLevel === "number" ? candidate.inputLevel : 0,
          draggingClip: candidate.draggingClip ?? null,
        });
      }
    });
    return users;
  }

  /**
   * Ephemeral presence update (30-60 fps for drags; throttled ~25 fps for input levels).
   * Never mutates Y.Doc.
   */
  updateAwareness(patch: Partial<UserAwareness>): void {
    const isLevelOnly =
      Object.keys(patch).length === 1 && "inputLevel" in patch;

    if (isLevelOnly) {
      const now = performance.now();
      if (now - this.lastLevelBroadcastMs < 40) {
        return;
      }
      this.lastLevelBroadcastMs = now;
    }

    this.localAwarenessState = {
      ...this.localAwarenessState,
      ...patch,
    };
    this.provider.awareness.setLocalState(this.localAwarenessState);
  }

  destroy(): void {
    try {
      this.provider.awareness.setLocalState(null);
      this.provider.disconnect();
      this.provider.destroy();
      this.doc.destroy();
    } catch {
      // Ignore teardown errors
    }
  }
}
