import { getPage, navigate } from './browser.js';
import { pace, normalizeTarget, blockReason } from './policy.js';
import { findJournal, recentDoi, openAlexLimited, OPENALEX_PAUSED_NOTE } from './openapi.js';
import { usableHome, journalHomeLink } from './guide.js';

// Journal metrics from sources that need no subscription:
//  - OpenAlex (open data): identity, publisher, homepage, citation stats
//  - Master Journal List (Clarivate, free): Web of Science index
//  - the publisher's own journal page: Impact Factor, JCR quartile, CiteScore
// JCR itself needs a subscription; what publishers print is labelled as theirs.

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

  try {
    const r = await publisherJournalPage(p, src, homepage);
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
    'Reading guide: a JCR (Web of Science) quartile counts as verified only if JCR or the publisher snippet above states it, with its year. ' +
      'Without JCR access and without a publisher statement, say the JCR quartile is unverified. ' +
      `SJR (SCImago) quartiles are Scopus-based and are not JCR quartiles. If the user wants SJR, read ${scimago} with web_read; ` +
      'SCImago may show a "Verify you are human" box, and the bridge window then comes to the front for the user to click it.'
  );
  return lines.join('\n');
}
