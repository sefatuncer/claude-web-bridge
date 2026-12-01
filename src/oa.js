import { blockReason } from './policy.js';
import { getJson } from './openapi.js';

// Legal open copies of a paper: repository versions, preprints, PMC, open
// journals. Sources: OpenAlex, Semantic Scholar, Europe PMC, OpenAIRE (EU
// aggregator of institutional repositories, HAL, Zenodo...) and DOAJ (open
// access journals). All are asked at once; requests are anonymous: no e-mail,
// no API key.

export const OA_SOURCES = 'OpenAlex, Semantic Scholar, Europe PMC, OpenAIRE and DOAJ';

export function doiFromUrl(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)doi\.org$/i.test(u.hostname)) return decodeURIComponent(u.pathname.slice(1));
  } catch {
    // not a URL
  }
  return null;
}

const list = (x) => (Array.isArray(x) ? x : x ? [x] : []);

async function fromOpenAlex(doi) {
  const w = await getJson(`https://api.openalex.org/works/doi:${doi}`);
  if (!w) return [];
  const locs = [w.best_oa_location, ...(w.locations || [])].filter((l) => l && l.is_oa);
  const name = (l) => (l.source && l.source.display_name) || 'repository';
  return [
    ...locs.map((l) => [l.pdf_url, name(l), l.version]),
    ...locs.filter((l) => !l.pdf_url).map((l) => [l.landing_page_url, name(l), l.version]),
  ];
}

async function fromSemanticScholar(doi) {
  const p = await getJson(`https://api.semanticscholar.org/graph/v1/paper/DOI:${doi}?fields=openAccessPdf,externalIds`);
  if (!p) return [];
  const out = [];
  if (p.openAccessPdf && p.openAccessPdf.url) out.push([p.openAccessPdf.url, 'Semantic Scholar link']);
  const ids = p.externalIds || {};
  if (ids.ArXiv) out.push([`https://arxiv.org/pdf/${ids.ArXiv}`, 'arXiv', 'submittedVersion']);
  if (ids.PubMedCentral) out.push([`https://pmc.ncbi.nlm.nih.gov/articles/PMC${ids.PubMedCentral}/`, 'PubMed Central']);
  return out;
}

// Open-access biomedical papers, PDFs without a bot check.
async function fromEuropePmc(doi) {
  const ep = await getJson(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=DOI:%22${encodeURIComponent(doi)}%22&resultType=core&format=json`, { timeoutMs: 10000 });
  const r = ep && ep.resultList && ep.resultList.result && ep.resultList.result[0];
  if (!r || !r.doi || r.doi.toLowerCase() !== doi.toLowerCase()) return [];
  const out = [];
  for (const f of (r.fullTextUrlList && r.fullTextUrlList.fullTextUrl) || []) {
    if (f.availabilityCode === 'OA' && f.documentStyle === 'pdf') out.push([f.url, `Europe PMC (${f.site})`]);
  }
  if (r.pmcid && r.isOpenAccess === 'Y') out.push([`https://pmc.ncbi.nlm.nih.gov/articles/${r.pmcid}/`, 'PubMed Central']);
  return out;
}

// OpenAIRE collects university repositories, HAL, Zenodo and national
// archives; it often lists a repository PDF that OpenAlex does not.
async function fromOpenAire(doi) {
  const j = await getJson(`https://api.openaire.eu/search/publications?doi=${encodeURIComponent(doi)}&format=json`, { timeoutMs: 12000 });
  const results = list(j && j.response && j.response.results && j.response.results.result);
  const out = [];
  for (const r of results) {
    const res = r.metadata && r.metadata['oaf:entity'] && r.metadata['oaf:entity']['oaf:result'];
    for (const i of list(res && res.children && res.children.instance)) {
      if (!i.accessright || i.accessright['@classid'] !== 'OPEN') continue;
      const host = list(i.hostedby).map((h) => h['@name']).find((n) => n && !/^unknown/i.test(n)) || 'repository';
      for (const w of list(i.webresource)) {
        const u = w && w.url && (w.url.$ || w.url);
        // DOI links lead back to the publisher page, which is not a copy.
        if (typeof u === 'string' && !/doi\.org\//i.test(u)) out.push([u, `${host} (via OpenAIRE)`]);
      }
    }
  }
  return out;
}

// Articles in open-access journals (many national journals: Turkish,
// Russian, Latin American...). The journal's own full-text link.
async function fromDoaj(doi) {
  const j = await getJson(`https://doaj.org/api/search/articles/doi:${encodeURIComponent(doi)}`);
  const out = [];
  for (const r of (j && j.results) || []) {
    const b = r.bibjson || {};
    if (!(b.identifier || []).some((x) => x.type === 'doi' && String(x.id).toLowerCase() === doi.toLowerCase())) continue;
    for (const l of b.link || []) {
      if (l.type === 'fulltext' && l.url) out.push([l.url, `${(b.journal && b.journal.title) || 'open-access journal'} (via DOAJ)`, 'publishedVersion']);
    }
  }
  return out;
}

// Index and metadata pages that never hold the paper itself.
const NOT_A_COPY = /^https?:\/\/([\w-]+\.)*(scopus\.com|webofscience\.com|doaj\.org\/article|ebsco\.com|proquest\.com)/i;

export async function findOaCopies(doi) {
  const sources = [fromOpenAlex, fromSemanticScholar, fromEuropePmc, fromOpenAire, fromDoaj];
  const found = await Promise.all(sources.map((f) => f(doi).catch(() => [])));
  const out = [];
  const seen = new Set();
  for (const [url, source, version] of found.flat()) {
    if (!url || !/^https?:\/\//i.test(url) || NOT_A_COPY.test(url) || blockReason(url)) continue;
    const key = url.replace(/^http:/i, 'https:').replace(/\/$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url, source, version: version || null });
  }
  // Prefer direct PDFs, then the published version.
  const rank = (c) => (/\.pdf($|\?)|\/pdf\b|\/document$|\/download\b|bitstream/i.test(c.url) ? 0 : 1) + (c.version === 'publishedVersion' ? 0 : 0.5);
  return out.sort((a, b) => rank(a) - rank(b));
}
