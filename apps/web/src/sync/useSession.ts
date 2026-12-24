import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_BPM,
  DEFAULT_LOOP_BARS,
  clampBpm,
  type Clip,
  type ContributorTrack,
  type SessionMeta,
  type Subtrack,
  type UserAwareness,
} from "@jamsync/shared";
import { audioEngine } from "../audio/engine";
import { clipAudio } from "../audio/clipAudio";
import { requestPersistentStorage } from "../audio/blobStore";
import { HAS_SERVER, resolveAudioUrl } from "../config";
import { JamSyncYjsClient, type SyncStatus } from "./yjsClient";

interface UseSessionOptions {
  roomId: string;
  roomKey: string;
  userId: string;
  userName: string;
  userColor: string;
  enabled: boolean;
}

function createId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function useSession({
  roomId,
  roomKey,
  userId,
  userName,
  userColor,
  enabled,
}: UseSessionOptions) {
  const clientRef = useRef<JamSyncYjsClient | null>(null);

  const [syncStatus, setSyncStatus] = useState<SyncStatus>({
    transport: "loading",
    peers: 0,
    server: HAS_SERVER && roomKey.length === 0 ? "connecting" : "off",
  });
  const [meta, setMeta] = useState<SessionMeta>({
    id: roomId,
    bpm: DEFAULT_BPM,
    loopBars: DEFAULT_LOOP_BARS,
  });
  const [tracks, setTracks] = useState<ContributorTrack[]>([]);
  const [subtracks, setSubtracks] = useState<Subtrack[]>([]);
  const [awarenessUsers, setAwarenessUsers] = useState<UserAwareness[]>([]);
  const [clips, setClips] = useState<Clip[]>([]);

  const ensureContributorTrackOnClient = useCallback(
    (client: JamSyncYjsClient) => {
      client.doc.transact(() => {
        if (!client.metaMap.has("bpm")) {
          client.metaMap.set("bpm", DEFAULT_BPM);
        }
        if (!client.metaMap.has("loopBars")) {
          client.metaMap.set("loopBars", DEFAULT_LOOP_BARS);
        }

        const existingTrack = client.tracksMap.get(userId);
        if (!existingTrack) {
          const midiSubId = createId("sub");
          const audioSubId = createId("sub");

          const newTrack: ContributorTrack = {
            id: userId,
            name: userName,
            color: userColor,
            volume: 0.9,
            muted: false,
            solo: false,
            isExpanded: true,
            subtrackIds: [midiSubId, audioSubId],
          };

          const midiSub: Subtrack = {
            id: midiSubId,
            parentId: userId,
            name: "PolySynth",
            type: "midi",
            clipIds: [],
          };
          const audioSub: Subtrack = {
            id: audioSubId,
            parentId: userId,
            name: "Mic / Instrument",
            type: "audio",
            clipIds: [],
          };

          client.tracksMap.set(userId, newTrack);
          if (!client.trackOrder.toArray().includes(userId)) {
            client.trackOrder.push([userId]);
          }
          client.subtracksMap.set(midiSubId, midiSub);
          client.subtracksMap.set(audioSubId, audioSub);
        } else if (
          existingTrack.name !== userName ||
          existingTrack.color !== userColor
        ) {
          client.tracksMap.set(userId, {
            ...existingTrack,
            name: userName,
            color: userColor,
          });
        }
      });
    },
    [userColor, userId, userName]
  );

  useEffect(() => {
    if (!enabled) return;

    requestPersistentStorage();
    const client = new JamSyncYjsClient(
      roomId,
      {
        userId,
        name: userName,
        color: userColor,
        isRecording: false,
        armedSubtrackId: null,
        inputLevel: 0,
        draggingClip: null,
      },
      roomKey
    );
    clientRef.current = client;

    const refreshStateFromDoc = () => {
      const nextMeta = client.getMeta();
      const nextTracks = client.getTracks();
      const nextSubtracks = client.getSubtracks();
      const nextClips = client.getClips();

      setMeta(nextMeta);
      setTracks(nextTracks);
      setSubtracks(nextSubtracks);
      setClips(nextClips);

      audioEngine.setBpm(nextMeta.bpm);
      audioEngine.setLoopBars(nextMeta.loopBars);
      // Hash-addressed takes get their blob: URL once local/peer bytes exist.
      audioEngine.syncClips(clipAudio.playable(nextClips));
    };

    const refreshAwareness = () => {
      setAwarenessUsers(client.getAllAwarenessUsers());
    };

    let ensured = false;
    let cancelled = false;
    const ensure = () => {
      if (ensured || cancelled) return;
      ensured = true;
      ensureContributorTrackOnClient(client);
      refreshStateFromDoc();
      refreshAwareness();
    };

    setSyncStatus(client.getStatus());
    const offStatus = client.onStatus(setSyncStatus);
    const offAudio = clipAudio.subscribe(refreshStateFromDoc);
    client.doc.on("update", refreshStateFromDoc);
    client.awareness.on("change", refreshAwareness);

    // Wait for IndexedDB. A returning member already has meta and can start at
    // once; a brand-new doc waits briefly for a peer/server so our defaults
    // don't race (and overwrite) the room's real BPM/loop length.
    let fallbackTimer = window.setTimeout(ensure, 2500); // IndexedDB never answered
    void client.ready.then(() => {
      if (cancelled) return;
      window.clearTimeout(fallbackTimer);
      refreshStateFromDoc();
      if (client.metaMap.has("bpm")) {
        ensure();
      } else {
        void client.whenRemoteSynced.then(ensure);
        fallbackTimer = window.setTimeout(ensure, 1000);
      }
    });

    refreshStateFromDoc();
    refreshAwareness();

    return () => {
      cancelled = true;
      window.clearTimeout(fallbackTimer);
      offStatus();
      offAudio();
      client.doc.off("update", refreshStateFromDoc);
      client.awareness.off("change", refreshAwareness);
      client.destroy();
      clientRef.current = null;
    };
  }, [enabled, ensureContributorTrackOnClient, roomId, roomKey, userColor, userId, userName]);

  const setBpm = useCallback((nextBpm: number) => {
    const safe = clampBpm(nextBpm);
    audioEngine.setBpm(safe);
    const client = clientRef.current;
    if (!client) return;
    client.doc.transact(() => {
      client.metaMap.set("bpm", safe);
    });
  }, []);

  const setLoopBars = useCallback((bars: number) => {
    audioEngine.setLoopBars(bars);
    const client = clientRef.current;
    if (!client) return;
    client.doc.transact(() => {
      client.metaMap.set("loopBars", bars);
    });
  }, []);

  const toggleTrackExpanded = useCallback((trackId: string) => {
    const client = clientRef.current;
    if (!client) return;
    const current = client.tracksMap.get(trackId);
    if (!current) return;
    client.doc.transact(() => {
      client.tracksMap.set(trackId, {
        ...current,
        isExpanded: !current.isExpanded,
      });
    });
  }, []);

  const addSubtrack = useCallback(
    (trackId: string, type: "audio" | "midi"): string | null => {
      const client = clientRef.current;
      if (!client || trackId !== userId) return null;
      const track = client.tracksMap.get(trackId);
      if (!track) return null;

      const subId = createId("sub");
      const existingCount = client
        .getSubtracks()
        .filter((s) => s.parentId === trackId && s.type === type).length;

      const newSub: Subtrack = {
        id: subId,
        parentId: trackId,
        name:
          type === "midi"
            ? `Synth ${existingCount + 1}`
            : `Audio ${existingCount + 1}`,
        type,
        clipIds: [],
      };

      client.doc.transact(() => {
        client.subtracksMap.set(subId, newSub);
        client.tracksMap.set(trackId, {
          ...track,
          isExpanded: true,
          subtrackIds: [...track.subtrackIds, subId],
        });
      });

      return subId;
    },
    [userId]
  );

  const renameSubtrack = useCallback(
    (subtrackId: string, name: string) => {
      const client = clientRef.current;
      const existing = client?.subtracksMap.get(subtrackId);
      const clean = name.trim().slice(0, 32);
      if (
        !client ||
        !existing ||
        existing.parentId !== userId ||
        clean.length === 0 ||
        existing.name === clean
      ) {
        return;
      }
      client.doc.transact(() => {
        client.subtracksMap.set(subtrackId, { ...existing, name: clean });
      });
    },
    [userId]
  );

  const deleteSubtrack = useCallback(
    (subtrackId: string): boolean => {
      const client = clientRef.current;
      const existing = client?.subtracksMap.get(subtrackId);
      if (!client || !existing || existing.parentId !== userId) return false;
      const track = client.tracksMap.get(userId);
      if (!track || track.subtrackIds.length <= 1) return false;

      const ownedAudioUrls: string[] = [];
      client.doc.transact(() => {
        const toDelete: string[] = [];
        client.clipsMap.forEach((clip, clipId) => {
          if (clip.subtrackId === subtrackId && clip.ownerId === userId) {
            toDelete.push(clipId);
            if (
              clip.type === "audio" &&
              clip.audioUrl &&
              !clip.audioUrl.startsWith("blob:")
            ) {
              ownedAudioUrls.push(clip.audioUrl);
            }
          }
        });
        for (const clipId of toDelete) {
          client.clipsMap.delete(clipId);
        }
        client.subtracksMap.delete(subtrackId);
        client.tracksMap.set(userId, {
          ...track,
          subtrackIds: track.subtrackIds.filter((id) => id !== subtrackId),
        });
      });

      if (HAS_SERVER && roomKey.length === 0) {
        for (const audioUrl of ownedAudioUrls) {
          void fetch(resolveAudioUrl(audioUrl), { method: "DELETE" }).catch(
            () => undefined
          );
        }
      }

      return true;
    },
    [roomKey, userId]
  );

  /** Add a clip; `muteClipIds` (own clips) are muted in the same transaction. */
  const addClip = useCallback((clip: Clip, muteClipIds: string[] = []): boolean => {
    const client = clientRef.current;
    if (!client) return false;
    const stampedClip: Clip =
      clip.createdAt === undefined ? { ...clip, createdAt: Date.now() } : clip;
    let added = false;
    client.doc.transact(() => {
      const sub = client.subtracksMap.get(stampedClip.subtrackId);
      if (!sub) return;
      for (const id of muteClipIds) {
        const prev = client.clipsMap.get(id);
        // Already-muted passes are left alone: no rewrite, no traffic.
        if (prev && prev.ownerId === clip.ownerId && !prev.muted) {
          client.clipsMap.set(id, { ...prev, muted: true });
        }
      }
      client.clipsMap.set(stampedClip.id, stampedClip);
      if (!sub.clipIds.includes(stampedClip.id)) {
        client.subtracksMap.set(sub.id, {
          ...sub,
          clipIds: [...sub.clipIds, stampedClip.id],
        });
      }
      added = true;
    });
    return added;
  }, []);

  const setClipMuted = useCallback(
    (clipId: string, muted: boolean) => {
      const client = clientRef.current;
      const existing = client?.clipsMap.get(clipId);
      if (!client || !existing || existing.ownerId !== userId) return;
      client.doc.transact(() => {
        client.clipsMap.set(clipId, { ...existing, muted });
      });
    },
    [userId]
  );

  /** Mute/unmute several own takes at once; only changed clips are written. */
  const setClipsMuted = useCallback(
    (changes: Record<string, boolean>) => {
      const client = clientRef.current;
      if (!client) return;
      client.doc.transact(() => {
        for (const [id, muted] of Object.entries(changes)) {
          const existing = client.clipsMap.get(id);
          if (!existing || existing.ownerId !== userId) continue;
          if (Boolean(existing.muted) === muted) continue;
          client.clipsMap.set(id, { ...existing, muted });
        }
      });
    },
    [userId]
  );

  /** Attach the server copy of a take once its upload finishes. */
  const setClipAudioUrl = useCallback(
    (clipId: string, audioUrl: string) => {
      const client = clientRef.current;
      const existing = client?.clipsMap.get(clipId);
      if (!client || !existing || existing.ownerId !== userId) return;
      client.doc.transact(() => {
        client.clipsMap.set(clipId, { ...existing, audioUrl });
      });
    },
    [userId]
  );

  const renameClip = useCallback(
    (clipId: string, name: string) => {
      const client = clientRef.current;
      const existing = client?.clipsMap.get(clipId);
      const clean = name.trim().slice(0, 48);
      if (
        !client ||
        !existing ||
        existing.ownerId !== userId ||
        clean.length === 0 ||
        existing.name === clean
      ) {
        return;
      }
      client.doc.transact(() => {
        client.clipsMap.set(clipId, { ...existing, name: clean });
      });
    },
    [userId]
  );

  const moveClip = useCallback(
    (clipId: string, newStartBeat: number) => {
      const client = clientRef.current;
      if (!client) return;
      const existing = client.clipsMap.get(clipId);
      if (!existing || existing.ownerId !== userId) return;
      client.doc.transact(() => {
        client.clipsMap.set(clipId, {
          ...existing,
          startBeat: newStartBeat,
        });
      });
    },
    [userId]
  );

  const deleteClip = useCallback(
    (clipId: string) => {
      const client = clientRef.current;
      if (!client) return;
      const existing = client.clipsMap.get(clipId);
      if (!existing || existing.ownerId !== userId) return;

      client.doc.transact(() => {
        client.clipsMap.delete(clipId);
        const sub = client.subtracksMap.get(existing.subtrackId);
        if (sub) {
          client.subtracksMap.set(sub.id, {
            ...sub,
            clipIds: sub.clipIds.filter((id) => id !== clipId),
          });
        }
      });

      // Best-effort server blob cleanup for open-room audio clips only
      if (
        HAS_SERVER &&
        roomKey.length === 0 &&
        existing.type === "audio" &&
        existing.audioUrl &&
        !existing.audioUrl.startsWith("blob:")
      ) {
        void fetch(resolveAudioUrl(existing.audioUrl), { method: "DELETE" }).catch(
          () => undefined
        );
      }
    },
    [roomKey, userId]
  );

  const updateAwareness = useCallback((patch: Partial<UserAwareness>) => {
    clientRef.current?.updateAwareness(patch);
  }, []);

  return {
    syncStatus,
    meta,
    tracks,
    subtracks,
    clips,
    awarenessUsers,
    setBpm,
    setLoopBars,
    toggleTrackExpanded,
    addSubtrack,
    renameSubtrack,
    deleteSubtrack,
    addClip,
    setClipMuted,
    setClipsMuted,
    setClipAudioUrl,
    renameClip,
    moveClip,
    deleteClip,
    updateAwareness,
  };
}
