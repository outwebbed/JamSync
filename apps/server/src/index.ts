import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { createStorageRoutes, ensureUploadsDir } from "./storage.js";
import { createYjsWebSocketServer } from "./yjs.js";

const require = createRequire(import.meta.url);
const { version: SERVER_VERSION } = require("../package.json") as {
  version: string;
};

const PORT = Number(process.env.PORT ?? 4000);
const HOST = process.env.HOST ?? "0.0.0.0";

const corsOrigins = (process.env.JAMSYNC_CORS_ORIGIN ?? "*")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
const corsOrigin = corsOrigins.includes("*") ? "*" : corsOrigins;

const app = new Hono();

app.use(
  "/api/*",
  cors({
    // Comma-separated list via JAMSYNC_CORS_ORIGIN; defaults to any origin.
    origin: corsOrigin,
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  })
);

const yjsServer = createYjsWebSocketServer();

app.get("/api/health", (c) => {
  return c.json({
    status: "ok",
    service: "jamsync-server",
    version: SERVER_VERSION,
    rooms: yjsServer.getRoomStats(),
  });
});

app.route("/api/audio", createStorageRoutes());

async function main(): Promise<void> {
  const uploadsDir = await ensureUploadsDir();

  const server = serve(
    {
      fetch: app.fetch,
      port: PORT,
      hostname: HOST,
    },
    (info) => {
      console.log(
        `[jamsync-server] Listening on http://localhost:${info.port}`
      );
      console.log(
        `[jamsync-server] Yjs WebSocket endpoint: ws://localhost:${info.port}/yjs/:room`
      );
      console.log(`[jamsync-server] Audio uploads directory: ${uploadsDir}`);
    }
  );

  server.on(
    "upgrade",
    (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      yjsServer.handleUpgrade(request, socket, head);
    }
  );
}

main().catch((err) => {
  console.error("[jamsync-server] Fatal startup error:", err);
  process.exit(1);
});
