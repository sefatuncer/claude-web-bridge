import { getPage, navigate } from './browser.js';
import { pace, normalizeTarget, blockReason } from './policy.js';
import { findJournal, recentDoi, isIssn, normIssn, openAlexLimited, OPENALEX_PAUSED_NOTE } from './openapi.js';

// Finds a journal's author guidelines ("Guide for Authors", "Submission
// guidelines", "Yazım kuralları"). Starts from the journal's homepage, or,
// when there is no usable one, from a recent article of the journal. On each
// start page: known publisher URL patterns first, then the best matching link.
// The same search finds a journal's special issues and calls for papers.

const GUIDE_LINK = [
  [/guide (for|to) authors|author'?s? guidelines|guidelines (for|to) authors|instructions? (for|to) authors|author instructions|information (for|to) authors|submission guidelines|yazım kuralları|yazim kurallari|yazar rehberi|yazarlara bilgi|yazarlara yönelik/i, 10],
  [/preparing your (manuscript|paper|submission)|manuscript preparation|author information|submission instructions|notes (for|to) contributors/i, 7],
  [/for authors|yazarlar için|submit (a|your) (manuscript|paper)/i, 3],
];

// Special issues, article collections and calls for papers. A list page
// ("Special issues") scores above a link to one issue ("... Special Issue").
const CALLS_LINK = [
  [/calls? for papers|open special issues|özel sayılar|makale çağrı/i, 10],
  [/special issues\b|article collections|topical collections|collections and calls|research topics|themed issues|focus issues|thematic series|özel sayı/i, 8],
  [/special issue\b|\bcollections\b/i, 4],
];

export function callCandidates(finalUrl) {
  let u;
  try {
    u = new URL(finalUrl);
  } catch {
    return [];
  }
  const h = u.hostname.replace(/^www\./, '');
  const p = u.pathname;
  let m;
  // Elsevier sends the call-for-papers page to the journal home when no call is open.
  if (h === 'sciencedirect.com' && (m = p.match(/^\/journal\/([^/]+)/))) {
    return [`https://www.sciencedirect.com/journal/${m[1]}/about/call-for-papers`, `https://www.sciencedirect.com/journal/${m[1]}/special-issues`];
  }
  if (h === 'link.springer.com' && (m = p.match(/^\/journal\/(\d+)/))) return [`https://link.springer.com/journal/${m[1]}/collections?filter=Open`];
  if (h === 'mdpi.com' && (m = p.match(/^\/journal\/([^/]+)/))) return [`https://www.mdpi.com/journal/${m[1]}/special_issues`];
  if (h === 'frontiersin.org' && (m = p.match(/^\/journals\/([^/]+)/))) return [`https://www.frontiersin.org/journals/${m[1]}/research-topics`];
  if (/(^|\.)onlinelibrary\.wiley\.com$/.test(h) && (m = p.match(/\/journal\/(\d{7}[\dX])/i))) {
    return [`https://${u.hostname}/page/journal/${m[1]}/homepage/call-for-papers`];
  }
  return [];
}

export function patternCandidates(finalUrl) {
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
  if (h === 'academic.oup.com' && (m = p.match(/^\/([a-z0-9-]+)(?:\/|$)/i)) && !/^(journals|pages|search-results|my-account|books)$/i.test(m[1])) {
    return [`https://academic.oup.com/${m[1]}/pages/General_Instructions`];
  }
  if (h === 'dergipark.org.tr' && (m = p.match(/\/pub\/([^/]+)/))) return [`https://dergipark.org.tr/tr/pub/${m[1]}/writing-rules`];
  if (h === 'onlinelibrary.wiley.com' && (m = p.match(/\/journal\/(\d{7}[\dX])/i))) {
    return [`https://onlinelibrary.wiley.com/page/journal/${m[1]}/homepage/author-guidelines`, `https://onlinelibrary.wiley.com/page/journal/${m[1]}/homepage/forauthors.html`];
  }
  return [];
}

// OpenAlex sometimes lists a publisher's catalogue page instead of the journal.
export function usableHome(url) {
  try {
    const u = new URL(url);
    if (/\/browse\/|journals-and-books|\/search\b|\/catalog/i.test(u.pathname)) return false;
    // Elsevier sends retired journal homepages to its journal list, which
    // prints the metrics of many other journals.
    if (/^\/products\/journals\/?$/i.test(u.pathname) || u.searchParams.has('query')) return false;
    if (u.pathname.replace(/\/+$/, '') === '' && /sciencedirect|springer|wiley|tandfonline|sagepub|oup\.com|mdpi|frontiersin|elsevier|cambridge/.test(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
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

async function looksLikeCalls(p) {
  return p.evaluate(() => {
    const t = (document.body ? document.body.innerText : '').toLowerCase();
    if (t.length < 400) return false;
    if (/page not found|404 error|sayfa bulunamadı|we can.t find that page/.test(t.slice(0, 3000))) return false;
    const words = ['special issue', 'call for papers', 'calls for papers', 'guest editor', 'deadline', 'collection', 'research topic', 'submission', 'özel sayı'];
    return words.filter((w) => t.includes(w)).length >= 2;
  });
}

const KINDS = {
  guide: {
    links: GUIDE_LINK,
    href: /guide-for-authors|author-guidelines|instructions|submission-guidelines|writing-rules|forauthors|information[_-](to|for)[_-]authors/i,
    candidates: (url) => patternCandidates(url),
    looksLike: looksLikeGuide,
    fromHome: false,
  },
  calls: {
    links: CALLS_LINK,
    href: /call-?for-?papers|special[-_]?issues|collections|research-topics|\bcfp\b/i,
    candidates: (url) => callCandidates(url),
    looksLike: looksLikeCalls,
    // An article page seldom links to the calls; the journal home does.
    fromHome: true,
  },
};

const samePage = (a, b) => {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.hostname === y.hostname && x.pathname.replace(/\/+$/, '') === y.pathname.replace(/\/+$/, '') && x.search === y.search;
  } catch {
    return false;
  }
};

async function pageLinks(p) {
  return p.evaluate(() =>
    [...document.querySelectorAll('a[href]')].map((a) => ({ href: a.href, text: `${a.innerText || ''} ${a.getAttribute('aria-label') || ''} ${a.getAttribute('title') || ''}`.replace(/\s+/g, ' ').trim() }))
  );
}

async function bestLink(p, K) {
  let best = null;
  const here = p.url();
  for (const l of await pageLinks(p)) {
    if (!/^https?:/.test(l.href) || l.text.length > 80) continue;
    // A publisher-wide list ("Browse open Calls for Papers") is not this journal's page.
    if (K === KINDS.calls && (!usableHome(l.href) || samePage(l.href.split('#')[0], here.split('#')[0]))) continue;
    let score = 0;
    for (const [re, s] of K.links) if (re.test(l.text)) score = Math.max(score, s);
    if (score > 0 && K.href.test(l.href)) score += 2;
    if (score > 0 && (!best || score > best.score)) best = { ...l, score };
  }
  return best;
}

// On an article page: the link to the journal's own home, if it is on a
// publisher whose guide URL pattern is known.
export async function journalHomeLink(p, name) {
  const host = new URL(p.url()).hostname;
  const links = (await pageLinks(p)).filter((l) => /^https?:/.test(l.href) && new URL(l.href).hostname === host && patternCandidates(l.href).length);
  if (!links.length) return null;
  const n = (name || '').toLowerCase();
  const named = n && links.find((l) => l.text.toLowerCase().includes(n));
  if (named) return named.href;
  // Links to several journals (a catalogue page): do not guess.
  const journals = new Set(links.map((l) => patternCandidates(l.href)[0]));
  return journals.size === 1 ? links[0].href : null;
}

async function tryUrl(p, url, K, homes = []) {
  if (blockReason(url)) return false;
  try {
    await pace(url);
  } catch {
    return false; // the site restricts access for now
  }
  const nav = await navigate(p, url);
  if (nav.challenge || nav.download || (nav.status && nav.status >= 400)) return false;
  // Sent back to the journal home: the page does not exist for this journal.
  if (homes.some((h) => h && samePage(nav.finalUrl, h))) return false;
  return K.looksLike(p);
}

// Looks for the guide starting from one page (journal home or article).
async function fromStart(p, start, name, tried, K) {
  let nav;
  try {
    await pace(start);
    nav = await navigate(p, start);
  } catch (e) {
    tried.push(`${start} (${String(e.message).split('\n')[0].slice(0, 80)})`);
    return null;
  }
  const startFinal = nav.finalUrl;
  if (!usableHome(startFinal)) {
    tried.push(`${start} (ends on the catalogue page ${startFinal})`);
    return null;
  }
  let home = null;
  let cands = K.candidates(startFinal);
  if (!cands.length && nav.challenge) cands = K.candidates(start);
  if (!cands.length && !nav.challenge) {
    home = await journalHomeLink(p, name);
    if (home) cands = K.candidates(home);
  }
  for (const c of cands) {
    if (tried.includes(c)) continue;
    tried.push(c);
    if (await tryUrl(p, c, K, [startFinal, home])) return { url: p.url(), how: 'publisher URL pattern', home: startFinal };
  }
  if (nav.challenge) {
    tried.push(`${startFinal} (bot check)`);
    return null;
  }

  const linkPage = (K.fromHome && home) || startFinal;
  if (p.url() !== linkPage) await navigate(p, linkPage);
  const link = await bestLink(p, K);
  if (link && !tried.includes(link.href)) {
    tried.push(link.href);
    if (await tryUrl(p, link.href, K, [linkPage])) return { url: p.url(), how: `link "${link.text}" on ${linkPage}`, home: startFinal };
    // Some sites put a second hub page in between ("For authors" -> "Author guidelines").
    const inner = await bestLink(p, K);
    if (inner && !tried.includes(inner.href) && inner.score >= 7) {
      tried.push(inner.href);
      if (await tryUrl(p, inner.href, K, [linkPage])) return { url: p.url(), how: `link "${inner.text}"`, home: startFinal };
    }
  } else if (!link) {
    tried.push(`${linkPage} (no matching link on the page)`);
  }
  return null;
}

// Returns { url, how, journal } or throws with what was tried. kind "calls"
// looks for the special issues / calls for papers page instead of the guide.
export async function findGuide({ journal, homepage, kind = 'guide' }) {
  const K = KINDS[kind];
  const q = String(journal || '').trim();
  const issn = isIssn(q) ? normIssn(q) : null;
  let home = homepage || null;
  let src = null;
  if (!home && /^https?:\/\/|^www\./i.test(q)) home = q;
  if (!home) {
    src = await findJournal(q);
    if (src && src.homepage_url && usableHome(src.homepage_url)) home = src.homepage_url;
  }
  const name = (src && src.display_name) || null;
  const p = await getPage();
  const tried = [];

  if (home) {
    const found = await fromStart(p, normalizeTarget(home), name, tried, K);
    if (found) return { ...found, journal: name };
  }
  // No usable homepage, or nothing there: a recent article sits on the real site.
  if (!homepage && (src || issn)) {
    const doi = await recentDoi(src || { issn: [issn] });
    if (doi) {
      const found = await fromStart(p, `https://doi.org/${doi}`, name, tried, K);
      if (found) return { ...found, how: `${found.how} (via a recent article, doi:${doi})`, journal: name };
    } else {
      tried.push('no recent article found in OpenAlex or Crossref');
    }
  }
  if (!home && !src && !issn) {
    throw new Error(`Journal "${q}" not found in Crossref or OpenAlex. Pass its ISSN, or homepage= with the journal's page.${openAlexLimited() ? ` ${OPENALEX_PAUSED_NOTE}` : ''}`);
  }
  throw new Error(
    `No ${kind === 'calls' ? 'special issues or calls for papers page' : 'author guidelines'} found${name ? ` for ${name}` : ''}. Tried: ${tried.join(', ') || 'nothing matched'}. ` +
      (kind === 'calls' ? 'The journal may have none. ' : '') +
      'Open the journal page with web_read and look for the link (web_snapshot shows all links), or pass homepage=.'
  );
}
