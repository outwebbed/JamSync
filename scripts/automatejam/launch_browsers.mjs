import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const opts = {
    port1: 9222,
    port2: 9223,
    profileRoot: path.join(os.tmpdir(), "jamsync-automatejam"),
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--port1" && v) {
      opts.port1 = Number(v);
      i++;
    } else if (k === "--port2" && v) {
      opts.port2 = Number(v);
      i++;
    } else if (k === "--profile-root" && v) {
      opts.profileRoot = v;
      i++;
    }
  }
  return opts;
}

function findChromeBinary() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }

  if (process.platform === "win32") {
    const candidates = [
      path.join(process.env.ProgramFiles || "", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "", "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(process.env.ProgramFiles || "", "Microsoft", "Edge", "Application", "msedge.exe"),
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
  } else if (process.platform === "darwin") {
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  } else {
    const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
    for (const name of names) {
      const res = spawnSync("which", [name], { encoding: "utf8" });
      if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
    }
  }

  throw new Error(
    "Chrome/Chromium binary not found. Install Google Chrome or set CHROME_PATH to your browser executable."
  );
}

function getScreenBounds() {
  if (process.platform === "win32") {
    const res = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Add-Type -AssemblyName System.Windows.Forms; $s=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; Write-Output \"$($s.Left),$($s.Top),$($s.Width),$($s.Height)\"",
      ],
      { encoding: "utf8" }
    );
    if (res.status === 0) {
      const parts = res.stdout.trim().split(",").map(Number);
      if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
        return { left: parts[0], top: parts[1], width: parts[2], height: parts[3] };
      }
    }
  }
  return { left: 0, top: 0, width: 1920, height: 1040 };
}

async function isCdpReady(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function launchDetachedChrome(chromeExe, args, label) {
  if (process.platform === "win32") {
    // Use WMI Win32_Process.Create so the browser survives shell/agent Job Object cleanup.
    const quoted = [chromeExe, ...args]
      .map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
      .join(" ");
    const escaped = quoted.replace(/'/g, "''");
    const ps = `
      $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${escaped}' }
      if ($r.ReturnValue -ne 0) { throw "Win32_Process.Create failed ($($r.ReturnValue))" }
      Write-Output $r.ProcessId
    `;
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf8",
    });
    if (res.status !== 0) {
      throw new Error(`Failed to launch ${label} Chrome: ${res.stderr || res.stdout}`);
    }
    console.log(`Launched detached ${label} Chrome PID=${res.stdout.trim()}`);
    return;
  }

  const child = spawn(chromeExe, args, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  console.log(`Launched detached ${label} Chrome PID=${child.pid}`);
}

async function main() {
  const opts = parseArgs(process.argv);
  const chromeExe = findChromeBinary();
  const screen = getScreenBounds();
  const halfW = Math.floor(screen.width / 2);

  console.log(
    `Browser: ${chromeExe}\nScreen area: ${screen.left},${screen.top} ${screen.width}x${screen.height} -> halfW=${halfW}`
  );

  fs.mkdirSync(opts.profileRoot, { recursive: true });
  const profiles = [
    {
      label: "Maya",
      port: opts.port1,
      dir: path.join(opts.profileRoot, "chrome-profile-maya"),
      x: screen.left,
    },
    {
      label: "Leo",
      port: opts.port2,
      dir: path.join(opts.profileRoot, "chrome-profile-leo"),
      x: screen.left + halfW,
    },
  ];

  const commonFlags = [
    "--no-first-run",
    "--no-default-browser-check",
    "--autoplay-policy=no-user-gesture-required",
    "--use-fake-ui-for-media-stream",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--new-window",
  ];

  for (const p of profiles) {
    if (await isCdpReady(p.port)) {
      console.log(`Reusing existing Chrome instance for ${p.label} on CDP ${p.port}`);
      continue;
    }
    try {
      fs.rmSync(p.dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors if locked
    }
    fs.mkdirSync(p.dir, { recursive: true });
    const args = [
      `--remote-debugging-port=${p.port}`,
      `--user-data-dir=${p.dir}`,
      `--window-position=${p.x},${screen.top}`,
      `--window-size=${halfW},${screen.height}`,
      ...commonFlags,
      "about:blank",
    ];
    launchDetachedChrome(chromeExe, args, p.label);
    await sleep(400);
  }

  for (const p of profiles) {
    let ver = null;
    for (let i = 0; i < 40; i++) {
      ver = await isCdpReady(p.port);
      if (ver) break;
      await sleep(300);
    }
    if (!ver) {
      throw new Error(`CDP port ${p.port} (${p.label}) did not come up in time`);
    }
    console.log(`CDP ${p.port} (${p.label}) ready: ${ver.Browser}`);
  }
}

main().catch((err) => {
  console.error("FATAL:", err.message || err);
  process.exit(1);
});
