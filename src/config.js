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

export const DEFAULT_DOWNLOAD_DIR = process.env.WEB_BRIDGE_DOWNLOAD_DIR || path.join(HOME, 'Downloads', 'web-bridge');

export const CDP_PORT = Number(process.env.WEB_BRIDGE_CDP_PORT || 9333);
export const HEADLESS = process.env.WEB_BRIDGE_HEADLESS === '1';
// When a check needs a click ("Verify you are human"), the window comes to the
// front and the bridge waits this long for the user to click it.
export const HUMAN_WAIT_MS = HEADLESS ? 0 : Math.max(0, Number(process.env.WEB_BRIDGE_HUMAN_WAIT ?? 60)) * 1000;

// package.json is the single source of the version, so the User-Agent and the
// MCP server version cannot drift apart again.
export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Honest identifier for the plain HTTP path. The browser path is the user's real Chrome.
export const FETCH_USER_AGENT =
  `Mozilla/5.0 (compatible; claude-web-bridge/${VERSION}; personal research assistant)`;

export const DEFAULT_MAX_CHARS = 20000;
export const MAX_FETCH_BYTES = 60 * 1024 * 1024;

function findChrome() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
  const candidates = {
    win32: [
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ],
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'],
  };
  return (candidates[process.platform] || candidates.linux).find((p) => fs.existsSync(p)) || null;
}

export const CHROME_PATH = process.env.WEB_BRIDGE_CHROME || findChrome();

for (const dir of [DATA_DIR, PROFILE_DIR, PAGES_DIR, STAGING_DIR, path.dirname(LOG_FILE)]) {
  fs.mkdirSync(dir, { recursive: true });
}
