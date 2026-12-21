import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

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

const APP_VERSION = resolveAppVersion();

export default defineConfig({
  // Relative asset URLs so the build works under any subpath
  // (GitHub Pages site root and /pr-preview/pr-<N>/).
  base: "./",
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
  },
  plugins: [react(), tailwindcss()],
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
});
