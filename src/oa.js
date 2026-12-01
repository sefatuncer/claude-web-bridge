import { blockReason } from './policy.js';
import { getJson } from './openapi.js';

// Legal open copies of a paper (repository versions, preprints, PMC), found
// through OpenAlex and Semantic Scholar. Requests are anonymous: no e-mail,
// no API key.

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

  // Europe PMC: open-access biomedical papers, PDFs without a bot check.
  try {
    const ep = await getJson(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=DOI:%22${encodeURIComponent(doi)}%22&resultType=core&format=json`);
    const r = ep.resultList.result[0];
    if (r && r.doi && r.doi.toLowerCase() === doi.toLowerCase()) {
      for (const f of (r.fullTextUrlList && r.fullTextUrlList.fullTextUrl) || []) {
        if (f.availabilityCode === 'OA' && f.documentStyle === 'pdf') add(f.url, `Europe PMC (${f.site})`, null);
      }
      if (r.pmcid && r.isOpenAccess === 'Y') add(`https://pmc.ncbi.nlm.nih.gov/articles/${r.pmcid}/`, 'PubMed Central', null);
    }
  } catch {
    // not in Europe PMC
  }

  // Prefer direct PDFs, then the published version.
  const rank = (c) => (/\.pdf($|\?)|\/pdf\b/i.test(c.url) ? 0 : 1) + (c.version === 'publishedVersion' ? 0 : 0.5);
  return out.sort((a, b) => rank(a) - rank(b));
}
