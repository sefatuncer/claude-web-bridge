import { FETCH_USER_AGENT } from './config.js';
import { blockReason } from './policy.js';

// Legal open copies of a paper (repository versions, preprints, PMC), found
// through OpenAlex and Semantic Scholar. Requests are anonymous: no e-mail,
// no API key.

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': FETCH_USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export function doiFromUrl(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)doi\.org$/i.test(u.hostname)) return decodeURIComponent(u.pathname.slice(1));
  } catch {
    // not a URL
  }
  return null;
}

export async function findOaCopies(doi) {
  const out = [];
  const seen = new Set();
  const add = (url, source, version) => {
    if (!url || seen.has(url) || blockReason(url)) return;
    seen.add(url);
    out.push({ url, source, version: version || null });
  };

  try {
    const w = await getJson(`https://api.openalex.org/works/doi:${doi}`);
    const locs = [w.best_oa_location, ...(w.locations || [])].filter((l) => l && l.is_oa);
    for (const l of locs) add(l.pdf_url, (l.source && l.source.display_name) || 'repository', l.version);
    for (const l of locs) if (!l.pdf_url) add(l.landing_page_url, (l.source && l.source.display_name) || 'repository', l.version);
  } catch {
    // OpenAlex down or unknown DOI
  }

  try {
    const p = await getJson(`https://api.semanticscholar.org/graph/v1/paper/DOI:${doi}?fields=openAccessPdf,externalIds`);
    if (p.openAccessPdf && p.openAccessPdf.url) add(p.openAccessPdf.url, 'Semantic Scholar link', null);
    const ids = p.externalIds || {};
    if (ids.ArXiv) add(`https://arxiv.org/pdf/${ids.ArXiv}`, 'arXiv', 'submittedVersion');
    if (ids.PubMedCentral) add(`https://pmc.ncbi.nlm.nih.gov/articles/PMC${ids.PubMedCentral}/`, 'PubMed Central', null);
  } catch {
    // rate limited or unknown
  }

  // Prefer direct PDFs, then the published version.
  const rank = (c) => (/\.pdf($|\?)|\/pdf\b/i.test(c.url) ? 0 : 1) + (c.version === 'publishedVersion' ? 0 : 0.5);
  return out.sort((a, b) => rank(a) - rank(b));
}
