import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const PING_TIMEOUT_MS = 30_000;
const ROOM_IDLE_TTL_MS = 30 * 60 * 1000; // 30 minutes idle retention in memory

interface AwarenessChanges {
  added: number[];
  updated: number[];
  removed: number[];
}

class WSSharedDoc extends Y.Doc {
  readonly name: string;
  readonly awareness: awarenessProtocol.Awareness;
  readonly conns = new Map<WebSocket, Set<number>>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(name: string) {
    super({ gc: true });
    this.name = name;
    this.awareness = new awarenessProtocol.Awareness(this);
    this.awareness.setLocalState(null);

    this.awareness.on(
      "update",
      (changes: AwarenessChanges, origin: unknown) => {
        const changedClients = [
          ...changes.added,
          ...changes.updated,
          ...changes.removed,
        ];
        if (origin instanceof WebSocket) {
          const controlledIds = this.conns.get(origin);
          if (controlledIds) {
            for (const id of changes.added) controlledIds.add(id);
            for (const id of changes.removed) controlledIds.delete(id);
          }
        }
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(
          encoder,
          awarenessProtocol.encodeAwarenessUpdate(
            this.awareness,
            changedClients
          )
        );
        const buff = encoding.toUint8Array(encoder);
        for (const conn of this.conns.keys()) {
          sendMessage(this, conn, buff);
        }
      }
    );

    this.on("update", (update: Uint8Array, origin: unknown) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      syncProtocol.writeUpdate(encoder, update);
      const message = encoding.toUint8Array(encoder);
      for (const conn of this.conns.keys()) {
        if (conn !== origin) {
          sendMessage(this, conn, message);
        }
      }
    });
  }

  cancelCleanup(): void {
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  scheduleCleanup(onExpire: () => void): void {
    this.cancelCleanup();
    this.cleanupTimer = setTimeout(() => {
      if (this.conns.size === 0) {
        onExpire();
      }
    }, ROOM_IDLE_TTL_MS);
  }
}

const docs = new Map<string, WSSharedDoc>();

function getYDoc(roomName: string): WSSharedDoc {
  let doc = docs.get(roomName);
  if (!doc) {
    doc = new WSSharedDoc(roomName);
    docs.set(roomName, doc);
  }
  doc.cancelCleanup();
  return doc;
}

function sendMessage(
  doc: WSSharedDoc,
  conn: WebSocket,
  message: Uint8Array
): void {
  if (
    conn.readyState !== WebSocket.CONNECTING &&
    conn.readyState !== WebSocket.OPEN
  ) {
    closeConn(doc, conn);
    return;
  }
  try {
    conn.send(message, (err) => {
      if (err) {
        closeConn(doc, conn);
      }
    });
  } catch {
    closeConn(doc, conn);
  }
}

function closeConn(doc: WSSharedDoc, conn: WebSocket): void {
  const controlledIds = doc.conns.get(conn);
  if (controlledIds) {
    doc.conns.delete(conn);
    if (controlledIds.size > 0) {
      awarenessProtocol.removeAwarenessStates(
        doc.awareness,
        Array.from(controlledIds),
        null
      );
    }
    if (doc.conns.size === 0) {
      doc.scheduleCleanup(() => {
        doc.destroy();
        docs.delete(doc.name);
      });
    }
  }
  try {
    conn.close();
  } catch {
    // Ignore close errors
  }
}

function handleMessage(
  conn: WebSocket,
  doc: WSSharedDoc,
  message: Uint8Array
): void {
  try {
    const encoder = encoding.createEncoder();
    const decoder = decoding.createDecoder(message);
    const messageType = decoding.readVarUint(decoder);

    switch (messageType) {
      case MESSAGE_SYNC: {
        encoding.writeVarUint(encoder, MESSAGE_SYNC);
        syncProtocol.readSyncMessage(decoder, encoder, doc, conn);
        if (encoding.length(encoder) > 1) {
          sendMessage(doc, conn, encoding.toUint8Array(encoder));
        }
        break;
      }
      case MESSAGE_AWARENESS: {
        awarenessProtocol.applyAwarenessUpdate(
          doc.awareness,
          decoding.readVarUint8Array(decoder),
          conn
        );
        break;
      }
      default:
        break;
    }
  } catch (err) {
    console.error(`[yjs] Error handling message in room "${doc.name}":`, err);
  }
}

function extractRoomName(reqUrl: string | undefined): string {
  const pathname = (reqUrl || "/default").split("?")[0] ?? "/default";
  const stripped = pathname.replace(/^\/yjs\/?/, "").replace(/^\/+/, "");
  return decodeURIComponent(stripped || "default-jam");
}

function setupWSConnection(conn: WebSocket, req: IncomingMessage): void {
  conn.binaryType = "arraybuffer";
  const roomName = extractRoomName(req.url);
  const doc = getYDoc(roomName);
  doc.conns.set(conn, new Set<number>());

  conn.on("message", (data: ArrayBuffer | Buffer | Buffer[]) => {
    const uint8 =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : Array.isArray(data)
          ? new Uint8Array(Buffer.concat(data))
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    handleMessage(conn, doc, uint8);
  });

  let pongReceived = true;
  const pingInterval = setInterval(() => {
    if (!pongReceived) {
      if (doc.conns.has(conn)) {
        closeConn(doc, conn);
      }
      clearInterval(pingInterval);
    } else if (doc.conns.has(conn)) {
      pongReceived = false;
      try {
        conn.ping();
      } catch {
        closeConn(doc, conn);
        clearInterval(pingInterval);
      }
    }
  }, PING_TIMEOUT_MS);

  conn.on("pong", () => {
    pongReceived = true;
  });

  conn.on("close", () => {
    clearInterval(pingInterval);
    closeConn(doc, conn);
  });

  conn.on("error", () => {
    clearInterval(pingInterval);
    closeConn(doc, conn);
  });

  // Send Sync Step 1
  const syncEncoder = encoding.createEncoder();
  encoding.writeVarUint(syncEncoder, MESSAGE_SYNC);
  syncProtocol.writeSyncStep1(syncEncoder, doc);
  sendMessage(doc, conn, encoding.toUint8Array(syncEncoder));

  // Send current Awareness states if any
  const awarenessStates = doc.awareness.getStates();
  if (awarenessStates.size > 0) {
    const awarenessEncoder = encoding.createEncoder();
    encoding.writeVarUint(awarenessEncoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      awarenessEncoder,
      awarenessProtocol.encodeAwarenessUpdate(
        doc.awareness,
        Array.from(awarenessStates.keys())
      )
    );
    sendMessage(doc, conn, encoding.toUint8Array(awarenessEncoder));
  }
}

export function createYjsWebSocketServer(): {
  wss: WebSocketServer;
  handleUpgrade: (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ) => void;
  getRoomStats: () => Array<{ room: string; clients: number }>;
} {
  const wss = new WebSocketServer({ noServer: true });

  wss.on("connection", (ws, req) => {
    setupWSConnection(ws, req);
  });

  const handleUpgrade = (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ) => {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  };

  const getRoomStats = () =>
    Array.from(docs.entries()).map(([room, doc]) => ({
      room,
      clients: doc.conns.size,
    }));

  return { wss, handleUpgrade, getRoomStats };
}
