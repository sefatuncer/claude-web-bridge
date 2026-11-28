import { FETCH_USER_AGENT } from './config.js';
import { getPage, navigate } from './browser.js';
import { pace, normalizeTarget, blockReason } from './policy.js';

// Finds a journal's author guidelines ("Guide for Authors", "Submission
// guidelines", "Yazım kuralları"). Known publisher URL patterns first, then
// the best matching link on the journal home page.

const ISSN_RE = /^\d{4}-?\d{3}[\dxX]$/;
const GUIDE_LINK = [
  [/guide for authors|author guidelines|guidelines for authors|instructions (for|to) authors|author instructions|submission guidelines|yazım kuralları|yazim kurallari|yazar rehberi/i, 10],
  [/information for authors|preparing your (manuscript|paper|submission)|manuscript preparation|author information|submission instructions/i, 7],
  [/for authors|yazarlar için|submit (a|your) (manuscript|paper)/i, 3],
];

function patternCandidates(finalUrl) {
  let u;
  try {
    u = new URL(finalUrl);
  } catch {
    return [];
  }
  const h = u.hostname.replace(/^www\./, '');
  const p = u.pathname;
  let m;
  if (h === 'sciencedirect.com' && (m = p.match(/^\/journal\/([^/]+)/))) return [`https://www.sciencedirect.com/journal/${m[1]}/publish/guide-for-authors`];
  if (h === 'link.springer.com' && (m = p.match(/^\/journal\/(\d+)/))) return [`https://link.springer.com/journal/${m[1]}/submission-guidelines`];
  if (h === 'mdpi.com' && (m = p.match(/^\/journal\/([^/]+)/))) return [`https://www.mdpi.com/journal/${m[1]}/instructions`];
  if (h === 'frontiersin.org' && (m = p.match(/^\/journals\/([^/]+)/))) return [`https://www.frontiersin.org/journals/${m[1]}/for-authors/author-guidelines`];
  if (h === 'tandfonline.com' && (m = p.match(/\/(?:toc|journals)\/([a-z0-9]+)/i))) return [`https://www.tandfonline.com/action/authorSubmission?journalCode=${m[1]}&page=instructions`];
  if (h === 'journals.sagepub.com' && (m = p.match(/\/(?:home|toc)\/([a-z0-9]+)/i))) return [`https://journals.sagepub.com/author-instructions/${m[1].toUpperCase()}`];
  if (h === 'academic.oup.com' && (m = p.match(/^\/([^/]+)/))) return [`https://academic.oup.com/${m[1]}/pages/General_Instructions`];
  if (h === 'dergipark.org.tr' && (m = p.match(/\/pub\/([^/]+)/))) return [`https://dergipark.org.tr/tr/pub/${m[1]}/writing-rules`];
  if (h === 'onlinelibrary.wiley.com' && (m = p.match(/\/journal\/(\d{7}[\dX])/i))) {
    return [`https://onlinelibrary.wiley.com/page/journal/${m[1]}/homepage/author-guidelines`, `https://onlinelibrary.wiley.com/page/journal/${m[1]}/homepage/forauthors.html`];
  }
  return [];
}

async function openAlexJournal(q) {
  const get = async (url) => {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': FETCH_USER_AGENT }, signal: AbortSignal.timeout(15000) });
      return r.ok ? r.json() : null;
    } catch {
      return null;
    }
  };
  if (ISSN_RE.test(q)) {
    const issn = (q.includes('-') ? q : `${q.slice(0, 4)}-${q.slice(4)}`).toUpperCase();
    return get(`https://api.openalex.org/sources/issn:${issn}`);
  }
  const j = await get(`https://api.openalex.org/sources?search=${encodeURIComponent(q)}&per-page=8`);
  if (!j || !j.results || !j.results.length) return null;
  const lower = q.toLowerCase();
  return j.results.find((s) => (s.display_name || '').toLowerCase() === lower) || j.results.find((s) => s.type === 'journal') || j.results[0];
}

async function looksLikeGuide(p) {
  return p.evaluate(() => {
    const t = (document.body ? document.body.innerText : '').toLowerCase();
    if (t.length < 1500) return false;
    if (/page not found|404 error|sayfa bulunamadı|we can.t find that page/.test(t.slice(0, 3000))) return false;
    const words = ['manuscript', 'submission', 'references', 'abstract', 'figures', 'word', 'format', 'peer review', 'makale', 'kaynakça', 'öz'];
    return words.filter((w) => t.includes(w)).length >= 4;
  });
}

async function bestGuideLink(p) {
  const links = await p.evaluate(() =>
    [...document.querySelectorAll('a[href]')].map((a) => ({ href: a.href, text: `${a.innerText || ''} ${a.getAttribute('aria-label') || ''} ${a.getAttribute('title') || ''}`.replace(/\s+/g, ' ').trim() }))
  );
  let best = null;
  for (const l of links) {
    if (!/^https?:/.test(l.href) || l.text.length > 80) continue;
    let score = 0;
    for (const [re, s] of GUIDE_LINK) if (re.test(l.text)) score = Math.max(score, s);
    if (/guide-for-authors|author-guidelines|instructions|submission-guidelines|writing-rules|forauthors/i.test(l.href)) score += 2;
    if (score > 0 && (!best || score > best.score)) best = { ...l, score };
  }
  return best;
}

async function tryUrl(p, url) {
  if (blockReason(url)) return false;
  await pace(url);
  const nav = await navigate(p, url);
  if (nav.challenge || nav.download || (nav.status && nav.status >= 400)) return false;
  return looksLikeGuide(p);
}

// Returns { url, how, journal } or throws with what was tried.
export async function findGuide({ journal, homepage }) {
  const q = String(journal || '').trim();
  let home = homepage || null;
  let name = null;
  if (!home && /^https?:\/\/|^www\./i.test(q)) home = q;
  if (!home) {
    const src = await openAlexJournal(q);
    if (!src) throw new Error(`Journal "${q}" not found in OpenAlex. Pass homepage= with the journal's page.`);
    name = src.display_name;
    home = src.homepage_url;
    if (!home) throw new Error(`OpenAlex has no homepage for ${name}. Pass homepage= with the journal's page.`);
  }
  home = normalizeTarget(home);
  const p = await getPage();
  const tried = [];

  await pace(home);
  const nav = await navigate(p, home);
  if (nav.challenge) throw new Error(`Bot check on the journal page ${nav.finalUrl}; ask the user to pass it via web_open, then retry.`);
  const homeFinal = nav.finalUrl;

  for (const c of patternCandidates(homeFinal)) {
    tried.push(c);
    if (await tryUrl(p, c)) return { url: p.url(), how: 'publisher URL pattern', journal: name, home: homeFinal };
  }

  if (p.url() !== homeFinal) await navigate(p, homeFinal);
  const link = await bestGuideLink(p);
  if (link) {
    tried.push(link.href);
    if (await tryUrl(p, link.href)) return { url: p.url(), how: `link "${link.text}" on the journal page`, journal: name, home: homeFinal };
    // Some sites put a second hub page in between ("For authors" -> "Author guidelines").
    const inner = await bestGuideLink(p);
    if (inner && inner.href !== link.href && inner.score >= 7) {
      tried.push(inner.href);
      if (await tryUrl(p, inner.href)) return { url: p.url(), how: `link "${inner.text}"`, journal: name, home: homeFinal };
    }
  }
  throw new Error(`No author guidelines found from ${homeFinal}. Tried: ${tried.join(', ') || 'nothing matched'}. Use web_snapshot on the journal page to look for it.`);
}
