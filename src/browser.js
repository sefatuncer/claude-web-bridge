import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { chromium } from 'playwright-core';
import { ACTIVITY_DIR, CDP_PORT, CHROME_PATH, FALLBACK_PATH, FALLBACK_PROFILE_DIR, HEADLESS, HUMAN_WAIT_MS, IDLE_CLOSE_MS, PROFILE_DIR, SOUND, STAGING_DIR, FETCH_USER_AGENT } from './config.js';
import { blockReason, noteBotCheck } from './policy.js';
import { log } from './log.js';

// One shared Chrome (dedicated profile, debugging port on 127.0.0.1) serves
// every agent on this machine. Each MCP server process attaches to it over
// CDP and works in its own tab, so a login done once is visible to all.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The tab Chrome starts with, and the one left behind when the last agent is
// done, shows this short note instead of an empty about:blank page. A new
// agent takes such an idle tab over instead of opening another one.
const IDLE_MARK = 'web-bridge-idle';
const IDLE_URL =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(
    `<!doctype html><!--${IDLE_MARK}--><title>web-bridge (idle)</title>` +
      '<body style="font:15px system-ui,sans-serif;color:#333;margin:3em;max-width:38em">' +
      '<p><b>claude-web-bridge</b></p>' +
      '<p>AI agents on this computer open pages in this window. Nothing is open right now.</p>' +
      '<p>It comes to the front only when a page needs you, for example a "Verify you are human" box. ' +
      'It closes by itself when the agents are done, and you can also close it; it starts again when needed.</p>'
  );
// The window starts off-screen and is minimized as soon as the bridge attaches,
// so starting Chrome does not flash an empty window. It is moved on-screen
// whenever it has to be shown.
const OFFSCREEN = -32000;

let connecting = null;
let page = null;
let minimizeOnFirstPage = false;

export function isIdleUrl(u) {
  if (!u || u === 'about:blank') return true;
  if (!u.startsWith('data:')) return false;
  try {
    return decodeURIComponent(u).includes(IDLE_MARK);
  } catch {
    return false;
  }
}

export async function cdpVersion() {
  try {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

function profileInUse(dir) {
  const lock = path.join(dir, 'lockfile');
  if (!fs.existsSync(lock)) return false;
  try {
    fs.unlinkSync(lock); // stale lock from a crash
    return false;
  } catch {
    return true;
  }
}

function patchPreferences(dir) {
  const file = path.join(dir, 'Default', 'Preferences');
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

async function waitForPort(tries) {
  for (let i = 0; i < tries; i++) {
    if (await cdpVersion()) return true;
    await sleep(250);
  }
  return false;
}

function spawnBrowser(exe, profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  patchPreferences(profileDir);
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--window-size=1280,900',
  ];
  if (!SOUND) args.push('--mute-audio');
  if (HEADLESS) args.push('--headless=new');
  else args.push(`--window-position=${OFFSCREEN},${OFFSCREEN}`);
  args.push(IDLE_URL);
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();
}

// Starts the bridge browser and returns true, or returns false if another
// bridge process started one in the meantime. If the main profile is held by a
// browser that does not answer on the debugging port (a hung window, or one
// still closing), or the main browser cannot open the port, the second browser
// starts with its own profile on the same port, so every agent can go on.
async function launchChrome() {
  if (!CHROME_PATH) throw new Error('Chrome or Edge not found; set WEB_BRIDGE_CHROME to chrome.exe');
  let problem;
  // Another bridge process may be starting the browser right now, or the
  // browser is still closing; wait for the port or for the profile to be free.
  for (let i = 0; i < 40 && profileInUse(PROFILE_DIR); i++) {
    if (await cdpVersion()) return false;
    await sleep(250);
  }
  if (profileInUse(PROFILE_DIR)) {
    if (await cdpVersion()) return false;
    problem = 'the bridge profile is open in a browser whose debugging port does not answer';
  } else {
    spawnBrowser(CHROME_PATH, PROFILE_DIR);
    if (await waitForPort(80)) return true;
    problem = 'the browser started but its debugging port did not come up';
  }
  if (FALLBACK_PATH) {
    if (profileInUse(FALLBACK_PROFILE_DIR)) {
      if (await waitForPort(40)) return false;
    } else {
      log('browser_fallback', null, { problem, browser: path.basename(FALLBACK_PATH) });
      spawnBrowser(FALLBACK_PATH, FALLBACK_PROFILE_DIR);
      if (await waitForPort(80)) return true;
    }
    throw new Error(`The bridge browser could not start (${problem}), and the second browser did not start either. Close the bridge browser windows and try again.`);
  }
  throw new Error(`The bridge browser could not start (${problem}). Close the bridge browser window and try again.`);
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

// Take over an idle tab. The claim is a flag set inside the page, so two
// processes can never take the same tab.
async function claimIdlePage(context) {
  for (const p of context.pages()) {
    if (p.isClosed() || !isIdleUrl(p.url()) || p.url() === 'about:blank') continue;
    const ok = await p
      .evaluate((pid) => {
        if (window.__webBridgeOwner) return false;
        window.__webBridgeOwner = pid;
        return true;
      }, process.pid)
      .catch(() => false);
    if (ok) return p;
  }
  return null;
}

export async function getPage() {
  const { context } = await getContext();
  if (page && !page.isClosed()) return page;
  page = await claimIdlePage(context);
  if (!page) {
    // The user may have minimized the window by hand: keep it down.
    const other = HEADLESS ? null : context.pages().find((p) => !p.isClosed());
    const hidden = other && (await getWindowState(other).catch(() => '')) === 'minimized';
    page = await context.newPage();
    if (hidden) await setWindowState(page, 'minimized').catch(() => {});
  }
  if (minimizeOnFirstPage) {
    minimizeOnFirstPage = false;
    await setWindowState(page, 'minimized').catch(() => {});
  }
  return page;
}

// After "Target page, context or browser has been closed" (the user closed
// the tab or the window, or the tab crashed): forget the tab, and if the
// browser itself went away, the connection too, so the next call opens a
// fresh tab or starts the browser again. Waits until the old browser has
// either answered or gone, because a retry against a browser that is still
// shutting down fails the same way.
export const CLOSED_RE = /Target page, context or browser has been closed|Target closed|browser has been closed|has been disconnected/i;
export async function recoverAfterClose() {
  page = null;
  for (let i = 0; i < 12; i++) {
    const c = connecting ? await connecting.catch(() => null) : null;
    if (!c) break;
    if (!c.browser.isConnected()) {
      connecting = null;
      break;
    }
    if (await cdpVersion()) break;
    await sleep(500);
  }
  await sleep(700);
}

export function currentPage() {
  return page && !page.isClosed() ? page : null;
}

export async function setWindowState(p, windowState) {
  const s = await p.context().newCDPSession(p);
  try {
    const { windowId, bounds: now } = await s.send('Browser.getWindowForTarget');
    // A new tab un-minimizes the window where it last stood. Moved off the
    // screen first, it does not come up in front of the user then.
    if (windowState === 'minimized' && now.windowState !== 'minimized' && now.left > -10000 && now.top > -10000) {
      if (now.windowState !== 'normal') await s.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await s.send('Browser.setWindowBounds', { windowId, bounds: { left: OFFSCREEN, top: OFFSCREEN } });
    }
    await s.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
    if (windowState === 'normal') {
      const { bounds } = await s.send('Browser.getWindowBounds', { windowId });
      if (bounds.left < -10000 || bounds.top < -10000) {
        await s.send('Browser.setWindowBounds', { windowId, bounds: { left: 80, top: 60, width: 1280, height: 900 } });
      }
    }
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

// Windows does not let a background program take the foreground: the restored
// window would only blink in the taskbar. This asks Windows directly, joined
// to the input queue of the window that is in front now, which is the
// documented way to hand the foreground over. While the user is typing in
// another program Windows may still keep the keyboard focus there; then the
// window is at least raised above the others (topmost for a moment) and its
// taskbar button flashes, so the user sees it without the focus being taken.
// Other systems bring the window to the front on the calls above.
const FRONT_PS = `
Add-Type @'
using System; using System.Runtime.InteropServices;
public class BridgeFront {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [StructLayout(LayoutKind.Sequential)] struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }
  [DllImport("user32.dll")] static extern bool FlashWindowEx(ref FLASHWINFO f);
  public static string Front(IntPtr h) {
    uint x; uint fg = GetWindowThreadProcessId(GetForegroundWindow(), out x); uint me = GetCurrentThreadId();
    AttachThreadInput(me, fg, true);
    if (IsIconic(h)) ShowWindow(h, 9);
    BringWindowToTop(h); SetForegroundWindow(h);
    AttachThreadInput(me, fg, false);
    if (GetForegroundWindow() == h) return "foreground";
    // SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW (0x43), then the same with SWP_NOACTIVATE (0x53)
    SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x43);
    SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, 0x53);
    var f = new FLASHWINFO(); f.cbSize = (uint)Marshal.SizeOf(f); f.hwnd = h; f.dwFlags = 3 | 12; f.uCount = 0; f.dwTimeout = 0;
    FlashWindowEx(ref f);
    return "raised";
  }
}
'@
$h = (Get-Process -Id PID_HERE -ErrorAction Stop).MainWindowHandle
if ($h -ne [IntPtr]::Zero) { [BridgeFront]::Front($h) }
`;

async function osForeground() {
  if (process.platform !== 'win32' || HEADLESS) return;
  const { browser } = await getContext();
  const s = await browser.newBrowserCDPSession();
  let pid = null;
  try {
    const { processInfo } = await s.send('SystemInfo.getProcessInfo');
    pid = (processInfo.find((x) => x.type === 'browser') || {}).id || null;
  } finally {
    await s.detach().catch(() => {});
  }
  if (!pid) return;
  const script = Buffer.from(FRONT_PS.replace('PID_HERE', String(Number(pid))), 'utf16le').toString('base64');
  const how = await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', script], { timeout: 8000, windowsHide: true }, (err, out) =>
      resolve(String(out || '').trim() || (err ? 'failed' : 'none'))
    );
  });
  log('window_front', null, { how });
  return how;
}

// Shows the bridge window and puts it in front of the other windows.
export async function showWindow(p) {
  await setWindowState(p, 'normal').catch(() => {});
  await p.bringToFront().catch(() => {});
  await osForeground().catch(() => {});
}

// Close this process's tab, or, if it is the last one, turn it back into the
// idle tab so the window stays and the next agent reuses it.
export async function closeOwnPage() {
  const p = currentPage();
  if (!p) return;
  const others = p.context().pages().filter((x) => x !== p && !x.isClosed());
  if (others.length) await p.close().catch(() => {});
  else await p.goto(IDLE_URL).catch(() => {});
}

// Closing the browser when the work is done. Every bridge process (Claude
// sessions, subagents, Codex, Gemini) shares the one browser, so a process may
// close it only when no process is in a call and none has used it for
// IDLE_CLOSE_MS. Each process keeps ACTIVITY_DIR/<pid>.json up to date: busy
// while a call runs, and the time of its last call.
const ACTIVITY_FILE = path.join(ACTIVITY_DIR, `${process.pid}.json`);
const STALE_BUSY_MS = 15 * 60 * 1000; // a call never takes this long; a busy flag this old is left over
const SHOWN_IDLE_MS = 15 * 60 * 1000; // a window the user is working in stays this long
let busy = 0;
let lastCall = 0;
let idleTimer = null;

function writeActivity() {
  try {
    fs.writeFileSync(ACTIVITY_FILE, JSON.stringify({ busy: busy > 0, last: lastCall }));
  } catch {
    // the folder was removed; the next call writes it again
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Latest use of the browser by any bridge process: Infinity while one is in
// a call. Files of processes that have ended are removed.
function latestUse({ includeSelf = true } = {}) {
  let latest = 0;
  let names = [];
  try {
    names = fs.readdirSync(ACTIVITY_DIR);
  } catch {
    return 0;
  }
  for (const n of names) {
    const pid = Number(path.basename(n, '.json'));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (pid === process.pid && !includeSelf) continue;
    const file = path.join(ACTIVITY_DIR, n);
    if (pid !== process.pid && !processAlive(pid)) {
      try {
        fs.unlinkSync(file);
      } catch {
        // removed by another process
      }
      continue;
    }
    let a;
    try {
      a = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue; // being written
    }
    if (a.busy && Date.now() - (a.last || 0) < STALE_BUSY_MS) return Infinity;
    latest = Math.max(latest, a.last || 0);
  }
  return latest;
}

// Runs fn(browser) on this process's connection, or on a short-lived one if
// this process is not attached. Returns null if the browser is not running.
async function withBrowser(fn) {
  if (!(await cdpVersion())) return null;
  const c = connecting ? await connecting.catch(() => null) : null;
  if (c && c.browser.isConnected()) return fn(c.browser);
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`, { timeout: 10000 }).catch(() => null);
  if (!b) return null;
  try {
    return await fn(b);
  } finally {
    await b.close().catch(() => {}); // only disconnects; the browser keeps running
  }
}

// A window on the screen and not minimized is one the user is working in:
// web_open put it in front for a login or a check, or a check is waiting for
// a click. The window the bridge starts lies off-screen, and opening another
// agent's tab un-minimizes it there, so the position counts as well.
async function windowShown() {
  const shown = await withBrowser(async (b) => {
    for (const p of b.contexts()[0]?.pages() || []) {
      if (p.isClosed()) continue;
      const s = await p.context().newCDPSession(p).catch(() => null);
      if (!s) continue;
      try {
        const { bounds } = await s.send('Browser.getWindowForTarget');
        if (bounds.windowState !== 'minimized' && bounds.left > -10000 && bounds.top > -10000) return true;
      } catch {
        // the tab closed meanwhile
      } finally {
        await s.detach().catch(() => {});
      }
    }
    return false;
  });
  return shown === true;
}

// A university or publisher login is often a session cookie, which a browser
// drops when it closes. Before the bridge closes the browser, session cookies
// get an expiry date, so they stay in the browser's own cookie store and the
// user does not have to sign in again after every automatic close. The site
// still ends the session on its side when it wants to.
const SESSION_COOKIE_DAYS = 7;
async function keepSessionCookies(context) {
  if (!context) return 0;
  const expires = Math.floor(Date.now() / 1000) + SESSION_COOKIE_DAYS * 86400;
  const session = (await context.cookies()).filter((c) => c.expires === -1);
  await Promise.all(
    session.map((c) => {
      const { domain, path: cookiePath, ...rest } = c;
      // A __Host- cookie must not carry a Domain attribute.
      const where = c.name.startsWith('__Host-') ? { url: `https://${domain.replace(/^\./, '')}/` } : { domain, path: cookiePath };
      return context.addCookies([{ ...rest, ...where, expires }]).catch(() => {});
    })
  );
  return session.length;
}

// Ask the bridge browser to shut down (a normal exit, so cookies and logins
// are saved). Works whether or not this process is attached to it.
async function closeBrowser(reason) {
  const done = await withBrowser(async (b) => {
    await Promise.race([keepSessionCookies(b.contexts()[0]).catch(() => 0), sleep(1500)]);
    const s = await b.newBrowserCDPSession().catch(() => null);
    if (!s) return false;
    await Promise.race([s.send('Browser.close').catch(() => {}), sleep(3000)]);
    return true;
  });
  if (!done) return false;
  page = null;
  connecting = null;
  log('browser_closed', null, { reason });
  return true;
}

function scheduleIdleClose(ms) {
  if (!IDLE_CLOSE_MS) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    closeIfIdle().catch(() => {});
  }, Math.max(1000, ms));
  idleTimer.unref();
}

async function closeIfIdle() {
  if (busy) return;
  const latest = latestUse();
  if (latest === Infinity) return scheduleIdleClose(IDLE_CLOSE_MS); // another agent is in a call
  const wait = latest + IDLE_CLOSE_MS - Date.now();
  if (wait > 1000) return scheduleIdleClose(wait); // another agent used it more recently
  if (Date.now() - latest < SHOWN_IDLE_MS && (await windowShown())) {
    return scheduleIdleClose(Math.min(IDLE_CLOSE_MS, latest + SHOWN_IDLE_MS - Date.now()));
  }
  await closeBrowser(`idle ${Math.round(IDLE_CLOSE_MS / 1000)}s`);
}

export function callStarted() {
  busy++;
  lastCall = Date.now();
  clearTimeout(idleTimer);
  idleTimer = null;
  writeActivity();
}

// A call that waits a long time (a ChatGPT answer with thinking) renews its
// busy flag, so other processes do not take it for a leftover and close the
// browser under it.
export function heartbeat() {
  if (!busy) return;
  lastCall = Date.now();
  writeActivity();
}

// holdMs: count this call as that much more recent, so the browser stays
// longer after it (a form is half filled in, a file is still uploading). The
// next call of this process ends the hold.
export function callEnded(holdMs = 0) {
  busy = Math.max(0, busy - 1);
  lastCall = Date.now() + holdMs;
  writeActivity();
  if (!busy) scheduleIdleClose(IDLE_CLOSE_MS + holdMs);
}

// When the agent session ends: if no other agent is in a call or has used the
// browser within IDLE_CLOSE_MS, close the browser, even a window left in
// front, because no process would be left to close it later. Otherwise only
// give back this process's tab and let the others close it when they are done.
export async function releaseOnExit() {
  clearTimeout(idleTimer);
  try {
    fs.unlinkSync(ACTIVITY_FILE);
  } catch {
    // never made a call
  }
  const others = latestUse({ includeSelf: false });
  if (IDLE_CLOSE_MS && others !== Infinity && Date.now() - others >= IDLE_CLOSE_MS) {
    await closeBrowser('last agent session ended');
  } else {
    await closeOwnPage();
  }
}

// Serialise tool calls within one process: they share one tab.
let chain = Promise.resolve();
export function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

// What kind of bot check the tab shows, if any:
//   'none'   - a normal page
//   'auto'   - a check that a real browser passes by itself (Cloudflare,
//              DDoS-Guard, proof-of-work pages such as Anubis)
//   'passed' - the check reports success and the site is about to respond
//   'user'   - a check that wants a person: "Verify you are human" checkbox,
//              press-and-hold, image CAPTCHA
//   'blocked' - the site restricts access for now; there is nothing to click
export async function challengeState(p) {
  try {
    return await p.evaluate(() => {
      // DataDome puts its page in a frame, so the text is not in this document.
      // t=bv in the frame's address means access is restricted, without a puzzle.
      const gate = document.querySelector('iframe[src*="captcha-delivery.com"]');
      if (gate) return /[?&]t=bv(&|$)/.test(gate.src) ? 'blocked' : 'user';
      const title = (document.title || '').toLowerCase();
      const body = (document.body ? document.body.innerText : '').slice(0, 4000).toLowerCase();
      const html = document.documentElement.outerHTML.slice(0, 300000);
      const short = body.length < 1500;
      const hit =
        /just a moment|attention required|checking your browser|ddos-guard|verify you are human|are you a robot|bir dakika|making sure you.re not a bot/.test(title) ||
        /verify you are human|nsan olduğunuzu doğrulayın|enable javascript and cookies to continue|checking if the site connection is secure|performing security verification|güvenlik doğrulaması yapılıyor|press & hold|basılı tutun|unusual traffic from your computer/.test(body) ||
        (short &&
          (/challenge-platform\/(?!scripts\/(?:jsd|precursor)\b)|cf-chl|cf_chl|px-captcha|captcha-delivery|turnstile/.test(html) ||
            /security check|güvenlik kontrolü/.test(title) ||
            /proof[- ]of[- ]work|verif(y|ying) your connection|solution found/.test(body) ||
            /pow-challenge|\.within\.website/.test(location.href)));
      if (!hit) return 'none';
      if (/verification successful|doğrulama başarılı|waiting for .{1,80} to respond|yanıt vermesi bekleniyor|solution found/.test(body)) return 'passed';
      if (/verify you are human|nsan olduğunuzu doğrulayın|press & hold|basılı tutun|i.m not a robot|robot değilim|select all (images|squares)/.test(body)) return 'user';
      return 'auto';
    });
  } catch {
    return 'none';
  }
}

export async function detectChallenge(p) {
  return (await challengeState(p)) !== 'none';
}

// Cookie banners: press the banner's own "Reject all" / "Necessary only"
// button, never "Accept". The choice is stored in the bridge profile, so the
// banner does not come back on that site. Bot-check and login cookies are
// not affected.
const CONSENT_FRAME = /consent|cmp|privacy-?mgmt|sourcepoint|trustarc|cookiebot|usercentrics|didomi|onetrust/i;
export async function dismissConsent(p) {
  const finder = () => {
    const REJECT = /^(reject all( cookies)?|reject( cookies)?|decline( all)?|deny( all)?|refuse( all)?|(use )?(only )?necessary (cookies )?only|only (strictly )?necessary( cookies)?|necessary only|essential (cookies )?only|accept (only )?(essential|necessary)( cookies)?|continue without accepting|tümünü reddet|reddet|tümünü reddedin|yalnızca (zorunlu|gerekli)( çerezler)?|sadece (zorunlu|gerekli)( çerezler)?)$/i;
    const CTX = /cookie|consent|gdpr|privacy|cmp|onetrust|didomi|usercentrics|cybot|çerez/;
    const roots = [document];
    for (const el of document.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
    for (const root of roots) {
      for (const b of root.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]')) {
        const t = (b.innerText || b.value || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!t || t.length > 60 || !REJECT.test(t)) continue;
        const r = b.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        let inBanner = root !== document || CTX.test(location.href);
        for (let n = b, i = 0; !inBanner && n && i < 10; i++, n = n.parentElement) {
          const cls = typeof n.className === 'string' ? n.className : '';
          inBanner = CTX.test(`${n.id || ''} ${cls} ${n.getAttribute('aria-label') || ''}`.toLowerCase());
        }
        if (!inBanner) {
          const box = b.closest('[role="dialog"], dialog, [aria-modal="true"]');
          inBanner = Boolean(box && /cookie|çerez/i.test((box.innerText || '').slice(0, 3000)));
        }
        if (!inBanner) continue;
        b.click();
        return t;
      }
    }
    return null;
  };
  for (const f of p.frames()) {
    if (f !== p.mainFrame() && !CONSENT_FRAME.test(f.url())) continue;
    const clicked = await f.evaluate(finder).catch(() => null);
    if (clicked) {
      await p.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      await settle(p, { maxMs: 3000, quietMs: 500 });
      return clicked;
    }
  }
  return null;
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

// Where an old http:// address ends up. Chrome's HTTPS upgrade can refuse a
// plain-http page that only redirects (net::ERR_BLOCKED_BY_CLIENT).
async function httpRedirectTarget(url) {
  let u = url;
  for (let i = 0; i < 6; i++) {
    let r;
    try {
      r = await fetch(u, { redirect: 'manual', headers: { 'User-Agent': FETCH_USER_AGENT }, signal: AbortSignal.timeout(10000) });
    } catch {
      return null;
    }
    const loc = r.headers.get('location');
    if (r.status < 300 || r.status >= 400 || !loc) return u;
    u = new URL(loc, u).toString();
    if (u.startsWith('https:')) return u;
  }
  return u;
}

// Chrome also refuses an https address that redirects to plain http (a DOI
// resolving to an old http:// journal site). Follow the redirects without
// the browser, then open the https end of the chain, or the https form of
// the http address it ends on.
const TRANSIENT_RE = /ERR_(CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_CHANGED|HTTP2_PROTOCOL_ERROR|QUIC_PROTOCOL_ERROR|EMPTY_RESPONSE|SOCKET_NOT_CONNECTED)/;
// Chrome does not load an error answer with no body (a bare 403, 404, 429 or
// 500) and throws ERR_HTTP_RESPONSE_CODE_FAILURE instead. Ask again with the
// browser's cookies to learn the status, so the caller can say what it means;
// the tab shows Chrome's own error page.
async function statusOnly(p, url) {
  const r = await p.context().request.get(url, { timeout: 20000, failOnStatusCode: false }).catch(() => null);
  if (!r) return null;
  const status = r.status();
  await r.dispose().catch(() => {});
  return { status: () => status };
}

async function goto(p, url) {
  try {
    return await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (e) {
    if (/ERR_HTTP_RESPONSE_CODE_FAILURE/.test(String(e.message))) {
      const r = await statusOnly(p, url);
      if (r) return r;
      throw e;
    }
    // A dropped connection often works on the second try.
    if (TRANSIENT_RE.test(String(e.message))) {
      await sleep(2500);
      return await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    }
    if (!/ERR_BLOCKED_BY_CLIENT/.test(String(e.message))) throw e;
    const next = await httpRedirectTarget(url);
    const tries = [];
    if (next && next !== url && next.startsWith('https:')) tries.push(next);
    if (next && next.startsWith('http:')) tries.push('https:' + next.slice(5));
    if (url.startsWith('http:')) tries.push('https:' + url.slice(5));
    let last = e;
    for (const t of [...new Set(tries)]) {
      assertAllowed(t);
      try {
        return await p.goto(t, { waitUntil: 'domcontentloaded', timeout: 45000 });
      } catch (e2) {
        last = e2;
      }
    }
    if (!tries.length || /ERR_BLOCKED_BY_CLIENT/.test(String(last.message))) {
      throw new Error(`Chrome refused the insecure address ${next || url}. Try the https:// address of the site.`);
    }
    throw last;
  }
}

// Navigate the process tab. Bot checks that a real browser passes on its own
// get time to finish, in a visible window because they do not run in a
// minimized one. A check that wants a click brings the window to the front
// and waits for the user. The bridge never clicks or solves a check itself.
//   stopWhen: callback that ends the waiting early (a download has started).
//   retryRefused: load the address once more when the site refuses the first visit.
export async function navigate(p, url, { challengeWaitMs = 15000, humanWaitMs = HUMAN_WAIT_MS, stopWhen = () => false, retryRefused = true } = {}) {
  assertAllowed(url);
  let response = null;
  try {
    response = await goto(p, url);
  } catch (e) {
    if (/Download is starting|net::ERR_ABORTED/.test(String(e.message))) return { download: true, status: null, finalUrl: url, challenge: false };
    throw e;
  }
  await p.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  let state = await challengeState(p);
  let shown = false;
  // The window comes to the front once per navigation; if the user then turns
  // to something else, the bridge does not take the focus a second time.
  let fronted = false;
  const front = async () => {
    if (fronted) return;
    fronted = true;
    await showWindow(p);
  };
  // Waiting or reloading does not lift a restriction.
  if (state === 'blocked') {
    log('bot-check', p.url(), { kind: state });
    await noteBotCheck(p.url(), state);
    return { status: response ? response.status() : null, finalUrl: p.url(), challenge: true, challengeKind: state, download: false };
  }
  if (state !== 'none' && challengeWaitMs > 0 && !HEADLESS) {
    shown = (await getWindowState(p).catch(() => null)) !== 'normal';
    await front();
  }
  const waitWhile = async (ms, cond) => {
    const t0 = Date.now();
    while (cond() && !stopWhen() && Date.now() - t0 < ms) {
      await sleep(1000);
      state = await challengeState(p);
    }
  };
  if (challengeWaitMs > 0) await waitWhile(challengeWaitMs, () => state !== 'none');
  if (state !== 'none' && state !== 'passed' && !stopWhen() && challengeWaitMs > 0 && humanWaitMs > 0 && !HEADLESS) {
    log('bot-check', p.url(), { kind: state, waitingForUserSeconds: Math.round(humanWaitMs / 1000) });
    await front();
    await waitWhile(humanWaitMs, () => state !== 'none' && state !== 'passed');
    if (state === 'passed') await waitWhile(15000, () => state !== 'none');
  }
  const challenge = state !== 'none' && !stopWhen();
  if (challenge) await noteBotCheck(p.url(), state);
  else if (response && response.status() === 429) await noteBotCheck(p.url(), '429');
  if (shown && !challenge) await setWindowState(p, 'minimized').catch(() => {});
  // Some sites (Wiley, SAGE) answer a first visit with 403 or 503 and an
  // almost empty page while their script checks the browser, and serve the
  // page on the next request. One more load, after a pause; 429 (slow down)
  // is never retried.
  if (!challenge && retryRefused && challengeWaitMs > 0 && !stopWhen() && response && [403, 503].includes(response.status())) {
    const len = await p.evaluate(() => (document.body ? document.body.innerText.trim().length : 0)).catch(() => 0);
    if (len < 1500) {
      log('refused-retry', url, { status: response.status(), chars: len });
      await sleep(4000);
      return navigate(p, url, { challengeWaitMs, humanWaitMs, stopWhen, retryRefused: false });
    }
  }
  if (!challenge) {
    await p.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await settle(p, { maxMs: 6000 });
    await dismissConsent(p).catch(() => null);
  }
  // Chrome's own error page (an error answer with no body) stands for the
  // address that was asked for.
  const finalUrl = p.url().startsWith('chrome-error:') ? url : p.url();
  const reason = blockReason(finalUrl);
  if (reason && finalUrl !== 'about:blank') {
    await p.goto('about:blank').catch(() => {});
    throw new Error(`Blocked after redirect: ${reason}`);
  }
  return { status: response ? response.status() : null, finalUrl, challenge, challengeKind: challenge ? state : null, download: false };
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
// this process's tab. Files land in STAGING_DIR/<guid>. The trigger gets a
// callback that turns true once a download has begun, so a navigation can
// stop waiting on a bot-check page whose success turned into a download.
// startTimeoutMs may be a function of the trigger's result.
// timeoutMs is a stall limit: the wait ends when no bytes have arrived for
// that long. A large file (a dataset archive) that keeps arriving is waited
// for up to maxMs in all.
export async function captureDownload(p, trigger, { startTimeoutMs = 15000, timeoutMs = 120000, maxMs = 3600000 } = {}) {
  const { browser } = await getContext();
  const frameId = await mainFrameId(p).catch(() => null);
  const cdp = await browser.newBrowserCDPSession();
  let guid = null;
  let suggestedFilename = null;
  let downloadUrl = null;
  let finished = null;
  let failed = null;
  let received = 0;
  let total = 0;
  let lastProgress = 0;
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
      if (e.receivedBytes > received) {
        received = e.receivedBytes;
        lastProgress = Date.now();
      }
      if (e.totalBytes) total = e.totalBytes;
      if (e.state === 'completed') finished = true;
      if (e.state === 'canceled') failed = 'download was canceled';
    });
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: STAGING_DIR, eventsEnabled: true });
    let triggerError = null;
    let result = null;
    await Promise.resolve()
      .then(() => trigger(() => !!guid))
      .then(
        (r) => {
          result = r;
        },
        (e) => {
          triggerError = e;
        }
      );
    const startWait = typeof startTimeoutMs === 'function' ? startTimeoutMs(result) : startTimeoutMs;
    const t0 = Date.now();
    while (!guid && Date.now() - t0 < startWait) await sleep(200);
    if (!guid) return { started: false, triggerError, result };
    const t1 = Date.now();
    lastProgress = Math.max(lastProgress, t1);
    let beat = t1;
    while (!finished && !failed && Date.now() - lastProgress < timeoutMs && Date.now() - t1 < maxMs) {
      await sleep(250);
      if (Date.now() - beat > 30000) {
        heartbeat();
        beat = Date.now();
      }
    }
    if (failed) throw new Error(failed);
    if (!finished) {
      const mb = (n) => (n / 1048576).toFixed(1);
      const got = total ? `${mb(received)} of ${mb(total)} MB` : `${mb(received)} MB`;
      const why = Date.now() - t1 >= maxMs ? `still running after ${Math.round(maxMs / 60000)} min` : `no data for ${Math.round(timeoutMs / 1000)} s`;
      throw new Error(`download timed out (${why}; ${got} received)`);
    }
    return { started: true, file: path.join(STAGING_DIR, guid), suggestedFilename, url: downloadUrl, result };
  } finally {
    await cdp.detach().catch(() => {});
  }
}
