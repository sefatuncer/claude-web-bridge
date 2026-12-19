import { FETCH_USER_AGENT } from './config.js';

// Anonymous requests to open scholarly APIs (Crossref, OpenAlex, Semantic
// Scholar, Europe PMC): no e-mail, no API key.
//
// OpenAlex gives each network a small free daily budget, and searches cost
// far more of it than single lookups. So journals are searched by title in
// Crossref, and OpenAlex is asked only for single records (by ISSN or DOI).
// Once OpenAlex refuses for budget reasons it is skipped for a while.

const ISSN_RE = /^\d{4}-?\d{3}[\dxX]$/;
let openAlexPausedUntil = 0;

export const normIssn = (q) => (q.includes('-') ? q : `${q.slice(0, 4)}-${q.slice(4)}`).toUpperCase();
export const isIssn = (q) => ISSN_RE.test(String(q).trim());

export function openAlexLimited() {
  return Date.now() < openAlexPausedUntil;
}

export async function getJson(url, { timeoutMs = 15000 } = {}) {
  const openAlex = url.startsWith('https://api.openalex.org/');
  if (openAlex && openAlexLimited()) return null;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': FETCH_USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (openAlex && (r.status === 429 || r.status === 402)) {
      openAlexPausedUntil = Date.now() + 30 * 60 * 1000;
      return null;
    }
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

function crossrefJournal(m) {
  if (!m || !m.title) return null;
  return { display_name: m.title, issn: m.ISSN || [], host_organization_name: m.publisher, homepage_url: null, from: 'Crossref' };
}

// A journal by ISSN or title: OpenAlex record when available (homepage,
// citation stats), otherwise what Crossref knows (title, ISSNs, publisher).
export async function findJournal(query) {
  const q = String(query || '').trim();
  if (!q) return null;
  if (isIssn(q)) {
    const issn = normIssn(q);
    const oa = await getJson(`https://api.openalex.org/sources/issn:${issn}`);
    if (oa && oa.id) return { ...oa, from: 'OpenAlex' };
    const cr = await getJson(`https://api.crossref.org/journals/${issn}`);
    return crossrefJournal(cr && cr.message);
  }
  // Crossref's journal search returns nothing when the query holds "&"
  // ("Computers & Security"), and titles mix "&" and "and"; compare letters
  // and digits only (any script, so Turkish titles keep their words).
  const norm = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/&amp;|&/g, ' and ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  const STOP = new Set(['and', 'the', 'of', 'for', 'in', 'on', 'ile', 've']);
  const nq = norm(q);
  const words = nq.split(' ').filter((w) => w.length > 2 && !STOP.has(w));
  const cq = nq.split(' ').filter((w) => w !== 'and').join(' ');
  const j = await getJson(`https://api.crossref.org/journals?query=${encodeURIComponent(cq)}&rows=20`);
  const items = (j && j.message && j.message.items) || [];
  const hit =
    items.find((i) => norm(i.title) === nq) ||
    items.find((i) => words.length && words.every((w) => norm(i.title).split(' ').includes(w)));
  if (hit) {
    for (const issn of hit.ISSN || []) {
      const oa = await getJson(`https://api.openalex.org/sources/issn:${issn}`);
      if (oa && oa.id) return { ...oa, from: 'OpenAlex' };
    }
    return crossrefJournal(hit);
  }
  // Last resort: OpenAlex search (costly for the daily budget).
  const s = await getJson(`https://api.openalex.org/sources?search=${encodeURIComponent(cq)}&per-page=8`);
  const res = (s && s.results) || [];
  const src = res.find((x) => norm(x.display_name) === nq) || res.find((x) => x.type === 'journal') || res[0];
  return src ? { ...src, from: 'OpenAlex' } : null;
}

// DOI of a recent article of the journal; its landing page is on the
// journal's real site.
export async function recentDoi(journal) {
  for (const issn of (journal && journal.issn) || []) {
    const j = await getJson(`https://api.crossref.org/journals/${issn}/works?rows=1&sort=published&order=desc&select=DOI`);
    const d = j && j.message && j.message.items && j.message.items[0] && j.message.items[0].DOI;
    if (d) return d;
  }
  if (journal && journal.from === 'OpenAlex' && journal.id) {
    const id = String(journal.id).split('/').pop();
    const j = await getJson(`https://api.openalex.org/works?filter=primary_location.source.id:${id},has_doi:true&sort=publication_date:desc&per-page=1&select=doi`);
    const d = j && j.results && j.results[0] && j.results[0].doi;
    if (d) return d.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
  }
  return null;
}

export const OPENALEX_PAUSED_NOTE =
  'OpenAlex refused this network for today (its free daily budget is used up; it resets at midnight UTC), so Crossref and Semantic Scholar were used.';
