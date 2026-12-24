import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { parseNostrRelays } from "./src/sync/p2pConfig";

const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8")
) as { version: string };

function formatVersionLabel(raw: string): string {
  const trimmed = raw.trim();
  if (/^\d+\.\d+\.\d+/.test(trimmed)) {
    return `v${trimmed}`;
  }
  return trimmed;
}

/**
 * Resolve display version with Git tags as the single source of truth:
 * 1. Explicit CI/env override (`VITE_APP_VERSION`, e.g. `pr-8` or `v0.3.0`)
 * 2. Nearest reachable semver Git tag (`git describe --tags --match "v[0-9]*" --abbrev=0`)
 * 3. Fallback to `package.json` `version` when `.git` is unavailable
 */
function resolveAppVersion(): string {
  const fromEnv = process.env.VITE_APP_VERSION?.trim();
  if (fromEnv) {
    return formatVersionLabel(fromEnv);
  }

  try {
    const tag = execFileSync(
      "git",
      ["describe", "--tags", "--match", "v[0-9]*", "--abbrev=0"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    if (tag) {
      return formatVersionLabel(tag);
    }
  } catch {
    // Git binary or tags unavailable (e.g., tarball build); fall back to package.json
  }

  return formatVersionLabel(pkg.version);
}

interface ReleaseCommit {
  hash: string;
  subject: string;
  author: string;
  date: string;
}

interface ReleaseFileStat {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

interface AppReleaseInfo {
  version: string;
  currentTag: string | null;
  currentTagDate: string | null;
  previousTag: string | null;
  previousTagDate: string | null;
  repoUrl: string | null;
  compareUrl: string | null;
  commits: ReleaseCommit[];
  diffStat: ReleaseFileStat | null;
}

function runGit(args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function normalizeGitHubUrl(remote: string): string | null {
  const trimmed = remote.trim().replace(/\.git$/, "");
  if (/^https?:\/\/github\.com\/[^/]+\/[^/]+$/i.test(trimmed)) {
    return trimmed;
  }
  const sshMatch = trimmed.match(/^git@github\.com:([^/]+\/[^/]+)$/i);
  if (sshMatch) {
    return `https://github.com/${sshMatch[1]}`;
  }
  return null;
}

function parseDiffShortstat(raw: string | null): ReleaseFileStat | null {
  if (!raw) return null;
  const filesMatch = raw.match(/(\d+)\s+files?\s+changed/);
  const insMatch = raw.match(/(\d+)\s+insertions?\(\+\)/);
  const delMatch = raw.match(/(\d+)\s+deletions?\(-\)/);
  if (!filesMatch && !insMatch && !delMatch) return null;
  return {
    filesChanged: filesMatch ? Number(filesMatch[1]) : 0,
    insertions: insMatch ? Number(insMatch[1]) : 0,
    deletions: delMatch ? Number(delMatch[1]) : 0,
  };
}

function parseCommits(raw: string | null): ReleaseCommit[] {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [hash = "", author = "", date = "", ...subjectParts] = line.split("\x1f");
      return {
        hash,
        author,
        date,
        subject: subjectParts.join(" "),
      };
    })
    .filter((c) => c.hash.length > 0);
}

/**
 * Resolve release changelog metadata from Git tags at build time:
 * compares the previous reachable semver tag against the current tag.
 */
function resolveReleaseInfo(appVersion: string): AppReleaseInfo {
  const remoteRaw = runGit(["config", "--get", "remote.origin.url"]);
  const repoUrl = remoteRaw ? normalizeGitHubUrl(remoteRaw) : null;

  const currentTag = runGit([
    "describe",
    "--tags",
    "--match",
    "v[0-9]*",
    "--abbrev=0",
  ]);

  if (!currentTag) {
    return {
      version: appVersion,
      currentTag: null,
      currentTagDate: null,
      previousTag: null,
      previousTagDate: null,
      repoUrl,
      compareUrl: null,
      commits: [],
      diffStat: null,
    };
  }

  const currentTagDate = runGit(["log", "-1", "--format=%cs", currentTag]);

  let previousTag = runGit([
    "describe",
    "--tags",
    "--match",
    "v[0-9]*",
    "--abbrev=0",
    `${currentTag}^`,
  ]);

  if (!previousTag) {
    const allTags = (runGit(["tag", "-l", "v[0-9]*", "--sort=-v:refname"]) ?? "")
      .split(/\r?\n/)
      .map((t) => t.trim())
      .filter(Boolean);
    const idx = allTags.indexOf(currentTag);
    if (idx !== -1 && idx + 1 < allTags.length) {
      previousTag = allTags[idx + 1];
    }
  }

  const previousTagDate = previousTag
    ? runGit(["log", "-1", "--format=%cs", previousTag])
    : null;

  const range = previousTag ? `${previousTag}..${currentTag}` : currentTag;
  const logRaw = runGit([
    "log",
    range,
    ...(previousTag ? [] : ["-n", "50"]),
    "--pretty=format:%h%x1f%an%x1f%ad%x1f%s",
    "--date=short",
  ]);
  const commits = parseCommits(logRaw);

  const diffStat = previousTag
    ? parseDiffShortstat(runGit(["diff", "--shortstat", previousTag, currentTag]))
    : null;

  const compareUrl =
    repoUrl && previousTag
      ? `${repoUrl}/compare/${previousTag}...${currentTag}`
      : repoUrl && currentTag
        ? `${repoUrl}/releases/tag/${currentTag}`
        : null;

  return {
    version: appVersion,
    currentTag,
    currentTagDate,
    previousTag,
    previousTagDate,
    repoUrl,
    compareUrl,
    commits,
    diffStat,
  };
}

const APP_VERSION = resolveAppVersion();
const RELEASE_INFO = resolveReleaseInfo(APP_VERSION);

function buildProductionCsp(env: Record<string, string>): string {
  const connectSources = new Set<string>(["'self'", "blob:", "data:"]);
  const mediaSources = new Set<string>(["'self'", "blob:"]);

  for (const relayUrl of parseNostrRelays(env.VITE_NOSTR_RELAYS)) {
    try {
      connectSources.add(new URL(relayUrl).origin);
    } catch {
      // Already validated by parseNostrRelays
    }
  }

  const rawServerUrl = (env.VITE_SERVER_URL ?? "").trim();
  if (rawServerUrl) {
    try {
      const serverUrl = new URL(rawServerUrl);
      if (serverUrl.protocol === "https:" || serverUrl.protocol === "http:") {
        connectSources.add(serverUrl.origin);
        mediaSources.add(serverUrl.origin);
        const wsProtocol = serverUrl.protocol === "https:" ? "wss:" : "ws:";
        connectSources.add(`${wsProtocol}//${serverUrl.host}`);
      }
    } catch {
      // Ignore malformed VITE_SERVER_URL
    }
  }

  return [
    "default-src 'self'",
    // `blob:` is required for Tone.js clock Workers and JamSync's AudioWorklet module.
    "script-src 'self' blob:",
    // React dynamic style attributes (e.g. contributor color swatches) need inline styles.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    `media-src ${[...mediaSources].join(" ")}`,
    "worker-src 'self' blob:",
    "child-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src ${[...connectSources].join(" ")}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

function productionCspPlugin(env: Record<string, string>): Plugin {
  const content = buildProductionCsp(env);
  return {
    name: "jamsync-production-csp",
    apply: "build",
    transformIndexHtml() {
      return [
        {
          tag: "meta",
          attrs: {
            "http-equiv": "Content-Security-Policy",
            content,
          },
          injectTo: "head-prepend",
        },
      ];
    },
  };
}

export default defineConfig(({ mode }) => {
  const envDir = fileURLToPath(new URL(".", import.meta.url));
  const env = loadEnv(mode, envDir, "VITE_");

  return {
    // Relative asset URLs so the build works under any subpath
    // (GitHub Pages site root and /pr-preview/pr-<N>/).
    base: "./",
    define: {
      __APP_VERSION__: JSON.stringify(APP_VERSION),
      __RELEASE_INFO__: JSON.stringify(RELEASE_INFO),
    },
    plugins: [react(), tailwindcss(), productionCspPlugin(env)],
    server: {
      port: 5173,
      proxy: {
        "/api": {
          target: "http://localhost:4000",
          changeOrigin: true,
        },
        "/yjs": {
          target: "ws://localhost:4000",
          ws: true,
          changeOrigin: true,
        },
      },
    },
  };
});
