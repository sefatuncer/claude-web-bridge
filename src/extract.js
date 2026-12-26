import { JSDOM, VirtualConsole } from 'jsdom';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
turndown.use(gfm);
turndown.remove(['script', 'style', 'noscript', 'iframe', 'svg', 'canvas', 'form']);
turndown.addRule('images-as-alt', {
  filter: 'img',
  replacement: (_c, node) => {
    const alt = (node.getAttribute('alt') || '').trim();
    return alt ? `[image: ${alt}]` : '';
  },
});

const PAYWALL_MARKERS = [
  'access through your institution', 'log in via an institution', 'institutional login', 'purchase pdf',
  'buy article', 'buy this article', 'purchase access', 'rent this article', 'get access', 'check access',
  'access options', 'subscribe to journal', 'you do not have access', 'get full access', 'buy chapter',
  'sign in to access', 'full text access may be available',
];

const CONSENT_SELECTORS = [
  '#onetrust-consent-sdk', '#onetrust-banner-sdk', '#CybotCookiebotDialog', '#usercentrics-root', '#didomi-host',
  '.qc-cmp2-container', '#truste-consent-track', '#consent_blackbar', '.cc-window', '.cc-banner', '#cookie-banner',
  '#cookie-notice', '#cookieNotice', '#cookie-consent', '.cookie-consent', '#cookieConsent', '.cookie-banner',
  '[id^="sp_message_container"]', '#gdpr-consent', '.gdpr-banner', '#cmpbox', '#cmpwrapper', '.cky-consent-container',
  '#BorlabsCookieBox', '#moove_gdpr_cookie_info_bar', '.osano-cm-window', '#ccc', '#iubenda-cs-banner',
].join(',');

function metaValues(doc, name) {
  const out = [];
  for (const m of doc.querySelectorAll('meta')) {
    const key = (m.getAttribute('name') || m.getAttribute('property') || '').toLowerCase();
    if (key === name) {
      const v = (m.getAttribute('content') || '').trim();
      if (v) out.push(v);
    }
  }
  return out;
}

export function readCitationMeta(doc) {
  const first = (...names) => {
    for (const n of names) {
      const v = metaValues(doc, n)[0];
      if (v) return v;
    }
    return undefined;
  };
  let doi = first('citation_doi', 'prism.doi', 'dc.identifier', 'bepress_citation_doi');
  if (doi) {
    const m = doi.match(/10\.\d{4,9}\/\S+/);
    doi = m ? m[0] : undefined;
  }
  const meta = {
    title: first('citation_title', 'dc.title', 'og:title'),
    authors: metaValues(doc, 'citation_author').slice(0, 30),
    journal: first('citation_journal_title', 'citation_conference_title', 'prism.publicationname'),
    publisher: first('citation_publisher', 'dc.publisher'),
    date: first('citation_publication_date', 'citation_date', 'citation_online_date', 'dc.date', 'article:published_time'),
    doi,
    issn: metaValues(doc, 'citation_issn').join(', ') || undefined,
    volume: first('citation_volume'),
    issue: first('citation_issue'),
    pdfUrl: first('citation_pdf_url', 'bepress_citation_pdf_url'),
    description: first('description', 'og:description', 'dc.description'),
  };
  for (const k of Object.keys(meta)) {
    if (meta[k] === undefined || (Array.isArray(meta[k]) && meta[k].length === 0)) delete meta[k];
  }
  return meta;
}

// Cards for other papers (cited by, related, recommended) carry their own
// abstracts, and highlight or graphical-abstract boxes can hold an inner block
// whose own class says only "abstract" (ScienceDirect). None of them is the
// page's abstract, so a candidate inside one is skipped.
const NOT_THE_ABSTRACT = /related|cited-?by|citing|recommend|similar-article|also-read|more-like-this|highlights|graphical/i;

function inNonAbstractBlock(el) {
  for (let a = el; a && a.getAttribute; a = a.parentElement) {
    if (NOT_THE_ABSTRACT.test(`${a.id || ''} ${a.getAttribute('class') || ''}`)) return true;
  }
  return false;
}

// The abstract block of an article page, whichever publisher template it uses.
export function findAbstract(doc) {
  let best = null;
  for (const el of doc.querySelectorAll('[id],[class]')) {
    const key = `${el.id || ''} ${el.getAttribute('class') || ''}`;
    if (!/abstract|\babs1\b|hlFld-Abstract/i.test(key)) continue;
    if (/graphical|highlights|abstract-?(link|toggle|button|nav|menu|title|heading)/i.test(key)) continue;
    if (inNonAbstractBlock(el)) continue;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < 200 || text.length > 9000) continue;
    if (!best || text.length < best.length) best = text;
  }
  if (best) {
    const text = best.replace(/^(abstract|summary|özet)\s*[:.]?\s*/i, '');
    // Some sites (IEEE) cut the abstract behind a "Show More" button; the full
    // text is often in a meta tag.
    if (/show more|read more|(\.\.\.|…)\s*$/i.test(text)) {
      const cut = text.replace(/(\.\.\.|…)[\s\S]*$/, '').replace(/\s*(show|read) more[\s\S]*$/i, '').trim();
      const metas = ['citation_abstract', 'dc.description', 'description', 'og:description']
        .flatMap((n) => metaValues(doc, n))
        .filter((m) => !/(\.\.\.|…)\s*$/.test(m))
        .sort((a, b) => b.length - a.length);
      if (metas[0] && metas[0].length > cut.length) return { text: metas[0], from: 'page meta' };
      return { text: `${cut} [...]`, from: 'page (truncated)', truncated: true };
    }
    return { text, from: 'page' };
  }
  const meta = metaValues(doc, 'citation_abstract')[0] || metaValues(doc, 'dc.description')[0];
  if (meta && meta.length >= 150) return { text: meta, from: 'page meta' };
  const og = metaValues(doc, 'og:description')[0] || metaValues(doc, 'description')[0];
  if (og && og.length >= 150) return { text: og, from: 'page description (may be truncated)' };
  return null;
}

export function pageKeywords(doc) {
  const kw = metaValues(doc, 'citation_keywords').concat(metaValues(doc, 'keywords'));
  // Very long entries are SEO sentences, not keywords.
  return [...new Set(kw.flatMap((k) => k.split(/[;,]/)).map((k) => k.trim()).filter((k) => k && k.length <= 80))].slice(0, 15);
}

export function paywallHints(text) {
  const t = text.toLowerCase();
  return PAYWALL_MARKERS.filter((m) => t.includes(m));
}

export function looksLikeChallenge(html) {
  const head = html.slice(0, 300000).toLowerCase();
  const titleMatch = head.match(/<title[^>]*>([^<]*)<\/title>/);
  const title = titleMatch ? titleMatch[1] : '';
  if (/just a moment|attention required|checking your browser|ddos-guard|verify you are human|are you a robot|making sure you.re not a bot/.test(title)) return true;
  if (/challenge-platform\/(?!scripts\/(?:jsd|precursor)\b)|cf-chl|cf_chl|px-captcha|captcha-delivery|pow-challenge|anubis/.test(head) && head.length < 60000) return true;
  if (/security check/.test(title) && head.length < 30000) return true;
  return /enable javascript and cookies to continue|checking if the site connection is secure/.test(head);
}

// The GFM plugin keeps a table without a header row as raw HTML, which is
// noise: old sites (eLibrary.ru, many university and journal pages) lay out
// the whole page in nested tables. Layout tables become plain blocks; a data
// grid without a header row gets its first row as the header.
const BLOCKS = 'p,div,ul,ol,dl,h1,h2,h3,h4,h5,h6,blockquote,pre,section,article';

function tidyTables(html, url) {
  if (!/<table/i.test(html)) return html;
  const dom = new JSDOM(`<body>${html}</body>`, { url, virtualConsole: new VirtualConsole() });
  const d = dom.window.document;
  // Inner tables first, so an outer table is judged on what is left in it.
  for (const t of [...d.querySelectorAll('table')].reverse()) {
    const rows = [...t.rows];
    const cells = [...t.querySelectorAll('td,th')];
    const cols = Math.max(0, ...rows.map((r) => r.cells.length));
    const empty = cells.filter((c) => !(c.textContent || '').trim() && !c.querySelector('img,a')).length;
    const layout =
      rows.length < 2 || cols <= 1 || t.querySelector('table') || empty * 2 >= cells.length ||
      cells.some((c) => c.querySelector(BLOCKS) || (c.textContent || '').trim().length > 300);
    if (layout) {
      const box = d.createElement('div');
      for (const r of rows) {
        const line = d.createElement('div');
        for (const c of [...r.cells]) {
          const part = d.createElement('div');
          while (c.firstChild) part.appendChild(c.firstChild);
          line.appendChild(part);
        }
        box.appendChild(line);
      }
      t.replaceWith(box);
    } else {
      for (const br of [...t.querySelectorAll('br')]) br.replaceWith(' '); // a line break splits a Markdown row
      const first = rows[0];
      const heading = first.parentNode.nodeName === 'THEAD' || [...first.cells].every((c) => c.nodeName === 'TH');
      if (!heading) {
        for (const c of [...first.cells]) {
          const th = d.createElement('th');
          while (c.firstChild) th.appendChild(c.firstChild);
          if (c.colSpan > 1) th.colSpan = c.colSpan;
          c.replaceWith(th);
        }
      }
    }
  }
  const out = d.body.innerHTML;
  dom.window.close();
  return out;
}

// HTML fragment -> Markdown, with the same table handling as pages.
export function htmlToMarkdown(html, url = 'https://example.org/') {
  return turndown.turndown(tidyTables(html || '', url)).replace(/\n{3,}/g, '\n\n').trim();
}

// mode "article": Readability main content. It falls back to the full page
// when the article is too short, or when a page that is not an article (a
// journal's information hub, a list of links) has much more on it than
// Readability kept. mode "full": whole page body, good for tables, journal
// metric pages and search results.
export function extractPage(html, url, mode = 'article') {
  const dom = new JSDOM(html, { url, virtualConsole: new VirtualConsole() });
  const doc = dom.window.document;
  const meta = readCitationMeta(doc);
  const isArticle = Boolean(meta.doi || meta.journal || meta.pdfUrl || metaValues(doc, 'citation_title').length);
  for (const el of doc.querySelectorAll('script,style,noscript,template')) el.remove();
  // Cookie banners of the common consent tools are not page content.
  for (const el of doc.querySelectorAll(CONSENT_SELECTORS)) el.remove();
  const bodyText = doc.body ? doc.body.textContent || '' : '';
  const bodyLen = bodyText.replace(/\s+/g, ' ').trim().length;
  // Paywall words on a non-article page are usually menu items ("Access options").
  const hints = isArticle ? paywallHints(bodyText) : [];
  const pageTitle = (doc.title || '').trim();

  let contentHtml = null;
  let title = meta.title || pageTitle;
  let usedMode = mode;

  if (mode === 'article') {
    const clone = new JSDOM(html, { url, virtualConsole: new VirtualConsole() }).window.document;
    const article = new Readability(clone, { charThreshold: 300 }).parse();
    const len = article ? (article.textContent || '').replace(/\s+/g, ' ').trim().length : 0;
    if (len >= 400 && (isArticle || len >= 1500 || bodyLen < len * 3)) {
      contentHtml = article.content;
      title = article.title || title;
    } else {
      usedMode = 'full';
    }
  }
  if (!contentHtml) {
    for (const el of doc.querySelectorAll('svg,iframe,link,meta')) el.remove();
    for (const a of doc.querySelectorAll('a[href]')) a.setAttribute('href', a.href);
    let root = doc.body;
    // Automatic fallback from article mode: keep the page's main region when
    // it marks one, which drops menus, login pop-ups and footers.
    if (mode === 'article') {
      const main = doc.querySelector('main, [role="main"], #main-content, #maincontent');
      const mainLen = main ? (main.textContent || '').replace(/\s+/g, ' ').trim().length : 0;
      if (mainLen >= 400 && mainLen >= bodyLen * 0.3) root = main;
    }
    contentHtml = root ? root.innerHTML : '';
  }

  let markdown = turndown.turndown(tidyTables(contentHtml || '', url));
  markdown = markdown.replace(/\n{3,}/g, '\n\n').trim();
  dom.window.close();
  return { title, meta, markdown, paywallHints: hints, usedMode, textLength: bodyText.trim().length };
}
