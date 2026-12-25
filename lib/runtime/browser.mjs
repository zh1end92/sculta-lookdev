import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { ERROR_CODES, LookdevError } from '../core/errors.mjs';

const execFileAsync = promisify(execFile);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function findBrowserExecutable() {
  const candidates =
    process.platform === 'win32'
      ? [
          process.env.SCULTA_BROWSER,
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            process.env.SCULTA_BROWSER,
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : [
            process.env.SCULTA_BROWSER,
            '/usr/bin/google-chrome',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/microsoft-edge',
          ];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new LookdevError(
    ERROR_CODES.BROWSER_NOT_FOUND,
    'No WebGPU-capable Chromium, Edge, or Chrome executable found.',
    { hint: 'Install Chrome or Edge, or set the SCULTA_BROWSER environment variable to the executable path.' },
  );
}

export function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch {
      try { child.kill('SIGTERM'); } catch {}
    }
  }
}

async function killWindowsProfileProcesses(profileMarker) {
  if (process.platform !== 'win32' || !/^[A-Za-z0-9_.-]+$/.test(profileMarker)) return;
  const psScript =
    `$m='${profileMarker}'; ` +
    `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($m) } | ` +
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      windowsHide: true,
      timeout: 8000,
    });
  } catch {
    // Best-effort sweep; ignore if no matching process or powershell timeout
  }
}

async function teardownBrowserAndProfile(child, childClosed, tmpProfile, profileMarker) {
  killProcessTree(child);
  await Promise.race([childClosed, sleep(4000)]);

  if (process.platform === 'win32') {
    // Ensure detached Chromium/Edge GPU or Crashpad helpers tied to this exact temp profile exit too
    await killWindowsProfileProcesses(profileMarker);
  } else if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
    await Promise.race([childClosed, sleep(2000)]);
  }

  // Wait until the isolated profile directory is fully unlocked and deleted before returning
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      await fsp.rm(tmpProfile, { recursive: true, force: true });
      if (!fs.existsSync(tmpProfile)) return;
    } catch {
      // Directory still locked by exiting helper process
    }
    if (process.platform === 'win32' && attempt === 3) {
      await killWindowsProfileProcesses(profileMarker);
    }
    await sleep(attempt < 4 ? 150 : 300);
  }
}

/**
 * Launches a clean headless WebGPU Chromium/Edge session with an isolated temp profile,
 * guarantees awaited process-tree teardown and profile deletion, and races against
 * `resultPromise` and `timeoutSec`.
 */
export async function runWithHeadlessBrowser({
  url,
  width,
  height,
  sessionId,
  timeoutSec = 180,
  resultPromise,
}) {
  const browserExe = findBrowserExecutable();
  const profileMarker = `sculta-lookdev-${sessionId}`;
  const tmpProfile = path.join(os.tmpdir(), profileMarker);
  const args = [
    '--headless=new',
    `--window-size=${width},${height}`,
    '--enable-unsafe-webgpu',
    '--ignore-gpu-blocklist',
    '--disable-extensions',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${tmpProfile}`,
    url,
  ];

  const child = spawn(browserExe, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const childClosed = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('close', resolve);
  });
  let stderrTail = '';
  child.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-2000);
  });

  let finished = false;
  let timer = null;

  const lifecycleRace = new Promise((_resolve, reject) => {
    child.on('error', (err) => {
      if (!finished) {
        reject(
          new LookdevError(
            ERROR_CODES.BROWSER_NOT_FOUND,
            `Failed to launch headless browser (${browserExe}): ${err.message}`,
            { hint: 'Verify Chrome/Edge is installed or set SCULTA_BROWSER.' },
          ),
        );
      }
    });
    child.on('exit', (code, signal) => {
      if (!finished) {
        reject(
          new LookdevError(
            ERROR_CODES.RENDER_FAILED,
            `Headless browser exited prematurely (code=${code}, signal=${signal}).`,
            {
              hint: 'Ensure GPU drivers and WebGPU are available on this machine.',
              details: stderrTail.trim() || undefined,
            },
          ),
        );
      }
    });
    timer = setTimeout(() => {
      if (!finished) {
        reject(
          new LookdevError(
            ERROR_CODES.RENDER_TIMEOUT,
            `Timed out after ${timeoutSec}s waiting for WebGPU path trace.`,
            {
              hint: 'Try --quality fast or lower --samples, or increase --timeout.',
              details: stderrTail.trim() || undefined,
            },
          ),
        );
      }
    }, timeoutSec * 1000);
  });

  try {
    const value = await Promise.race([resultPromise, lifecycleRace]);
    finished = true;
    return value;
  } finally {
    finished = true;
    if (timer) clearTimeout(timer);
    await teardownBrowserAndProfile(child, childClosed, tmpProfile, profileMarker);
  }
}
