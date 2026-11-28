import { FETCH_USER_AGENT } from './config.js';
import { getPage, navigate } from './browser.js';
import { pace, normalizeTarget, blockReason } from './policy.js';

// Journal metrics from sources that need no subscription:
//  - OpenAlex (open data): identity, publisher, homepage, citation stats
//  - Master Journal List (Clarivate, free): Web of Science index
//  - the publisher's own journal page: Impact Factor, JCR quartile, CiteScore
// JCR itself needs a subscription; what publishers print is labelled as theirs.

const ISSN_RE = /^\d{4}-?\d{3}[\dxX]$/;
const METRIC_RE = /impact factor|journal rank|\bJCR\b|journal citation reports?|quartile|\bQ[1-4]\b|citescore|\bSJR\b|\bSNIP\b/i;

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': FETCH_USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) return null;
  return r.json();
}

async function openAlexSource(query) {
  const q = query.trim();
  if (ISSN_RE.test(q)) {
    const issn = (q.includes('-') ? q : `${q.slice(0, 4)}-${q.slice(4)}`).toUpperCase();
    return getJson(`https://api.openalex.org/sources/issn:${issn}`);
  }
  const j = await getJson(`https://api.openalex.org/sources?search=${encodeURIComponent(q)}&per-page=8`);
  if (!j || !j.results || !j.results.length) return null;
  const lower = q.toLowerCase();
  return j.results.find((s) => (s.display_name || '').toLowerCase() === lower) || j.results.find((s) => s.type === 'journal') || j.results[0];
}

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
  await pace(url);
  const nav = await navigate(p, url, { challengeWaitMs });
  if (nav.challenge) return { challenge: true, finalUrl: nav.finalUrl, text: '' };
  const text = await p.evaluate(() => (document.body ? document.body.innerText : ''));
  return { challenge: false, finalUrl: nav.finalUrl, text };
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

export async function journalMetrics({ journal, homepage }) {
  const lines = [];
  const src = await openAlexSource(journal);
  const issns = src && src.issn ? src.issn : ISSN_RE.test(journal.trim()) ? [journal.trim()] : [];

  if (src) {
    const st = src.summary_stats || {};
    lines.push(`Journal: ${src.display_name}${src.issn ? ` (ISSN ${src.issn.join(', ')})` : ''}`);
    if (src.host_organization_name) lines.push(`Publisher: ${src.host_organization_name}`);
    lines.push(
      `OpenAlex (open data, NOT the JCR impact factor): 2-year mean citedness ${st['2yr_mean_citedness'] != null ? st['2yr_mean_citedness'].toFixed(2) : 'n/a'}, ` +
        `h-index ${st.h_index ?? 'n/a'}, works ${src.works_count ?? 'n/a'}, open access ${src.is_oa ? 'yes' : 'no'}, in DOAJ ${src.is_in_doaj ? 'yes' : 'no'}` +
        (src.apc_usd ? `, APC $${src.apc_usd}` : '')
    );
  } else {
    lines.push(`OpenAlex: no journal found for "${journal}". Try the ISSN.`);
  }

  const p = await getPage();

  if (issns.length) {
    const mjl = await masterJournalList(p, issns);
    if (mjl.status === 'found') {
      lines.push(`Web of Science (Master Journal List): ${mjl.core ? `Core Collection = ${mjl.core}` : 'listed, but no Core Collection index shown'}${mjl.other ? `; other indexes: ${mjl.other}` : ''}`);
    } else if (mjl.status === 'not found') {
      lines.push(`Web of Science (Master Journal List): not found for ISSN ${issns.join(', ')}. The journal is probably not indexed in Web of Science, so it has no JCR quartile.`);
    } else {
      lines.push('Web of Science (Master Journal List): could not be checked (bot check).');
    }
  }

  let home = homepage || (src && src.homepage_url);
  if (home) {
    try {
      home = normalizeTarget(home);
      if (blockReason(home)) throw new Error('blocked');
      const r = await pageText(p, home);
      if (r.challenge) {
        lines.push(`Publisher page ${r.finalUrl}: bot check. Ask the user to pass it via web_open, then call journal_metrics again.`);
      } else {
        const snips = metricSnippets(r.text);
        if (snips.length) {
          lines.push(`Publisher page ${r.finalUrl} says (the publisher's own statement; note the year):`);
          for (const s of snips) lines.push(`  - ${s}`);
        } else {
          lines.push(`Publisher page ${r.finalUrl}: no metric text found. Pass homepage= with the journal's page on the publisher site, or use web_read.`);
        }
      }
    } catch (e) {
      lines.push(`Publisher page ${home}: could not be read (${e.message.split('\n')[0]}).`);
    }
  } else {
    lines.push('Publisher page: unknown. Pass homepage= with the journal page URL.');
  }

  const scimago = issns.length ? `https://www.scimagojr.com/journalsearch.php?q=${issns[0]}` : 'https://www.scimagojr.com/';
  lines.push(
    'Reading guide: a JCR (Web of Science) quartile counts as verified only if JCR or the publisher snippet above states it, with its year. ' +
      'Without JCR access and without a publisher statement, say the JCR quartile is unverified. ' +
      `SJR (SCImago) quartiles are Scopus-based and are not JCR quartiles; SCImago usually shows a human check, so open ${scimago} with web_open(wait_seconds) only if the user wants SJR.`
  );
  return lines.join('\n');
}
