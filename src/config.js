import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const HOME = os.homedir();

function defaultDataDir() {
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'claude-web-bridge');
  if (process.platform === 'darwin') return path.join(HOME, 'Library', 'Application Support', 'claude-web-bridge');
  return path.join(process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share'), 'claude-web-bridge');
}

export const DATA_DIR = process.env.WEB_BRIDGE_DATA_DIR || defaultDataDir();
export const PROFILE_DIR = path.join(DATA_DIR, 'chrome-profile');
export const PAGES_DIR = path.join(DATA_DIR, 'pages');
export const STAGING_DIR = path.join(DATA_DIR, 'downloads-staging');
export const LOG_FILE = path.join(DATA_DIR, 'logs', 'bridge.log');
export const STATE_FILE = path.join(DATA_DIR, 'state.json');
// When each site was last visited, shared by all bridge processes.
export const PACE_FILE = path.join(DATA_DIR, 'pace.json');
// One small file per bridge process, so the processes that share the browser
// know whether any of them is still using it.
export const ACTIVITY_DIR = path.join(DATA_DIR, 'activity');

export const DEFAULT_DOWNLOAD_DIR = process.env.WEB_BRIDGE_DOWNLOAD_DIR || path.join(HOME, 'Downloads', 'web-bridge');

export const CDP_PORT = Number(process.env.WEB_BRIDGE_CDP_PORT || 9333);
export const HEADLESS = process.env.WEB_BRIDGE_HEADLESS === '1';
// Pages open in a minimized window, so a video that starts by itself would play
// with nothing on the screen to stop it. WEB_BRIDGE_SOUND=1 turns the sound on.
export const SOUND = process.env.WEB_BRIDGE_SOUND === '1';
// When a check needs a click ("Verify you are human"), the window comes to the
// front and the bridge waits this long for the user to click it.
export const HUMAN_WAIT_MS = HEADLESS ? 0 : Math.max(0, Number(process.env.WEB_BRIDGE_HUMAN_WAIT ?? 60)) * 1000;
// The browser closes once no agent has used it for this long, and when the
// last agent session ends. 0 keeps it open until it is closed by hand.
export const IDLE_CLOSE_MS = Math.max(0, Number(process.env.WEB_BRIDGE_IDLE_CLOSE ?? 120)) * 1000;

// After a click, typed text or an upload, a form is half filled in or a file is
// still uploading while the agent waits for the user's answer; the browser
// stays this long after such a call unless another call follows.
export const INTERACTIVE_HOLD_MS = 15 * 60 * 1000;

// package.json is the single source of the version, so the User-Agent and the
// MCP server version cannot drift apart again.
export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Honest identifier for the plain HTTP path. The browser path is the user's real Chrome.
export const FETCH_USER_AGENT =
  `Mozilla/5.0 (compatible; claude-web-bridge/${VERSION}; personal research assistant)`;

export const DEFAULT_MAX_CHARS = 20000;
export const MAX_FETCH_BYTES = 60 * 1024 * 1024;

function browserCandidates() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
  const all = {
    win32: {
      chrome: [
        path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ],
      edge: [
        path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ],
    },
    darwin: {
      chrome: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
      edge: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    },
    linux: {
      chrome: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
      edge: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
    },
  };
  const c = all[process.platform] || all.linux;
  return { chrome: c.chrome.filter((p) => fs.existsSync(p)), edge: c.edge.filter((p) => fs.existsSync(p)) };
}

const found = browserCandidates();
const samePath = (a, b) =>
  process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

export const CHROME_PATH = process.env.WEB_BRIDGE_CHROME || found.chrome[0] || found.edge[0] || null;

// A second browser with a profile of its own. The bridge starts it only when
// the main profile is held by a browser whose debugging port does not answer
// (a hung or half-closed bridge window) or when the main browser cannot open
// its port. Logins made in the main profile are not available there.
// WEB_BRIDGE_FALLBACK_BROWSER=0 turns this off; a path chooses the browser.
const fallbackSetting = process.env.WEB_BRIDGE_FALLBACK_BROWSER;
export const FALLBACK_PATH =
  fallbackSetting === '0'
    ? null
    : fallbackSetting || [...found.edge, ...found.chrome].find((p) => !CHROME_PATH || !samePath(p, CHROME_PATH)) || null;
export const FALLBACK_PROFILE_DIR = path.join(DATA_DIR, 'fallback-profile');

for (const dir of [DATA_DIR, PROFILE_DIR, PAGES_DIR, STAGING_DIR, ACTIVITY_DIR, path.dirname(LOG_FILE)]) {
  fs.mkdirSync(dir, { recursive: true });
}
