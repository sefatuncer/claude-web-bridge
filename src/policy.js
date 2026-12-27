import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PACE_FILE, STATE_FILE } from './config.js';

// ---------------------------------------------------------------------------
// Blocked sources: pirate libraries, and Google Scholar and SSRN, whose terms
// forbid automated access. Not a security boundary: a guard so no agent uses
// the bridge for them by accident.
// ---------------------------------------------------------------------------

const PIRATE_LABEL = /^(sci-?hub[\w-]*|sci-net|libgen[\w-]*|annas-archive[\w-]*|z-lib[\w-]*|zlibrary[\w-]*|z-library[\w-]*|1lib[\w-]*|b-ok[\w-]*|booksc[\w-]*|singlelogin[\w-]*|libstc[\w-]*)$/i;
const PIRATE_SUFFIXES = ['library.lol', 'gen.lib.rus.ec'];
const LEGIT_EXCEPTIONS = ['copernicus.eu']; // scihub.copernicus.eu is ESA satellite data

export function blockReason(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'not a valid URL';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `protocol ${u.protocol} is not allowed`;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');

  if (isPrivateHost(host)) return 'local and private network addresses are not allowed';

  const labels = host.split('.');
  if (!LEGIT_EXCEPTIONS.some((s) => host === s || host.endsWith('.' + s))) {
    if (labels.some((l) => PIRATE_LABEL.test(l)) || PIRATE_SUFFIXES.some((s) => host === s || host.endsWith('.' + s))) {
      return 'pirate library (Sci-Hub, LibGen, Anna\'s Archive, Z-Library and mirrors) - blocked by the bridge policy';
    }
  }
  if (labels[0] === 'scholar' && labels.includes('google')) return 'Google Scholar - automated access violates its terms; blocked by the bridge policy';
  if (host.endsWith('scholar.googleusercontent.com')) return 'Google Scholar cache - blocked by the bridge policy';
  if (host === 'ssrn.com' || host.endsWith('.ssrn.com')) return 'SSRN - automated access violates its terms; blocked by the bridge policy';
  return null;
}

function isPrivateHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const h = host.replace(/^\[|\]$/g, '');
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 127 || a === 10 || a === 0 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (net.isIPv6(h)) {
    const x = h.toLowerCase();
    return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80') || x.startsWith('::ffff:127.');
  }
  return false;
}

// ---------------------------------------------------------------------------
// Sites where the plain HTTP path is pointless: they need the user's session
// (institutional access) or a real browser (JavaScript, bot protection).
// ---------------------------------------------------------------------------

const BROWSER_FIRST = [
  'sciencedirect.com', 'elsevier.com', 'cell.com', 'thelancet.com',
  'ieeexplore.ieee.org', 'dl.acm.org', 'link.springer.com', 'springer.com', 'nature.com',
  'onlinelibrary.wiley.com', 'wiley.com', 'tandfonline.com', 'journals.sagepub.com', 'jstor.org',
  'cambridge.org', 'academic.oup.com', 'emerald.com', 'degruyter.com', 'iopscience.iop.org',
  'pubs.acs.org', 'pubs.rsc.org', 'pubs.aip.org', 'journals.aps.org', 'science.org', 'pnas.org',
  'mdpi.com', 'frontiersin.org', 'researchgate.net', 'dergipark.org.tr', 'proquest.com', 'ebsco.com',
  'webofscience.com', 'clarivate.com', 'wos-journal.info', 'scopus.com', 'scimagojr.com', 'worldscientific.com',
  'inderscience.com', 'igi-global.com', 'informs.org', 'aeaweb.org', 'usenix.org',
  // Research repositories: pages built by JavaScript, and the upload forms need the user's session.
  'osf.io', 'zenodo.org', 'figshare.com',
  // Library remote access (VETIS): databases are served under this host to a signed-in reader.
  'vetisonline.com',
];

export function prefersBrowser(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    // Their APIs (api.osf.io, zenodo.org/api, api.figshare.com) answer plain HTTP with JSON.
    if (/^api\./.test(host) || /^\/api\//.test(u.pathname)) return false;
    if (/(^|\.)(ezproxy|proxy|openathens|shibboleth)[\w-]*\./.test(host)) return true;
    return BROWSER_FIRST.some((d) => host === d || host.endsWith('.' + d));
  } catch {
    return false;
  }
}

// A sign-in page (publisher, Clarivate, Scopus, university SSO, OpenAthens):
// only the user can get past it, in the bridge window.
export function loginWall(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (/^(access\.clarivate\.com|id\.elsevier\.com|idp\.springer\.com|login\.openathens\.net|my\.openathens\.net)$/.test(host)) return true;
    // Whole host labels only: "authors.elsevier.com" is not a sign-in host.
    if (/(^|\.)(login|signin|sso|idp|auth|wayf|shibboleth|openathens|adfs)\d*\./.test(host)) return true;
    // VETIS, the remote access of many Turkish university libraries: without a session its start page
    // has p=0 or no p (signed in: p=1), and a database address ends at /coproxy/error/401.
    if (/\/vetis\w*\/(index\.php)?$/i.test(u.pathname) && (u.searchParams.get('p') || '0') === '0') return true;
    if (host.endsWith('.vetisonline.com') && /^\/coproxy\/error\/401/.test(u.pathname)) return true;
    return /\/(login|log-in|signin|sign-in|showLogin|ssostart|wayf|Shibboleth\.sso|idp\/profile|oauth2?\/authorize|saml2?)(\/|\.|$)/i.test(u.pathname);
  } catch {
    return false;
  }
}

export function isPublisherHost(url) {
  return prefersBrowser(url);
}

// ---------------------------------------------------------------------------
// Chat pages of AI services. Their terms forbid automated use, and accounts are
// closed for it, so the bridge does not click, type or upload there. Reading a
// shared conversation link is reading a page and stays allowed. ask_ai reaches
// ChatGPT and Gemini through their official routes instead.
// ---------------------------------------------------------------------------

const CHAT_UI = ['chatgpt.com', 'chat.openai.com', 'gemini.google.com', 'aistudio.google.com', 'claude.ai', 'copilot.microsoft.com', 'perplexity.ai', 'chat.deepseek.com', 'grok.com', 'chat.mistral.ai'];

export function chatUiRefusal(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (!CHAT_UI.some((d) => host === d || host.endsWith('.' + d))) return null;
    return `${host} is the chat page of an AI service. Its terms forbid automated use and can get the user's account closed, so the generic tools do not click, type or upload there. Use ask_ai (provider "chatgpt" or "gemini"), which goes through the official CLI or API, or ask_chatgpt_web where the user has turned it on.`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Uploads: only files that exist, and never key or credential files. A page
// cannot talk an agent into sending those through the bridge.
// ---------------------------------------------------------------------------

const SECRET_FILE = /(^|[\\/])(\.env(\.[^\\/]*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(\.json)?|id_(rsa|dsa|ecdsa|ed25519)[^\\/]*|[^\\/]*\.(pem|key|pfx|p12|kdbx|ppk)|Login Data|Cookies|Local State)$/i;
const SECRET_DIR = /(^|[\\/])(\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.docker|\.claude|claude-web-bridge[\\/]+(chrome-profile|fallback-profile))([\\/]|$)/i;

export function uploadRefusal(file) {
  if (SECRET_DIR.test(file) || SECRET_FILE.test(file)) {
    return `${file} looks like a key, password or settings file; the bridge does not upload those. If the user really wants it uploaded, they can do it themselves in the bridge window.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Input normalisation: URL, DOI ("10.x/y", "doi:10.x/y", "doi.org/10.x/y").
// ---------------------------------------------------------------------------

export function normalizeTarget(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('empty URL');
  s = s.replace(/^doi:\s*/i, '');
  if (/^10\.\d{4,9}\/\S+$/.test(s)) return 'https://doi.org/' + s;
  if (/^(dx\.)?doi\.org\//i.test(s)) return 'https://' + s;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
  return new URL(s).toString();
}

// ---------------------------------------------------------------------------
// Pacing. Publisher licences forbid bulk or systematic downloading, so the
// bridge works one item at a time at a human pace, with an hourly cap.
// ---------------------------------------------------------------------------

// A site that shows a bot check is telling us to slow down: visits to it are
// spaced further apart for a while. A site that restricts access outright is
// left alone until the restriction is likely to be over.
const SLOW_GAP_MS = 15_000;
const SLOW_FOR_MS = 30 * 60_000;
const BLOCKED_FOR_MS = 60 * 60_000;
const PACE_KEEP_MS = 24 * 3600_000;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Read, change and write the shared file as one step. The lock is a folder,
// which only one process can create; a lock left by a dead process is removed.
async function updatePace(change) {
  const lock = PACE_FILE + '.lock';
  fs.mkdirSync(path.dirname(PACE_FILE), { recursive: true });
  let held = false;
  const t0 = Date.now();
  while (!held && Date.now() - t0 < 3000) {
    try {
      fs.mkdirSync(lock);
      held = true;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmdirSync(lock);
      } catch {}
      await wait(20 + Math.random() * 30);
    }
  }
  try {
    let hosts = {};
    try {
      hosts = JSON.parse(fs.readFileSync(PACE_FILE, 'utf8')) || {};
    } catch {}
    const result = change(hosts);
    const old = Date.now() - PACE_KEEP_MS;
    for (const [h, v] of Object.entries(hosts)) if (!((v.last || 0) > old)) delete hosts[h];
    fs.writeFileSync(PACE_FILE, JSON.stringify(hosts));
    return result;
  } finally {
    if (held) {
      try {
        fs.rmdirSync(lock);
      } catch {}
    }
  }
}

const hostOf = (url) => {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname : null;
  } catch {
    return null;
  }
};

// Take the next free moment for this site and wait for it. The moment is
// booked before the wait, so calls made at the same time, also from other
// agent sessions, queue up instead of going out together.
export async function pace(url) {
  const host = hostOf(url);
  if (!host) return;
  const base = isPublisherHost(url) ? 4000 : 1500;
  const slot = await updatePace((hosts) => {
    const now = Date.now();
    const h = hosts[host] || {};
    if (h.blockedUntil > now) return { blockedUntil: h.blockedUntil };
    const gap = h.slowUntil > now ? Math.max(base, SLOW_GAP_MS) : base;
    const at = Math.max(now, (h.last || 0) + gap);
    hosts[host] = { ...h, last: at };
    return { at };
  });
  if (slot.blockedUntil) {
    const minutes = Math.ceil((slot.blockedUntil - Date.now()) / 60_000);
    throw new Error(
      `${host} has restricted access from this computer (too many or too fast visits). The bridge leaves it alone for another ${minutes} min. ` +
        'Do not look for a way around it: use open sources, or ask the user to open the page in their own browser. If the site works again for the user, web_open clears this.'
    );
  }
  const ms = slot.at - Date.now();
  if (ms > 0) await wait(ms);
}

// kind: 'blocked' (access restricted, nothing to click) or any other bot check.
export async function noteBotCheck(url, kind) {
  const host = hostOf(url);
  if (!host) return;
  await updatePace((hosts) => {
    const now = Date.now();
    const h = { last: now, ...hosts[host], slowUntil: now + SLOW_FOR_MS };
    if (kind === 'blocked') h.blockedUntil = now + BLOCKED_FOR_MS;
    hosts[host] = h;
  });
}

// The site shows its normal page again.
export async function clearRestriction(url) {
  const host = hostOf(url);
  if (!host) return;
  await updatePace((hosts) => {
    if (hosts[host]) delete hosts[host].blockedUntil;
  });
}

export const DOWNLOAD_CAP_PER_HOST_HOUR = Number(process.env.WEB_BRIDGE_HOST_CAP || 20);
export const DOWNLOAD_CAP_TOTAL_HOUR = Number(process.env.WEB_BRIDGE_TOTAL_CAP || 60);

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { downloads: [] };
  }
}

export function checkDownloadQuota(url) {
  const host = new URL(url).hostname;
  const since = Date.now() - 3600_000;
  const recent = (readState().downloads || []).filter((d) => d.t > since);
  const hostCount = recent.filter((d) => d.host === host).length;
  if (hostCount >= DOWNLOAD_CAP_PER_HOST_HOUR) {
    return `hourly download cap for ${host} reached (${DOWNLOAD_CAP_PER_HOST_HOUR}). Publisher licences forbid bulk downloading; wait or ask the user.`;
  }
  if (recent.length >= DOWNLOAD_CAP_TOTAL_HOUR) {
    return `hourly total download cap reached (${DOWNLOAD_CAP_TOTAL_HOUR}); wait or ask the user.`;
  }
  return null;
}

export function recordDownload(url) {
  const state = readState();
  const since = Date.now() - 24 * 3600_000;
  state.downloads = (state.downloads || []).filter((d) => d.t > since);
  state.downloads.push({ t: Date.now(), host: new URL(url).hostname });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

export function quotaSummary() {
  const since = Date.now() - 3600_000;
  const recent = (readState().downloads || []).filter((d) => d.t > since);
  const byHost = {};
  for (const d of recent) byHost[d.host] = (byHost[d.host] || 0) + 1;
  return { lastHour: recent.length, byHost };
}
