import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_BPM,
  DEFAULT_LOOP_BARS,
  DEFAULT_SESSION_MODE,
  buildAppendedSyncLoopClips,
  clampBpm,
  clampQuantizeSwing,
  getClipLoopStartBeats,
  getClipSourceDurationBeats,
  getClipSourceOffsetBeats,
  maxFreeJamBars,
  parseSessionMode,
  quantizeMidiNotes,
  totalLoopBeats,
  type AppendLoopPlacement,
  type AppendLoopRepeats,
  type Clip,
  type ClipResizePatch,
  type ContributorTrack,
  type MidiQuantizeGrid,
  type SessionMeta,
  type SessionMode,
  type Subtrack,
  type UserAwareness,
} from "@jamsync/shared";
import { audioEngine } from "../audio/engine";
import { clipAudio } from "../audio/clipAudio";
import { continuousRecorder } from "../audio/continuousRecord";
import { requestPersistentStorage } from "../audio/blobStore";
import { HAS_SERVER, resolveAudioUrl } from "../config";
import type { ParsedProjectBundle } from "./projectArchive";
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
  const importedClipIdsRef = useRef<Set<string>>(new Set());
  const modeTransitioningRef = useRef(false);

  const [syncStatus, setSyncStatus] = useState<SyncStatus>({
    transport: "loading",
    peers: 0,
    server: HAS_SERVER && roomKey.length === 0 ? "connecting" : "off",
  });
  const [meta, setMeta] = useState<SessionMeta>({
    id: roomId,
    bpm: DEFAULT_BPM,
    loopBars: DEFAULT_LOOP_BARS,
    mode: DEFAULT_SESSION_MODE,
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
        if (!client.metaMap.has("mode")) {
          client.metaMap.set("mode", DEFAULT_SESSION_MODE);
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
      const nextMode = parseSessionMode(nextMeta.mode);
      if (
        nextMode !== audioEngine.getSessionMode() &&
        continuousRecorder.phase !== "idle"
      ) {
        // Remote mode switch arrived mid-recording: finalize the active local
        // recording cleanly under its original mode before reconfiguring transport
        // so chunk/loop boundaries are never stranded.
        if (!modeTransitioningRef.current) {
          modeTransitioningRef.current = true;
          void continuousRecorder.stop().finally(() => {
            modeTransitioningRef.current = false;
            if (clientRef.current !== client) return;
            const latestMeta = client.getMeta();
            audioEngine.setBpm(latestMeta.bpm);
            audioEngine.setLoopBars(latestMeta.loopBars);
            audioEngine.setSessionMode(parseSessionMode(latestMeta.mode));
            audioEngine.syncClips(clipAudio.playable(client.getClips()));
          });
        }
        audioEngine.syncClips(clipAudio.playable(nextClips));
        return;
      }
      audioEngine.setSessionMode(nextMode);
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
      importedClipIdsRef.current.clear();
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

  const setSessionMode = useCallback((mode: SessionMode) => {
    const safeMode = parseSessionMode(mode);
    audioEngine.setSessionMode(safeMode);
    const client = clientRef.current;
    if (!client) return;
    client.doc.transact(() => {
      client.metaMap.set("mode", safeMode);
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

      const ownedAudioEntries: Array<{ url: string; hash?: string }> = [];
      const survivingUrls = new Set<string>();
      const survivingHashes = new Set<string>();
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
              ownedAudioEntries.push({
                url: clip.audioUrl,
                hash: clip.audioHash,
              });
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
        client.clipsMap.forEach((other) => {
          if (other.audioUrl) survivingUrls.add(other.audioUrl);
          if (other.audioHash) survivingHashes.add(other.audioHash);
        });
      });

      if (HAS_SERVER && roomKey.length === 0) {
        const deletedUrls = new Set<string>();
        for (const item of ownedAudioEntries) {
          if (
            deletedUrls.has(item.url) ||
            survivingUrls.has(item.url) ||
            (item.hash && survivingHashes.has(item.hash))
          ) {
            continue;
          }
          deletedUrls.add(item.url);
          void fetch(resolveAudioUrl(item.url), { method: "DELETE" }).catch(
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

  /**
   * Attach the server copy of a take once its upload finishes, propagating it to
   * any surviving sibling split clips that share the same source `audioHash`.
   */
  const setClipAudioUrl = useCallback(
    (clipId: string, audioUrl: string, audioHash?: string) => {
      const client = clientRef.current;
      if (!client) return;
      const existing = client.clipsMap.get(clipId);
      const targetHash = audioHash ?? existing?.audioHash;
      let attachedCount = 0;

      client.doc.transact(() => {
        if (existing && existing.ownerId === userId) {
          client.clipsMap.set(clipId, { ...existing, audioUrl });
          attachedCount += 1;
        }
        if (targetHash) {
          client.clipsMap.forEach((other, otherId) => {
            if (
              otherId !== clipId &&
              other.ownerId === userId &&
              other.type === "audio" &&
              other.audioHash === targetHash &&
              !other.audioUrl
            ) {
              client.clipsMap.set(otherId, { ...other, audioUrl });
              attachedCount += 1;
            }
          });
        }
      });

      // If every clip referencing this upload was deleted before the upload
      // completed, clean up the orphaned server copy.
      if (
        attachedCount === 0 &&
        HAS_SERVER &&
        roomKey.length === 0 &&
        !audioUrl.startsWith("blob:")
      ) {
        void fetch(resolveAudioUrl(audioUrl), { method: "DELETE" }).catch(
          () => undefined
        );
      }
    },
    [roomKey, userId]
  );

  /**
   * Attach a server URL specifically to a clip created by `importProject()` in
   * this tab (supporting preserve-mode imports without weakening edit ownership).
   */
  const setImportedClipAudioUrl = useCallback(
    (clipId: string, audioUrl: string) => {
      if (!importedClipIdsRef.current.has(clipId)) return;
      const client = clientRef.current;
      const existing = client?.clipsMap.get(clipId);
      if (!client || !existing) return;
      client.doc.transact(() => {
        client.clipsMap.set(clipId, { ...existing, audioUrl });
      });
    },
    []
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

  const resizeClip = useCallback(
    (clipId: string, patch: ClipResizePatch) => {
      const client = clientRef.current;
      if (!client) return;
      const existing = client.clipsMap.get(clipId);
      if (!existing || existing.ownerId !== userId) return;

      const rawLoopBars = client.metaMap.get("loopBars");
      const rawBpm = client.metaMap.get("bpm");
      const mode = parseSessionMode(client.metaMap.get("mode"));
      const safeBpm = clampBpm(
        typeof rawBpm === "number" && Number.isFinite(rawBpm)
          ? rawBpm
          : DEFAULT_BPM
      );
      const effectiveBars =
        mode === "freejam"
          ? maxFreeJamBars(safeBpm)
          : typeof rawLoopBars === "number" && Number.isFinite(rawLoopBars)
            ? rawLoopBars
            : DEFAULT_LOOP_BARS;
      const loopLen = totalLoopBeats(effectiveBars);
      const sourceDurationBeats = Number(
        Math.max(
          0.25,
          existing.sourceDurationBeats ?? patch.sourceDurationBeats ?? existing.durationBeats
        ).toFixed(4)
      );
      const sourceOffsetBeats = Number(
        Math.max(
          0,
          Math.min(Math.max(0, sourceDurationBeats - 0.25), patch.sourceOffsetBeats)
        ).toFixed(4)
      );
      const startBeat = Number(
        Math.max(0, Math.min(Math.max(0, loopLen - 0.25), patch.startBeat)).toFixed(4)
      );
      const durationBeats = Number(
        Math.max(0.25, Math.min(loopLen - startBeat, patch.durationBeats)).toFixed(4)
      );

      const prevOffset = getClipSourceOffsetBeats(existing);
      const offsetChanged = Math.abs(sourceOffsetBeats - prevOffset) > 1e-4;
      const { sourceLoopStartBeats: prevLoopStart, ...baseWithoutLoopStart } = existing;

      client.doc.transact(() => {
        client.clipsMap.set(clipId, {
          ...baseWithoutLoopStart,
          startBeat,
          durationBeats,
          sourceOffsetBeats,
          sourceDurationBeats,
          ...(!offsetChanged && prevLoopStart !== undefined
            ? { sourceLoopStartBeats: prevLoopStart }
            : {}),
        });
      });
    },
    [userId]
  );

  const quantizeClip = useCallback(
    (clipId: string, grid: MidiQuantizeGrid | null, swingPct?: number) => {
      const client = clientRef.current;
      if (!client) return;
      const existing = client.clipsMap.get(clipId);
      if (
        !existing ||
        existing.ownerId !== userId ||
        existing.type !== "midi" ||
        !existing.midiNotes ||
        existing.midiNotes.length === 0
      ) {
        return;
      }

      if (grid === null) {
        if (
          !existing.quantizeGrid &&
          !existing.quantizeSwing &&
          !existing.originalMidiNotes
        ) {
          return;
        }
        const restored = existing.originalMidiNotes ?? existing.midiNotes;
        const {
          quantizeGrid: _g,
          quantizeSwing: _s,
          originalMidiNotes: _o,
          ...rest
        } = existing;
        client.doc.transact(() => {
          client.clipsMap.set(clipId, {
            ...rest,
            midiNotes: restored,
          });
        });
        return;
      }

      const nextSwing = clampQuantizeSwing(
        swingPct !== undefined ? swingPct : (existing.quantizeSwing ?? 0)
      );
      if (
        existing.quantizeGrid === grid &&
        (existing.quantizeSwing ?? 0) === nextSwing
      ) {
        return;
      }

      const sourceNotes = existing.originalMidiNotes ?? existing.midiNotes;
      const quantized = quantizeMidiNotes(
        sourceNotes,
        grid,
        getClipSourceDurationBeats(existing),
        nextSwing
      );
      const { quantizeSwing: _prevSwing, ...base } = existing;
      client.doc.transact(() => {
        client.clipsMap.set(clipId, {
          ...base,
          midiNotes: quantized,
          quantizeGrid: grid,
          ...(nextSwing > 0 ? { quantizeSwing: nextSwing } : {}),
          originalMidiNotes: sourceNotes,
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

      let stillReferenced = false;
      client.doc.transact(() => {
        client.clipsMap.delete(clipId);
        const sub = client.subtracksMap.get(existing.subtrackId);
        if (sub) {
          client.subtracksMap.set(sub.id, {
            ...sub,
            clipIds: sub.clipIds.filter((id) => id !== clipId),
          });
        }
        if (existing.type === "audio" && (existing.audioUrl || existing.audioHash)) {
          client.clipsMap.forEach((other) => {
            if (
              (existing.audioUrl && other.audioUrl === existing.audioUrl) ||
              (existing.audioHash && other.audioHash === existing.audioHash)
            ) {
              stillReferenced = true;
            }
          });
        }
      });

      // Best-effort server blob cleanup for open-room audio clips only when no
      // sibling split clip still references the same audio URL or source hash.
      if (
        !stillReferenced &&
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

  /**
   * Atomically replace one or more owned clips on a subtrack with new clip(s)
   * (used by Clip Split and Clip Merge so peers never observe partial states).
   * Optional `guards` reject stale async merges if source clips or tempo changed.
   */
  const replaceClipsOnSubtrack = useCallback(
    (
      subtrackId: string,
      removeClipIds: string[],
      insertClips: Clip[],
      guards?: {
        expectedClips?: readonly Clip[];
        expectedBpm?: number;
      }
    ): boolean => {
      const client = clientRef.current;
      if (!client || removeClipIds.length === 0 || insertClips.length === 0) {
        return false;
      }
      const sub = client.subtracksMap.get(subtrackId);
      if (!sub || sub.parentId !== userId) return false;

      const removeSet = new Set(removeClipIds);
      const expectedById = new Map(
        (guards?.expectedClips ?? []).map((c) => [c.id, c])
      );
      const removedAudioEntries: Array<{ url: string; hash?: string }> = [];

      const now = Date.now();
      const stamped = insertClips.map((c) =>
        c.createdAt === undefined ? { ...c, createdAt: now } : c
      );

      let committed = false;
      const stillReferencedUrls = new Set<string>();
      const stillReferencedHashes = new Set<string>();

      client.doc.transact(() => {
        const currentSub = client.subtracksMap.get(subtrackId);
        if (!currentSub || currentSub.parentId !== userId) return;

        if (guards?.expectedBpm !== undefined) {
          const rawBpm = client.metaMap.get("bpm");
          const currentBpm = clampBpm(
            typeof rawBpm === "number" && Number.isFinite(rawBpm)
              ? rawBpm
              : DEFAULT_BPM
          );
          if (currentBpm !== clampBpm(guards.expectedBpm)) {
            return;
          }
        }

        for (const id of removeSet) {
          const existing = client.clipsMap.get(id);
          if (
            !existing ||
            existing.ownerId !== userId ||
            existing.subtrackId !== subtrackId
          ) {
            return;
          }
          const expected = expectedById.get(id);
          if (expected) {
            if (
              existing.type !== expected.type ||
              Boolean(existing.muted) !== Boolean(expected.muted) ||
              Math.abs(existing.startBeat - expected.startBeat) > 1e-4 ||
              Math.abs(existing.durationBeats - expected.durationBeats) > 1e-4 ||
              Math.abs(
                getClipSourceOffsetBeats(existing) -
                  getClipSourceOffsetBeats(expected)
              ) > 1e-4 ||
              Math.abs(
                getClipLoopStartBeats(existing) - getClipLoopStartBeats(expected)
              ) > 1e-4 ||
              Math.abs(
                getClipSourceDurationBeats(existing) -
                  getClipSourceDurationBeats(expected)
              ) > 1e-4 ||
              (existing.audioHash ?? "") !== (expected.audioHash ?? "")
            ) {
              return;
            }
          }
          if (
            existing.type === "audio" &&
            existing.audioUrl &&
            !existing.audioUrl.startsWith("blob:")
          ) {
            removedAudioEntries.push({
              url: existing.audioUrl,
              hash: existing.audioHash,
            });
          }
        }

        for (const id of removeSet) {
          client.clipsMap.delete(id);
        }
        for (const clip of stamped) {
          client.clipsMap.set(clip.id, clip);
        }
        const remainingIds = currentSub.clipIds.filter((id) => !removeSet.has(id));
        const insertedIds = stamped.map((c) => c.id);
        const nextIds = Array.from(new Set([...remainingIds, ...insertedIds]));
        client.subtracksMap.set(subtrackId, {
          ...currentSub,
          clipIds: nextIds,
        });

        if (removedAudioEntries.length > 0) {
          client.clipsMap.forEach((c) => {
            if (c.audioUrl) stillReferencedUrls.add(c.audioUrl);
            if (c.audioHash) stillReferencedHashes.add(c.audioHash);
          });
        }
        committed = true;
      });

      if (committed && HAS_SERVER && roomKey.length === 0) {
        const deletedUrls = new Set<string>();
        for (const item of removedAudioEntries) {
          if (
            deletedUrls.has(item.url) ||
            stillReferencedUrls.has(item.url) ||
            (item.hash && stillReferencedHashes.has(item.hash))
          ) {
            continue;
          }
          deletedUrls.add(item.url);
          void fetch(resolveAudioUrl(item.url), { method: "DELETE" }).catch(
            () => undefined
          );
        }
      }

      return committed;
    },
    [roomKey, userId]
  );

  const updateAwareness = useCallback((patch: Partial<UserAwareness>) => {
    clientRef.current?.updateAwareness(patch);
  }, []);

  const importProject = useCallback(
    async ({
      bundle,
      ownershipMode,
      applyTempoAndLoop,
    }: {
      bundle: ParsedProjectBundle;
      ownershipMode: "claim" | "preserve";
      applyTempoAndLoop: boolean;
    }): Promise<{
      importedClips: number;
      importedAudio: number;
      uploadedAudioClips: Array<{ clipId: string; blob: Blob }>;
    }> => {
      const client = clientRef.current;
      if (!client) {
        return { importedClips: 0, importedAudio: 0, uploadedAudioClips: [] };
      }

      // 1. Hydrate OPFS before committing clips to Yjs so playback and peer
      //    `want(hash)` serving work immediately without a "fetching..." flash.
      let importedAudio = 0;
      for (const blob of bundle.audioBlobs.values()) {
        await clipAudio.addLocal(blob);
        importedAudio += 1;
      }

      const uploadedAudioClips: Array<{ clipId: string; blob: Blob }> = [];
      let importedClips = 0;

      // 2. Commit remapped tracks, subtracks, and clips in one atomic Yjs transaction.
      client.doc.transact(() => {
        const { manifest } = bundle;
        if (applyTempoAndLoop) {
          const safeBpm = clampBpm(manifest.meta.bpm);
          const nextMode = parseSessionMode(manifest.meta.mode);
          client.metaMap.set("bpm", safeBpm);
          client.metaMap.set("loopBars", manifest.meta.loopBars);
          client.metaMap.set("mode", nextMode);
          audioEngine.setBpm(safeBpm);
          audioEngine.setLoopBars(manifest.meta.loopBars);
          audioEngine.setSessionMode(nextMode);
        }

        const sourceTrackById = new Map(
          manifest.tracks.map((t) => [t.id, t])
        );
        const subtrackIdMap = new Map<string, string>();
        const ownerByNewSubtrackId = new Map<string, string>();
        const existingOrder = client.trackOrder.toArray();

        if (ownershipMode === "claim") {
          let myTrack = client.tracksMap.get(userId);
          if (!myTrack) {
            myTrack = {
              id: userId,
              name: userName || "Musician",
              color: userColor,
              volume: 0.9,
              muted: false,
              solo: false,
              isExpanded: true,
              subtrackIds: [],
            };
          }
          const addedSubIds: string[] = [];

          for (const srcSub of manifest.subtracks) {
            const newSubId = createId("sub");
            const srcTrack = sourceTrackById.get(srcSub.parentId);
            const prefixNeeded =
              manifest.tracks.length > 1 &&
              srcTrack &&
              srcTrack.name.trim().toLowerCase() !==
                myTrack.name.trim().toLowerCase();
            const rawName = prefixNeeded
              ? `${srcTrack.name} · ${srcSub.name}`
              : srcSub.name;
            const newSub: Subtrack = {
              id: newSubId,
              parentId: userId,
              name: rawName.slice(0, 32),
              type: srcSub.type,
              clipIds: [],
            };
            client.subtracksMap.set(newSubId, newSub);
            subtrackIdMap.set(srcSub.id, newSubId);
            ownerByNewSubtrackId.set(newSubId, userId);
            addedSubIds.push(newSubId);
          }

          if (addedSubIds.length > 0) {
            client.tracksMap.set(userId, {
              ...myTrack,
              isExpanded: true,
              subtrackIds: [...myTrack.subtrackIds, ...addedSubIds],
            });
            if (!existingOrder.includes(userId)) {
              client.trackOrder.push([userId]);
            }
          }
        } else {
          const trackIdMap = new Map<string, string>();
          for (const srcTrack of manifest.tracks) {
            const newTrackId = createId("imported");
            trackIdMap.set(srcTrack.id, newTrackId);
            const newSubIds: string[] = [];

            for (const srcSub of manifest.subtracks.filter(
              (s) => s.parentId === srcTrack.id
            )) {
              const newSubId = createId("sub");
              client.subtracksMap.set(newSubId, {
                id: newSubId,
                parentId: newTrackId,
                name: srcSub.name.slice(0, 32),
                type: srcSub.type,
                clipIds: [],
              });
              subtrackIdMap.set(srcSub.id, newSubId);
              ownerByNewSubtrackId.set(newSubId, newTrackId);
              newSubIds.push(newSubId);
            }

            if (newSubIds.length === 0) continue;
            client.tracksMap.set(newTrackId, {
              ...srcTrack,
              id: newTrackId,
              isExpanded: true,
              subtrackIds: newSubIds,
            });
            client.trackOrder.push([newTrackId]);
          }
        }

        for (const srcClip of manifest.clips) {
          const mappedSubId = subtrackIdMap.get(srcClip.subtrackId);
          if (!mappedSubId) continue;
          const mappedOwnerId = ownerByNewSubtrackId.get(mappedSubId);
          if (!mappedOwnerId) continue;
          const sub = client.subtracksMap.get(mappedSubId);
          if (!sub) continue;

          const newClipId = createId("clip");
          const { audioUrl: _stripUrl, ...cleanClip } = srcClip;
          const newClip: Clip = {
            ...cleanClip,
            id: newClipId,
            subtrackId: mappedSubId,
            ownerId: mappedOwnerId,
            createdAt: Date.now(),
          };
          client.clipsMap.set(newClipId, newClip);
          client.subtracksMap.set(mappedSubId, {
            ...sub,
            clipIds: [...sub.clipIds, newClipId],
          });
          importedClips += 1;

          if (newClip.type === "audio" && newClip.audioHash) {
            const blob = bundle.audioBlobs.get(newClip.audioHash);
            if (blob) {
              importedClipIdsRef.current.add(newClipId);
              uploadedAudioClips.push({ clipId: newClipId, blob });
            }
          }
        }
      });

      return { importedClips, importedAudio, uploadedAudioClips };
    },
    [userColor, userId, userName]
  );

  /**
   * Atomically snapshot the current SyncLoop section into a linear FreeJam
   * arrangement (zero-copy reusing existing audio hashes and preserving every
   * contributor's original track & subtrack ownership).
   */
  const appendSyncLoopToFreeJam = useCallback(
    (options: {
      repeats: AppendLoopRepeats;
      placement: AppendLoopPlacement;
      sectionLabel?: string;
      switchToFreeJam: boolean;
    }): {
      applied: boolean;
      createdClips: number;
      resultStartBar: number;
      resultEndBar: number;
      switchedToFreeJam: boolean;
      truncatedByCeiling: boolean;
    } => {
      const client = clientRef.current;
      if (!client) {
        return {
          applied: false,
          createdClips: 0,
          resultStartBar: 1,
          resultEndBar: 1,
          switchedToFreeJam: false,
          truncatedByCeiling: false,
        };
      }

      let applied = false;
      let createdCount = 0;
      let resultStartBar = 1;
      let resultEndBar = 1;
      let switchedToFreeJam = false;
      let truncatedByCeiling = false;

      client.doc.transact(() => {
        const liveMeta = client.getMeta();
        const liveClips = client.getClips();
        const { plan, createdClips } = buildAppendedSyncLoopClips({
          clips: liveClips,
          loopBars: liveMeta.loopBars,
          bpm: liveMeta.bpm,
          repeats: options.repeats,
          placement: options.placement,
          sectionLabel: options.sectionLabel,
          createClipId: () => createId("clip"),
        });

        resultStartBar = plan.resultStartBar;
        resultEndBar = plan.resultEndBar;
        truncatedByCeiling = plan.truncatedByCeiling;
        if (!plan.canApply) return;

        for (const clip of createdClips) {
          if (!client.subtracksMap.has(clip.subtrackId)) continue;
          // Write only to clipsMap (keyed per clipId) rather than rewriting other
          // contributors' subtracksMap entries; subtrack clipIds are derived from
          // clipsMap so concurrent lane renames and appends merge CRDT-safely.
          client.clipsMap.set(clip.id, clip);
          createdCount += 1;
        }

        if (options.switchToFreeJam) {
          client.metaMap.set("mode", "freejam");
          switchedToFreeJam = true;
        }
        applied = createdCount > 0 || switchedToFreeJam;
      });

      if (switchedToFreeJam) {
        audioEngine.setSessionMode("freejam");
      }

      return {
        applied,
        createdClips: createdCount,
        resultStartBar,
        resultEndBar,
        switchedToFreeJam,
        truncatedByCeiling,
      };
    },
    []
  );

  return {
    syncStatus,
    meta,
    tracks,
    subtracks,
    clips,
    awarenessUsers,
    setBpm,
    setLoopBars,
    setSessionMode,
    toggleTrackExpanded,
    addSubtrack,
    renameSubtrack,
    deleteSubtrack,
    addClip,
    setClipMuted,
    setClipsMuted,
    setClipAudioUrl,
    setImportedClipAudioUrl,
    renameClip,
    moveClip,
    resizeClip,
    quantizeClip,
    deleteClip,
    replaceClipsOnSubtrack,
    importProject,
    appendSyncLoopToFreeJam,
    updateAwareness,
  };
}
