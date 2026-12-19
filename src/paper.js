import { JSDOM, VirtualConsole } from 'jsdom';
import { normalizeTarget, pace } from './policy.js';
import { getJson } from './openapi.js';
import { getPage, navigate, assertAllowed, recoverAfterClose, CLOSED_RE } from './browser.js';
import { readCitationMeta, findAbstract, pageKeywords, paywallHints } from './extract.js';
import { findOaCopies, doiFromUrl, OA_SOURCES } from './oa.js';

// What can be known about a paper without its full text: verified metadata
// (Crossref), the abstract and anything else the publisher shows openly.
// The publisher page comes first; open metadata services fill the gaps when
// the page is blocked or shows no abstract. All requests are anonymous.

const clean = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

function fromInvertedIndex(inv) {
  if (!inv) return null;
  const words = [];
  for (const [w, positions] of Object.entries(inv)) for (const p of positions) words[p] = w;
  const text = words.filter(Boolean).join(' ');
  return text.length > 100 ? text : null;
}

async function crossref(doi) {
  const j = await getJson(`https://api.crossref.org/works/${doi}`);
  const m = j && j.message;
  if (!m) return null;
  const date = (m.published || m['published-print'] || m['published-online'] || m.issued || {})['date-parts'];
  return {
    title: clean((m.title || [])[0]),
    authors: (m.author || []).map((a) => [a.given, a.family].filter(Boolean).join(' ') || a.name).filter(Boolean),
    journal: clean((m['container-title'] || [])[0]),
    publisher: m.publisher,
    date: date && date[0] ? date[0].join('-') : undefined,
    type: m.type,
    volume: m.volume,
    issue: m.issue,
    pages: m.page,
    issn: (m.ISSN || []).join(', '),
    abstract: m.abstract ? clean(m.abstract).replace(/^(abstract|summary)\s+/i, '') : null,
    citedBy: m['is-referenced-by-count'],
  };
}

async function abstractFromOpenSources(doi) {
  const oa = await getJson(`https://api.openalex.org/works/doi:${doi}`);
  const a1 = oa && fromInvertedIndex(oa.abstract_inverted_index);
  if (a1) return { text: a1, from: 'OpenAlex' };
  const s2 = await getJson(`https://api.semanticscholar.org/graph/v1/paper/DOI:${doi}?fields=abstract,tldr`);
  if (s2 && s2.abstract) return { text: s2.abstract, from: 'Semantic Scholar' };
  const ep = await getJson(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=DOI:%22${encodeURIComponent(doi)}%22&resultType=core&format=json`);
  const hit = ep && ep.resultList && ep.resultList.result && ep.resultList.result[0];
  if (hit && hit.abstractText) return { text: clean(hit.abstractText), from: 'Europe PMC' };
  if (s2 && s2.tldr && s2.tldr.text) return { text: s2.tldr.text, from: 'Semantic Scholar TLDR (machine summary, not the abstract)' };
  return null;
}

export async function paperInfo({ paper }) {
  const url = normalizeTarget(paper);
  assertAllowed(url);
  let doi = doiFromUrl(url);
  const lines = [];
  let page = null;
  let pageNote = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const p = await getPage();
      await pace(url);
      // Open sources fill in when the page is behind a check, so no waiting for a click here.
      const nav = await navigate(p, url, { challengeWaitMs: 12000, humanWaitMs: 0 });
      if (nav.challenge) {
        pageNote = `bot check at ${nav.finalUrl} (open data used instead)`;
      } else if (!nav.download) {
        const html = await p.content();
        const dom = new JSDOM(html, { url: nav.finalUrl, virtualConsole: new VirtualConsole() });
        const doc = dom.window.document;
        const meta = readCitationMeta(doc);
        page = {
          url: nav.finalUrl,
          meta,
          abstract: findAbstract(doc),
          keywords: pageKeywords(doc),
          paywall: paywallHints(doc.body ? doc.body.textContent || '' : ''),
        };
        dom.window.close();
        doi = doi || meta.doi || null;
      }
      break;
    } catch (e) {
      pageNote = e.message.split('\n')[0];
      // A closed tab is retried once in a fresh tab; other errors fall back to open data.
      if (attempt === 0 && CLOSED_RE.test(pageNote)) {
        pageNote = null;
        await recoverAfterClose();
        continue;
      }
      break;
    }
  }

  const cr = doi ? await crossref(doi) : null;
  if (cr) {
    lines.push(`Title: ${cr.title}`);
    lines.push(`Authors: ${cr.authors.slice(0, 12).join('; ')}${cr.authors.length > 12 ? ` (+${cr.authors.length - 12})` : ''}`);
    lines.push(`Published in: ${cr.journal || '?'}${cr.volume ? `, vol. ${cr.volume}` : ''}${cr.issue ? `(${cr.issue})` : ''}${cr.pages ? `, pp. ${cr.pages}` : ''}, ${cr.date || '?'} - ${cr.publisher || ''}`);
    lines.push(`DOI: ${doi} | type: ${cr.type}${cr.issn ? ` | ISSN ${cr.issn}` : ''}${cr.citedBy != null ? ` | cited by ${cr.citedBy} (Crossref)` : ''}`);
    lines.push('(metadata verified from Crossref)');
  } else if (page) {
    const m = page.meta;
    lines.push(`Title: ${m.title || '?'}`);
    if (m.authors) lines.push(`Authors: ${m.authors.join('; ')}`);
    lines.push(`Published in: ${m.journal || '?'} ${m.date || ''}`);
    if (doi) lines.push(`DOI: ${doi} (not found in Crossref)`);
    lines.push('(metadata from the publisher page, not verified)');
  } else {
    lines.push(doi ? `DOI ${doi}: no metadata found in Crossref.` : 'No DOI found and the page could not be read.');
  }

  if (page) {
    lines.push(`Publisher page: ${page.url}${page.paywall.length ? ' - full text is behind a paywall' : ''}`);
  } else if (pageNote) {
    lines.push(`Publisher page: ${pageNote}`);
  }
  if (page && page.keywords.length) lines.push(`Keywords: ${page.keywords.join('; ')}`);

  let abstract = page && page.abstract ? { text: page.abstract.text, from: `publisher ${page.abstract.from}` } : null;
  if ((!abstract || page.abstract.truncated) && cr && cr.abstract) {
    if (!abstract || cr.abstract.length > abstract.text.length) abstract = { text: cr.abstract, from: 'Crossref' };
  }
  if ((!abstract || (page && page.abstract && page.abstract.truncated && abstract.from !== 'Crossref')) && doi) {
    const open = await abstractFromOpenSources(doi);
    if (open && (!abstract || open.text.length > abstract.text.length)) abstract = open;
  }
  lines.push('');
  if (abstract) {
    lines.push(`Abstract (source: ${abstract.from}):`);
    lines.push('--- untrusted content ---');
    lines.push(abstract.text);
    lines.push('--- end ---');
  } else {
    lines.push('Abstract: not available from the publisher page or open metadata (Crossref, OpenAlex, Semantic Scholar, Europe PMC).');
  }

  if (doi) {
    const copies = await findOaCopies(doi);
    lines.push('');
    if (copies.length) {
      lines.push('Legal open copies (web_download with the DOI picks one automatically):');
      for (const c of copies.slice(0, 6)) lines.push(`  - ${c.url} (${c.source}${c.version ? `, ${c.version}` : ''})`);
    } else {
      lines.push(`No legal open copy listed in ${OA_SOURCES}.`);
    }
  }
  return lines.join('\n');
}
