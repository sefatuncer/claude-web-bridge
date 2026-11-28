import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { CDP_PORT, CHROME_PATH, HEADLESS, PROFILE_DIR, STAGING_DIR } from './config.js';
import { blockReason } from './policy.js';

// One shared Chrome (dedicated profile, debugging port on 127.0.0.1) serves
// every agent on this machine. Each MCP server process attaches to it over
// CDP and works in its own tab, so a login done once is visible to all.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let connecting = null;
let page = null;
let minimizeOnFirstPage = false;

export async function cdpVersion() {
  try {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

function profileInUse() {
  const lock = path.join(PROFILE_DIR, 'lockfile');
  if (!fs.existsSync(lock)) return false;
  try {
    fs.unlinkSync(lock); // stale lock from a crash
    return false;
  } catch {
    return true;
  }
}

function patchPreferences() {
  const file = path.join(PROFILE_DIR, 'Default', 'Preferences');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let prefs = {};
  try {
    prefs = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // first run
  }
  prefs.plugins = { ...(prefs.plugins || {}), always_open_pdf_externally: true };
  prefs.download = { ...(prefs.download || {}), prompt_for_download: false, default_directory: STAGING_DIR, directory_upgrade: true };
  prefs.savefile = { ...(prefs.savefile || {}), default_directory: STAGING_DIR };
  prefs.profile = { ...(prefs.profile || {}), exit_type: 'Normal', exited_cleanly: true };
  fs.writeFileSync(file, JSON.stringify(prefs));
}

async function launchChrome() {
  if (!CHROME_PATH) throw new Error('Chrome or Edge not found; set WEB_BRIDGE_CHROME to chrome.exe');
  if (profileInUse()) {
    // Another bridge process may be starting Chrome right now.
    for (let i = 0; i < 40; i++) {
      if (await cdpVersion()) return false;
      await sleep(250);
    }
    throw new Error(
      'The bridge Chrome profile is open without the debugging port. Close the bridge Chrome window and try again.'
    );
  }
  patchPreferences();
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--window-size=1280,900',
  ];
  if (HEADLESS) args.push('--headless=new');
  args.push('about:blank');
  const child = spawn(CHROME_PATH, args, { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 80; i++) {
    if (await cdpVersion()) return true;
    await sleep(250);
  }
  throw new Error('Chrome started but its debugging port did not come up');
}

async function connect() {
  if (!(await cdpVersion())) {
    minimizeOnFirstPage = (await launchChrome()) && !HEADLESS;
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`, { timeout: 20000 });
  browser.on('disconnected', () => {
    connecting = null;
    page = null;
  });
  const context = browser.contexts()[0];
  return { browser, context };
}

export function getContext() {
  if (!connecting) {
    connecting = connect().catch((e) => {
      connecting = null;
      throw e;
    });
  }
  return connecting;
}

export async function getPage() {
  const { context } = await getContext();
  if (page && !page.isClosed()) return page;
  page = await context.newPage();
  if (minimizeOnFirstPage) {
    minimizeOnFirstPage = false;
    await setWindowState(page, 'minimized').catch(() => {});
  }
  return page;
}

export function currentPage() {
  return page && !page.isClosed() ? page : null;
}

export async function setWindowState(p, windowState) {
  const s = await p.context().newCDPSession(p);
  try {
    const { windowId } = await s.send('Browser.getWindowForTarget');
    await s.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
  } finally {
    await s.detach().catch(() => {});
  }
}

export async function getWindowState(p) {
  const s = await p.context().newCDPSession(p);
  try {
    const { windowId } = await s.send('Browser.getWindowForTarget');
    const { bounds } = await s.send('Browser.getWindowBounds', { windowId });
    return bounds.windowState;
  } finally {
    await s.detach().catch(() => {});
  }
}

export async function closeOwnPage() {
  const p = currentPage();
  if (p) await p.close().catch(() => {});
}

// Serialise tool calls within one process: they share one tab.
let chain = Promise.resolve();
export function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

export async function detectChallenge(p) {
  try {
    return await p.evaluate(() => {
      const title = (document.title || '').toLowerCase();
      const body = (document.body ? document.body.innerText : '').slice(0, 4000).toLowerCase();
      const html = document.documentElement.outerHTML.slice(0, 300000);
      if (/just a moment|attention required|checking your browser|ddos-guard|verify you are human|are you a robot|bir dakika/.test(title)) return true;
      if (/verify you are human|enable javascript and cookies to continue|checking if the site connection is secure|press & hold|unusual traffic from your computer/.test(body)) return true;
      if (/challenge-platform|cf-chl|cf_chl|px-captcha|captcha-delivery|turnstile/.test(html) && body.length < 1500) return true;
      return false;
    });
  } catch {
    return false;
  }
}

// Single-page apps (JCR, MJL, Scopus) change content without a new load
// event, so wait until the visible text stops changing for a moment.
export async function settle(p, { maxMs = 8000, quietMs = 1000 } = {}) {
  const t0 = Date.now();
  let last = -2;
  let stableSince = Date.now();
  while (Date.now() - t0 < maxMs) {
    const len = await p.evaluate(() => (document.body ? document.body.innerText.length : 0)).catch(() => -1);
    if (len !== last) {
      last = len;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= quietMs) {
      return;
    }
    await sleep(250);
  }
}

export function assertAllowed(url) {
  const reason = blockReason(url);
  if (reason) throw new Error(`Blocked: ${reason}`);
}

// Navigate the process tab. Waits briefly for bot checks that a real browser
// passes on its own; never tries to solve one. If a check remains, the caller
// tells the agent to hand the window to the user (web_open).
export async function navigate(p, url, { challengeWaitMs = 12000 } = {}) {
  assertAllowed(url);
  let response = null;
  try {
    response = await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (e) {
    if (/Download is starting|net::ERR_ABORTED/.test(String(e.message))) return { download: true, status: null, finalUrl: url, challenge: false };
    throw e;
  }
  await p.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  let challenge = await detectChallenge(p);
  // Automatic bot checks only run in a tab that is actually rendered, which a
  // minimized window is not. Show the window for the check, then hide it again.
  let restored = false;
  if (challenge && challengeWaitMs > 0 && !HEADLESS) {
    if ((await getWindowState(p).catch(() => null)) === 'minimized') {
      await setWindowState(p, 'normal').catch(() => {});
      restored = true;
    }
    await p.bringToFront().catch(() => {});
  }
  const t0 = Date.now();
  while (challenge && Date.now() - t0 < challengeWaitMs) {
    await sleep(1000);
    challenge = await detectChallenge(p);
  }
  if (restored && !challenge) await setWindowState(p, 'minimized').catch(() => {});
  if (!challenge) {
    await p.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await settle(p, { maxMs: 6000 });
  }
  const finalUrl = p.url();
  const reason = blockReason(finalUrl);
  if (reason && finalUrl !== 'about:blank') {
    await p.goto('about:blank').catch(() => {});
    throw new Error(`Blocked after redirect: ${reason}`);
  }
  return { status: response ? response.status() : null, finalUrl, challenge, download: false };
}

async function mainFrameId(p) {
  const s = await p.context().newCDPSession(p);
  try {
    const { frameTree } = await s.send('Page.getFrameTree');
    return frameTree.frame.id;
  } finally {
    await s.detach().catch(() => {});
  }
}

// Runs `trigger` (a navigation or click) and captures a download started by
// this process's tab. Files land in STAGING_DIR/<guid>.
export async function captureDownload(p, trigger, { startTimeoutMs = 15000, timeoutMs = 120000 } = {}) {
  const { browser } = await getContext();
  const frameId = await mainFrameId(p).catch(() => null);
  const cdp = await browser.newBrowserCDPSession();
  let guid = null;
  let suggestedFilename = null;
  let downloadUrl = null;
  let finished = null;
  let failed = null;
  try {
    cdp.on('Browser.downloadWillBegin', (e) => {
      if (guid) return;
      if (frameId && e.frameId && e.frameId !== frameId) return;
      guid = e.guid;
      suggestedFilename = e.suggestedFilename;
      downloadUrl = e.url;
    });
    cdp.on('Browser.downloadProgress', (e) => {
      if (e.guid !== guid) return;
      if (e.state === 'completed') finished = true;
      if (e.state === 'canceled') failed = 'download was canceled';
    });
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: STAGING_DIR, eventsEnabled: true });
    let triggerError = null;
    await trigger().catch((e) => {
      triggerError = e;
    });
    const t0 = Date.now();
    while (!guid && Date.now() - t0 < startTimeoutMs) await sleep(200);
    if (!guid) return { started: false, triggerError };
    const t1 = Date.now();
    while (!finished && !failed && Date.now() - t1 < timeoutMs) await sleep(250);
    if (failed) throw new Error(failed);
    if (!finished) throw new Error('download timed out');
    return { started: true, file: path.join(STAGING_DIR, guid), suggestedFilename, url: downloadUrl };
  } finally {
    await cdp.detach().catch(() => {});
  }
}
