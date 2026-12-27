import { getPage, navigate, recoverAfterClose, CLOSED_RE } from './browser.js';
import { pace, normalizeTarget, blockReason } from './policy.js';
import { findJournal, recentDoi, openAlexLimited, OPENALEX_PAUSED_NOTE } from './openapi.js';
import { usableHome, journalHomeLink } from './guide.js';

// Journal metrics from sources that need no subscription:
//  - OpenAlex (open data): identity, publisher, homepage, citation stats
//  - Master Journal List (Clarivate, free): Web of Science index
//  - wos-journal.info (independent site that republishes JCR figures): JIF,
//    5-year JIF, WoS category and the JIF percentile, from which the quartile
//    follows
//  - the publisher's own journal page: Impact Factor, JCR quartile, CiteScore
// JCR itself needs a subscription; every figure is labelled with its source.

const ISSN_RE = /^\d{4}-?\d{3}[\dxX]$/;
const METRIC_RE = /impact factor|journal rank|\bJCR\b|journal citation reports?|quartile|\bQ[1-4]\b|citescore|\bSJR\b|\bSNIP\b/i;

export function metricSnippets(text) {
  const lines = text.split(/\n+/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (let i = 0; i < lines.length && out.length < 12; i++) {
    const line = lines[i];
    if (line.length > 300 || !METRIC_RE.test(line)) continue;
    let s = line;
    const valueBefore = i > 0 && /^[\d.,]+$/.test(lines[i - 1]);
    if (valueBefore) s = `${lines[i - 1]} ${s}`;
    for (let k = 1; !valueBefore && k <= 2 && i + k < lines.length && s.length < 160; k++) {
      const next = lines[i + k];
      if (next.length > 60 || METRIC_RE.test(next)) break;
      s += ` | ${next}`;
    }
    const key = s.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(s);
    }
  }
  return out;
}

async function pageText(p, url, challengeWaitMs = 12000) {
  try {
    await pace(url);
  } catch {
    return { challenge: true, finalUrl: url, text: '' }; // the site restricts access for now
  }
  const nav = await navigate(p, url, { challengeWaitMs });
  if (nav.challenge) return { challenge: true, finalUrl: nav.finalUrl, text: '' };
  const text = await p.evaluate(() => (document.body ? document.body.innerText : ''));
  return { challenge: false, finalUrl: nav.finalUrl, text };
}

// wos-journal.info: one search page and one journal page per lookup, read in
// the bridge browser (the site refuses plain HTTP). Its robots.txt disallows
// paged listings, so only the search and journal pages are used.
const WJI = 'https://wos-journal.info';
const label = (text, name) => {
  const m = text.match(new RegExp(`${name}\\s*:\\s*\\n+\\s*([^\\n]*)`, 'i'));
  const v = m ? m[1].trim() : '';
  return v && !/^(N\/A|-)$/i.test(v) && !/:$/.test(v) ? v.replace(/\s+/g, ' ') : null;
};
const issnKey = (s) => String(s || '').replace(/[^0-9xX]/g, '').toUpperCase();

// Quartile from the JIF percentile (JCR: Q1 >= 75, Q2 >= 50, Q3 >= 25). JCR
// assigns quartiles by rank, so a percentile within a point of a cut is
// flagged.
export function quartileFromPercentile(pct) {
  const q = pct >= 75 ? 'Q1' : pct >= 50 ? 'Q2' : pct >= 25 ? 'Q3' : 'Q4';
  const cut = [75, 50, 25].find((c) => pct >= c && pct - c < 1);
  return { q, nearCut: cut != null ? cut : null };
}

export function parseWjiJournal(text) {
  const best = label(text, 'Best ranking');
  const pm = best && best.match(/Percentage rank:\s*([\d.]+)\s*%/i);
  const cat = text.match(/Category\s*:\s*\n+([\s\S]*?)\n+\s*WoS Core Citation Indexes/i);
  return {
    title: (text.match(/^\s*»\s*([^\n]+)/m) || [])[1] || null,
    categories: cat ? cat[1].split('\n').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean) : [],
    indexes: label(text, 'WoS Core Citation Indexes'),
    jif: label(text, 'Journal Impact Factor \\(JIF\\)'),
    jif5: label(text, '5-year Impact Factor'),
    bestCategory: best ? best.split(/║|\|/)[0].trim() : null,
    percentile: pm ? Number(pm[1]) : null,
    wosStatus: label(text, 'Status in WoS core'),
  };
}

// Search results: blocks starting with "ID:"; pick the block whose ISSN or
// eISSN matches and that carries a JIF (the site keeps stale duplicates).
export function pickWjiResult(text, links, issns, title) {
  const keys = new Set(issns.map(issnKey));
  const norm = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const blocks = text.split(/\n\s*ID:\s*\n/).slice(1);
  const rows = blocks.map((b, i) => ({
    id: ((b.match(/#(\d+)/) || [])[1]) || null,
    title: label('x\n' + b, 'Journal Title') || '',
    issn: label('x\n' + b, 'ISSN'),
    eissn: label('x\n' + b, 'eISSN'),
    jif: label('x\n' + b, 'Journal Impact Factor \\(JIF\\)'),
    order: i,
  }));
  const match = (r) => (keys.size ? keys.has(issnKey(r.issn)) || keys.has(issnKey(r.eissn)) : norm(r.title) === norm(title));
  const cands = rows.filter((r) => r.id && match(r)).sort((a, b) => (b.jif ? 1 : 0) - (a.jif ? 1 : 0) || a.order - b.order);
  if (!cands.length) return null;
  const href = links.find((h) => h.endsWith(`/journalid/${cands[0].id}`)) || `${WJI}/journalid/${cands[0].id}`;
  return { ...cands[0], href };
}

async function wosJournalInfo(p, issns, title) {
  const q = issns.length ? issns[0] : title;
  if (!q) return { status: 'no query' };
  const s = await pageText(p, `${WJI}/?jsearch=${encodeURIComponent(q)}`, 12000);
  if (s.challenge) return { status: 'bot check', url: s.finalUrl };
  const links = await p.evaluate(() => [...document.querySelectorAll('a[href*="/journalid/"]')].map((a) => a.href)).catch(() => []);
  let hit = pickWjiResult(s.text, links, issns, title);
  if (!hit && issns.length > 1) {
    const s2 = await pageText(p, `${WJI}/?jsearch=${encodeURIComponent(issns[1])}`, 12000);
    if (!s2.challenge) {
      const links2 = await p.evaluate(() => [...document.querySelectorAll('a[href*="/journalid/"]')].map((a) => a.href)).catch(() => []);
      hit = pickWjiResult(s2.text, links2, issns, title);
    }
  }
  if (!hit) return { status: 'not found' };
  const dataYear = (s.text.match(/Latest data of (\d{4})/i) || [])[1] || null;
  const d = await pageText(p, hit.href, 12000);
  if (d.challenge) return { status: 'bot check', url: d.finalUrl };
  return { status: 'found', url: d.finalUrl, dataYear, ...parseWjiJournal(d.text) };
}

function wjiLines(w) {
  if (w.status === 'not found') return ['wos-journal.info: no Web of Science entry with this ISSN (the journal probably has no JIF).'];
  if (w.status === 'bot check') return [`wos-journal.info: bot check at ${w.url}. Ask the user to pass it via web_open, then call journal_metrics again.`];
  if (w.status !== 'found') return [];
  const out = [`wos-journal.info (independent site, not Clarivate; republishes JCR figures${w.dataYear ? `; site data updated ${w.dataYear}` : ''}): ${w.url}`];
  const parts = [];
  if (w.categories.length) parts.push(`category ${w.categories.join('; ')}`);
  if (w.indexes) parts.push(`index ${w.indexes}`);
  parts.push(`JIF ${w.jif || 'n/a'}`);
  if (w.jif5) parts.push(`5-year JIF ${w.jif5}`);
  if (w.wosStatus) parts.push(`status in WoS ${w.wosStatus}`);
  out.push(`  - ${parts.join(', ')}`);
  if (w.percentile != null) {
    const { q, nearCut } = quartileFromPercentile(w.percentile);
    out.push(
      `  - Best JIF percentile ${w.percentile}% in ${w.bestCategory || 'its best category'} -> JCR quartile ${q}` +
        (nearCut != null ? ` (within a point of the ${nearCut} cut; JCR assigns quartiles by rank, so confirm in JCR)` : '') +
        '. Quartile derived from the percentile: Q1 >= 75, Q2 >= 50, Q3 >= 25, else Q4.'
    );
  } else if (w.jif) {
    out.push('  - No JIF percentile shown, so no quartile can be derived.');
  }
  return out;
}

// One line that answers "which Web of Science index, which JCR quartile",
// from the Master Journal List and wos-journal.info results.
const INDEX_SHORT = [[/science citation index expanded|\bSCIE\b/i, 'SCIE'], [/social sciences citation index|\bSSCI\b/i, 'SSCI'], [/arts (&|and) humanities citation index|\bAHCI\b/i, 'AHCI'], [/emerging sources citation index|\bESCI\b/i, 'ESCI']];
export function wosVerdict(mjl, w) {
  const raw = [mjl && mjl.status === 'found' ? mjl.core : null, w && w.status === 'found' ? w.indexes : null].filter(Boolean).join(' ; ');
  const idx = INDEX_SHORT.filter(([re]) => re.test(raw)).map(([, n]) => n).join(' + ');
  const index = idx ? `index ${idx}` : null;
  if (w && w.status === 'found' && w.percentile != null) {
    const { q, nearCut } = quartileFromPercentile(w.percentile);
    return (
      `WoS (JCR) quartile: ${q}${w.bestCategory ? ` in ${w.bestCategory}` : ''}${w.jif ? `, JIF ${w.jif}` : ''}${index ? `, ${index}` : ''}. ` +
      `Source: wos-journal.info${w.dataYear ? ` (site data ${w.dataYear})` : ''}, not Clarivate; the quartile follows from the JIF percentile ${w.percentile}%` +
      (nearCut != null ? `, which is within a point of the ${nearCut} cut, so confirm it in JCR.` : '. JCR itself is the final word when the exact rank matters.')
    );
  }
  if (mjl && mjl.status === 'not found' && (!w || w.status !== 'found')) {
    return 'WoS (JCR) quartile: none. The journal is not in the Web of Science Core Collection (Master Journal List), so it has no JIF and no JCR quartile.';
  }
  if (w && w.status === 'found') {
    return `WoS (JCR) quartile: not shown${index ? ` (${index}` : ' ('}${w.jif ? `, JIF ${w.jif}` : ', no JIF listed'}; wos-journal.info gives no JIF percentile). Check JCR or the publisher line below.`;
  }
  return `WoS (JCR) quartile: unverified${index ? ` (${index})` : ''}. wos-journal.info gave no figures; check JCR or the publisher line below.`;
}

async function masterJournalList(p, issns) {
  for (const issn of issns) {
    const r = await pageText(p, `https://mjl.clarivate.com/search-results?issn=${issn}`, 8000);
    if (r.challenge) return { status: 'bot check' };
    const found = r.text.match(/Found (\d+) results?/i);
    if (found && Number(found[1]) > 0) {
      const core = r.text.match(/Web of Science Core Collection:\s*\n+\s*([^\n]+)/i);
      const other = r.text.match(/Additional Web of Science Indexes:\s*\n+\s*([^\n]+)/i);
      return { status: 'found', issn, core: core ? core[1].trim() : null, other: other ? other[1].trim() : null };
    }
  }
  return { status: 'not found' };
}

// The journal's page on the publisher site: the given or listed homepage, or,
// when that is missing or ends on a catalogue page, the journal page linked
// from a recent article of the journal.
async function publisherJournalPage(p, src, homepage) {
  const listed = homepage || (src && src.homepage_url);
  if (listed) {
    const home = normalizeTarget(listed);
    if (!blockReason(home)) {
      const r = await pageText(p, home);
      if (r.challenge || homepage || usableHome(r.finalUrl)) return r;
    }
  }
  const doi = src && (await recentDoi(src));
  if (!doi) return null;
  const art = await pageText(p, `https://doi.org/${doi}`);
  if (art.challenge) return art;
  const link = await journalHomeLink(p, src.display_name);
  if (link && !blockReason(link)) {
    const r = await pageText(p, link);
    return { ...r, via: `journal page linked from a recent article, doi:${doi}` };
  }
  return { ...art, via: `a recent article, doi:${doi}` };
}

export async function journalMetrics({ journal, homepage }) {
  const lines = [];
  const src = await findJournal(journal);
  const issns = src && src.issn && src.issn.length ? src.issn : ISSN_RE.test(journal.trim()) ? [journal.trim()] : [];

  if (src) {
    lines.push(`Journal: ${src.display_name}${issns.length ? ` (ISSN ${issns.join(', ')})` : ''}`);
    if (src.host_organization_name) lines.push(`Publisher: ${src.host_organization_name}`);
    if (src.from === 'OpenAlex') {
      const st = src.summary_stats || {};
      lines.push(
        `OpenAlex (open data, NOT the JCR impact factor): 2-year mean citedness ${st['2yr_mean_citedness'] != null ? st['2yr_mean_citedness'].toFixed(2) : 'n/a'}, ` +
          `h-index ${st.h_index ?? 'n/a'}, works ${src.works_count ?? 'n/a'}, open access ${src.is_oa ? 'yes' : 'no'}, in DOAJ ${src.is_in_doaj ? 'yes' : 'no'}` +
          (src.apc_usd ? `, APC $${src.apc_usd}` : '')
      );
    } else {
      lines.push(`OpenAlex citation stats: not available${openAlexLimited() ? ` (${OPENALEX_PAUSED_NOTE})` : ' for this journal'}. Journal identified through Crossref.`);
    }
  } else {
    lines.push(`No journal found for "${journal}" in Crossref or OpenAlex. Try the ISSN.${openAlexLimited() ? ` ${OPENALEX_PAUSED_NOTE}` : ''}`);
  }

  const p = await getPage();
  let mjl = null;
  let wji = null;

  if (issns.length) {
    mjl = await masterJournalList(p, issns);
    if (mjl.status === 'found') {
      lines.push(`Web of Science (Master Journal List): ${mjl.core ? `Core Collection = ${mjl.core}` : 'listed, but no Core Collection index shown'}${mjl.other ? `; other indexes: ${mjl.other}` : ''}`);
    } else if (mjl.status === 'not found') {
      lines.push(`Web of Science (Master Journal List): not found for ISSN ${issns.join(', ')}. The journal is probably not indexed in Web of Science, so it has no JCR quartile.`);
    } else {
      lines.push('Web of Science (Master Journal List): could not be checked (bot check).');
    }
  }

  try {
    wji = await wosJournalInfo(p, issns, src ? src.display_name : journal.trim());
    lines.push(...wjiLines(wji));
  } catch (e) {
    lines.push(`wos-journal.info: could not be read (${e.message.split('\n')[0]}).`);
  }
  if (src || issns.length) lines.unshift(wosVerdict(mjl, wji));

  try {
    let r;
    try {
      r = await publisherJournalPage(p, src, homepage);
    } catch (e) {
      if (!CLOSED_RE.test(String(e && e.message))) throw e;
      await recoverAfterClose();
      r = await publisherJournalPage(await getPage(), src, homepage);
    }
    if (!r) {
      lines.push('Publisher page: unknown. Pass homepage= with the journal page URL.');
    } else if (r.challenge) {
      lines.push(`Publisher page ${r.finalUrl}: bot check. Ask the user to pass it via web_open, then call journal_metrics again.`);
    } else {
      const snips = metricSnippets(r.text);
      if (snips.length) {
        lines.push(`Publisher page ${r.finalUrl}${r.via ? ` (${r.via})` : ''} says (the publisher's own statement; note the year):`);
        for (const s of snips) lines.push(`  - ${s}`);
      } else {
        lines.push(
          `Publisher page ${r.finalUrl}${r.via ? ` (${r.via})` : ''}: no metric text found. ` +
            'Pass homepage= with the journal\'s page on the publisher site, or use web_read with find="impact factor".'
        );
      }
    }
  } catch (e) {
    lines.push(`Publisher page: could not be read (${e.message.split('\n')[0]}).`);
  }

  const scimago = issns.length ? `https://www.scimagojr.com/journalsearch.php?q=${issns[0]}` : 'https://www.scimagojr.com/';
  lines.push(
    'Reading guide: report the JCR (Web of Science) quartile from JCR, from the wos-journal.info line above (name the site and its data year), ' +
      'or from the publisher snippet above with its year. If none of these gives it, say the JCR quartile is unverified. ' +
      'For an SCIE or SSCI journal the quartile that counts is this JCR one. With a JCR subscription the user can sign in once ' +
      '(web_open("https://jcr.clarivate.com/jcr/home", wait_seconds: 300)); then search the ISSN there with web_snapshot and web_type. ' +
      `SJR (SCImago) quartiles are Scopus-based and are not JCR quartiles. If the user wants SJR, read ${scimago} with web_read; ` +
      'SCImago may show a "Verify you are human" box, and the bridge window then comes to the front for the user to click it.'
  );
  return lines.join('\n');
}
