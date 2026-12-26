import fs from 'node:fs';
import path from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';
import { DEFAULT_DOWNLOAD_DIR } from './config.js';
import { normalizeTarget, prefersBrowser, checkDownloadQuota, recordDownload, pace, blockReason } from './policy.js';
import { directFetch, isPdf } from './fetcher.js';
import { getPage, navigate, captureDownload, assertAllowed, detectChallenge } from './browser.js';
import { readCitationMeta, paywallHints } from './extract.js';
import { log } from './log.js';
import { findOaCopies, doiFromUrl, OA_SOURCES } from './oa.js';

function safeName(s) {
  return String(s)
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function uniquePath(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let p = path.join(dir, name);
  for (let i = 1; fs.existsSync(p); i++) p = path.join(dir, `${base}-${i}${ext}`);
  return p;
}

// File name from a Content-Disposition header (filename*= or filename=).
export function dispositionName(d) {
  if (!d) return null;
  const star = d.match(/filename\*\s*=\s*[^']*'[^']*'([^;]+)/i);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      // fall back to filename=
    }
  }
  const plain = d.match(/filename\s*=\s*("([^"]+)"|[^;]+)/i);
  return plain ? (plain[2] || plain[1]).trim() : null;
}

const EXT_BY_TYPE = [
  [/zip/, '.zip'], [/gzip|x-gzip/, '.gz'], [/x-tar/, '.tar'], [/csv/, '.csv'], [/tab-separated/, '.tsv'], [/json/, '.json'],
  [/xml/, '.xml'], [/text\/plain/, '.txt'], [/spreadsheetml|ms-excel/, '.xlsx'], [/wordprocessingml|msword/, '.docx'],
  [/presentationml|ms-powerpoint/, '.pptx'], [/image\/png/, '.png'], [/image\/jpe?g/, '.jpg'], [/image\/gif/, '.gif'],
  [/image\/svg/, '.svg'], [/image\/webp/, '.webp'], [/image\/tiff/, '.tif'], [/x-bibtex/, '.bib'], [/research-info-systems/, '.ris'],
];

function chooseName({ filename, info, url, suggested, expectPdf, contentType }) {
  let name =
    filename ||
    (info.doi && info.doi.replace(/\//g, '_')) ||
    (suggested && !/^[0-9a-f-]{20,}$/i.test(suggested) ? suggested : null) ||
    (info.title && info.title.slice(0, 100)) ||
    decodeURIComponent(path.basename(new URL(url).pathname)) ||
    'download';
  name = safeName(name);
  if (expectPdf && !name.toLowerCase().endsWith('.pdf')) name += '.pdf';
  if (!expectPdf && !path.extname(name) && contentType) {
    const hit = EXT_BY_TYPE.find(([re]) => re.test(contentType.toLowerCase()));
    if (hit) name += hit[1];
  }
  return name;
}

function acceptable(buf, contentType, expectPdf) {
  if (expectPdf) return isPdf(buf);
  return buf.length > 0 && !/text\/html/i.test(contentType || '');
}

function metaFromHtml(html, url) {
  const dom = new JSDOM(html, { url, virtualConsole: new VirtualConsole() });
  try {
    const meta = readCitationMeta(dom.window.document);
    if (meta.pdfUrl) meta.pdfUrl = new URL(meta.pdfUrl, url).toString();
    return meta;
  } finally {
    dom.window.close();
  }
}

// Find a PDF link on the landing page when citation_pdf_url is missing.
// Links in the site's menus and footer (policies, forms, brochures) are never
// the paper.
async function findPdfLink(p) {
  return p.evaluate(() => {
    const inSiteChrome = (el) => {
      for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
        const tag = n.tagName.toLowerCase();
        const role = n.getAttribute('role') || '';
        if (tag === 'nav' || tag === 'footer' || /(^|-)(footer|navbar|nav)$/.test(tag) || /^(navigation|contentinfo|banner|menu|menubar)$/.test(role)) return true;
        if (/(^|[\s_-])(site-?footer|page-?footer|footer|navbar|main-?nav|site-?nav|breadcrumb)([\s_-]|$)/i.test(`${n.id || ''} ${typeof n.className === 'string' ? n.className : ''}`)) return true;
      }
      return false;
    };
    const cands = [];
    for (const a of document.querySelectorAll('a[href]')) {
      const text = `${a.innerText || ''} ${a.getAttribute('aria-label') || ''} ${a.getAttribute('title') || ''}`.toLowerCase();
      const href = a.href;
      if (!/^https?:/.test(href) || inSiteChrome(a)) continue;
      let score = 0;
      if (/\.pdf($|[?#])/i.test(href)) score += 3;
      if (/\/(pdf|epdf|pdfdirect|pdfft|stamp)\b/i.test(href)) score += 2;
      if (/\bpdf\b/.test(text)) score += 2;
      if (/download|indir/.test(text)) score += 1;
      if (/supplement|appendix|figure|citation|ris|bibtex|ek dosya/.test(text)) score -= 3;
      if (/polic|politika|yönerge|brochure|broşür|catalog|katalog|agreement|sözleşme|annual report|faaliyet raporu/.test(text)) score -= 5;
      if (score >= 2) cands.push({ href, score });
    }
    for (const f of document.querySelectorAll('iframe[src], embed[src], object[data]')) {
      const src = f.src || f.getAttribute('data');
      if (src && /pdf/i.test(src)) cands.push({ href: new URL(src, location.href).href, score: 5 });
    }
    cands.sort((x, y) => y.score - x.score);
    return cands.length ? cands[0].href : null;
  });
}

// Under a library's remote access (VETIS) the page still declares its PDF at the
// publisher's own host, where the reader has no session. Ask for the same path
// on the host the page was served from.
export function onLibraryHost(pdfUrl, landing) {
  try {
    const pdf = new URL(pdfUrl);
    const page = new URL(landing);
    const viaLibrary = (h) => h.endsWith('.vetisonline.com');
    if (!viaLibrary(page.hostname) || viaLibrary(pdf.hostname)) return pdfUrl;
    return new URL(pdf.pathname + pdf.search, page.origin).toString();
  } catch {
    return pdfUrl;
  }
}

function saveBuffer(buf, outDir, name) {
  const dest = uniquePath(outDir, name);
  fs.writeFileSync(dest, buf);
  return dest;
}

function moveFile(src, outDir, name) {
  const dest = uniquePath(outDir, name);
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
  return dest;
}

// A URL that names a data or document file other than a PDF (dataset,
// archive, image, spreadsheet, BibTeX) is downloaded as it is when the caller
// did not say what to expect.
const FILE_EXT = /\.(zip|gz|tgz|bz2|xz|7z|rar|tar|csv|tsv|json|jsonl|xml|txt|md|xlsx?|docx?|pptx?|od[tsp]|rtf|png|jpe?g|gif|svg|webp|tiff?|bmp|bib|ris|nbib|enw|mat|h5|hdf5|nc|parquet|feather|sav|dta|rds|rda|py|r|ipynb|epub|mp3|mp4|wav|dcm|nii)$/i;
export function expectFor(url, expect) {
  if (expect) return expect;
  try {
    return FILE_EXT.test(new URL(url).pathname) ? 'any' : 'pdf';
  } catch {
    return 'pdf';
  }
}

// Publisher first (version of record). If that fails and the paper has a
// DOI, try legal open copies: repository versions, preprints, PMC.
export async function downloadFile(opts) {
  const url = normalizeTarget(opts.target);
  assertAllowed(url);
  opts = { ...opts, expect: expectFor(url, opts.expect) };
  const info = {};
  try {
    return await downloadOnce(url, opts, info);
  } catch (err) {
    if (opts.noOpenAccessFallback || /^Blocked|download cap/.test(err.message)) throw err;
    const doi = info.doi || doiFromUrl(url);
    if (!doi) throw err;
    // The publisher page already failed; do not try it again as a "copy".
    const same = (u) => u.replace(/^http:/i, 'https:').replace(/\/$/, '').toLowerCase();
    const copies = (await findOaCopies(doi)).filter((c) => same(c.url) !== same(url) && same(c.url) !== same(`https://doi.org/${doi}`));
    const tried = [];
    for (const c of copies.slice(0, 6)) {
      const notPublished = c.version && c.version !== 'publishedVersion';
      try {
        const res = await downloadFile({
          ...opts,
          target: c.url,
          noOpenAccessFallback: true,
          humanWaitMs: 0, // several copies may be tried; do not stop at each for a click

          filename: opts.filename || `${doi.replace(/\//g, '_')}${notPublished ? `_${c.version}` : ''}.pdf`,
        });
        return {
          ...res,
          doi,
          title: info.title || res.title,
          method: `open-access copy via ${c.source}${c.version ? ` (${c.version})` : ''}`,
          note: notPublished ? 'This is not the publisher\'s version of record. Cite the published article.' : undefined,
        };
      } catch (e) {
        tried.push(`${new URL(c.url).hostname}: ${e.message.split('\n')[0].slice(0, 90)}`);
      }
    }
    throw new Error(
      `${err.message}\nOpen-access search for ${doi}: ` +
        (copies.length ? `tried ${tried.join('; ')}` : `no open copy listed in ${OA_SOURCES}.`)
    );
  }
}

async function downloadOnce(url, { dir, filename, expect = 'pdf', humanWaitMs }, info) {
  const quota = checkDownloadQuota(url);
  if (quota) throw new Error(quota);
  const outDir = dir ? path.resolve(dir) : DEFAULT_DOWNLOAD_DIR;
  fs.mkdirSync(outDir, { recursive: true });
  const expectPdf = expect === 'pdf';
  const t0 = Date.now();
  const done = (dest, method, sourceUrl) => {
    recordDownload(sourceUrl);
    const bytes = fs.statSync(dest).size;
    log('web_download', sourceUrl, { method, bytes, ms: Date.now() - t0 });
    return { path: dest, bytes, method, sourceUrl, ...info };
  };

  // A. Plain HTTP for ordinary hosts (arXiv, PMC, repositories...).
  if (!prefersBrowser(url)) {
    try {
      await pace(url);
      const r = await directFetch(url, { timeoutMs: 60000 });
      if (!blockReason(r.finalUrl) && r.status < 400) {
        if (acceptable(r.body, r.contentType, expectPdf)) {
          const suggested = expectPdf ? null : dispositionName(r.disposition);
          return done(saveBuffer(r.body, outDir, chooseName({ filename, info, url: r.finalUrl, suggested, expectPdf, contentType: r.contentType })), 'direct', r.finalUrl);
        }
        if (/html/i.test(r.contentType)) {
          Object.assign(info, metaFromHtml(r.body.toString('utf8'), r.finalUrl));
          if (info.pdfUrl && !prefersBrowser(info.pdfUrl) && !blockReason(info.pdfUrl)) {
            await pace(info.pdfUrl);
            const r2 = await directFetch(info.pdfUrl, { timeoutMs: 60000 });
            if (r2.status < 400 && acceptable(r2.body, r2.contentType, expectPdf)) {
              return done(saveBuffer(r2.body, outDir, chooseName({ filename, info, url: r2.finalUrl, expectPdf })), 'direct', r2.finalUrl);
            }
          }
        }
      }
    } catch {
      // fall through to the browser
    }
  }

  // B. The user's bridge browser (cookies, institutional session, JS).
  const p = await getPage();
  await pace(url);
  // A PDF behind a bot check becomes a download once the check passes; the
  // navigation stops waiting as soon as that happens.
  const first = await captureDownload(p, (started) => navigate(p, url, { stopWhen: started, humanWaitMs }), {
    // Sites that build the file first (an archive export) start it late.
    startTimeoutMs: (nav) => (nav && nav.download ? 15000 : expectPdf ? 2500 : 8000),
  });
  if (first.started) {
    const dest = moveFile(first.file, outDir, chooseName({ filename, info, url, suggested: first.suggestedFilename, expectPdf }));
    if (expectPdf && !isPdf(fs.readFileSync(dest).subarray(0, 1024))) {
      fs.unlinkSync(dest);
      throw new Error('The downloaded file is not a PDF.');
    }
    return done(dest, 'browser-download', first.url || url);
  }
  if (first.triggerError) throw first.triggerError;

  if (await detectChallenge(p)) {
    throw new Error('A bot check is showing in the bridge browser. Call web_open so the user can pass it, then retry.');
  }

  // Any file type: the tab may be showing the file itself (an image, JSON or
  // plain text that Chrome displays instead of downloading). Fetch it again
  // with the browser's cookies and save it.
  if (!expectPdf) {
    const shown = await p.evaluate(() => document.contentType).catch(() => '');
    if (shown && !/html|xml/i.test(shown)) {
      const target = p.url();
      await pace(target);
      const resp = await p.context().request.get(target, { timeout: 60000 });
      const buf = Buffer.from(await resp.body());
      const h = resp.headers();
      if (resp.ok() && acceptable(buf, h['content-type'], false)) {
        const suggested = dispositionName(h['content-disposition']);
        return done(saveBuffer(buf, outDir, chooseName({ filename, info, url: target, suggested, expectPdf, contentType: h['content-type'] })), 'browser-session-request', target);
      }
    }
  }

  const landing = p.url();
  Object.assign(info, metaFromHtml(await p.content(), landing));
  if (info.pdfUrl) info.pdfUrl = onLibraryHost(info.pdfUrl, landing);
  let pdfUrl = info.pdfUrl || (await findPdfLink(p));
  if (pdfUrl && !info.pdfUrl) {
    info.note = 'The site does not declare its PDF, so the link was picked from the page. Check the first page to confirm it is the right paper.';
  }
  if (!pdfUrl) {
    const hints = paywallHints(await p.evaluate(() => document.body.innerText));
    throw new Error(
      `No ${expectPdf ? 'PDF' : 'file'} link found on ${landing}.` +
        (expectPdf ? ' If the URL is a data file, an archive or an image, call again with expect="any".' : '') +
        (hints.length ? ` Paywall markers: ${hints.join(', ')}. If the user has institutional access, call web_open so they can log in, then retry.` : ' Use web_snapshot to look for it.')
    );
  }
  assertAllowed(pdfUrl);

  // B1. Request with the browser's cookies.
  try {
    await pace(pdfUrl);
    const resp = await p.context().request.get(pdfUrl, { headers: { Referer: landing }, timeout: 60000 });
    const buf = Buffer.from(await resp.body());
    if (resp.ok() && acceptable(buf, resp.headers()['content-type'], expectPdf)) {
      return done(saveBuffer(buf, outDir, chooseName({ filename, info, url: pdfUrl, expectPdf })), 'browser-session-request', pdfUrl);
    }
  } catch {
    // try a real navigation next
  }

  // B2. Real navigation in the tab (JS redirects, signed CDN links).
  for (let hop = 0; hop < 2 && pdfUrl; hop++) {
    const nav = await captureDownload(p, (started) => navigate(p, pdfUrl, { stopWhen: started, humanWaitMs }), { startTimeoutMs: 15000 });
    if (nav.started) {
      const dest = moveFile(nav.file, outDir, chooseName({ filename, info, url: pdfUrl, suggested: nav.suggestedFilename, expectPdf }));
      if (expectPdf && !isPdf(fs.readFileSync(dest).subarray(0, 1024))) {
        fs.unlinkSync(dest);
        throw new Error('The downloaded file is not a PDF (probably a login or error page).');
      }
      return done(dest, 'browser-download', nav.url || pdfUrl);
    }
    if (await detectChallenge(p)) {
      throw new Error('A bot check is showing in the bridge browser. Call web_open so the user can pass it, then retry.');
    }
    const next = await findPdfLink(p); // PDF viewer pages embed the real file
    pdfUrl = next && next !== pdfUrl ? next : null;
    if (pdfUrl) assertAllowed(pdfUrl);
  }
  throw new Error(`Could not obtain the file. Landing page: ${landing}. Use web_snapshot to inspect the page, or web_open if a login is needed.`);
}
