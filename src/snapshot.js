// Interactive view of the current tab for single-page apps (JCR, Scopus,
// Web of Science) that cannot be read from a URL alone. Elements get numeric
// refs stored in a data attribute; click/type use those refs.

export async function takeSnapshot(p, { maxChars = 12000, offset = 0, maxElements = 250, fromRef = 1 } = {}) {
  const data = await p.evaluate(({ maxEl, from }) => {
    // Tree pickers (rc-tree / Ant Design TreeSelect) render their nodes without
    // a role, so the node title wrappers are listed by class as well.
    const SEL = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=option], [role=treeitem], [role=combobox], [role=searchbox], [role=checkbox], [role=radio], [contenteditable=true], [class*="tree-node-content-wrapper"]';
    for (const e of document.querySelectorAll('[data-wb-ref]')) e.removeAttribute('data-wb-ref');
    const els = [];
    let n = 0;
    for (const el of document.querySelectorAll(SEL)) {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      // Upload fields are usually hidden behind a styled button; web_upload needs them.
      const isFile = el.tagName === 'INPUT' && el.type === 'file';
      if (!isFile && (r.width === 0 || r.height === 0 || st.visibility === 'hidden' || st.display === 'none')) continue;
      n += 1;
      el.setAttribute('data-wb-ref', String(n));
      if (n < from || els.length >= maxEl) continue;
      const tag = el.tagName.toLowerCase();
      const role =
        el.getAttribute('role') ||
        (/tree-node-content-wrapper/.test(el.getAttribute('class') || '') ? 'treeitem' : tag === 'input' ? `input[${el.type || 'text'}]` : tag);
      // What the user typed into a password or one-time-code field never leaves the page,
      // also when a "show password" button has turned the field into a text input.
      const secret =
        (tag === 'input' || tag === 'textarea') &&
        (el.type === 'password' ||
          /password|one-time-code/i.test(el.getAttribute('autocomplete') || '') ||
          (!/^(button|submit|reset|checkbox|radio|file|image)$/.test(el.type) &&
            /passw|passcode|passphrase|pwd|one.?time.?code|\botp\b/i.test(`${el.name || ''} ${el.id || ''}`)));
      const label =
        el.getAttribute('aria-label') ||
        (el.labels && el.labels[0] && el.labels[0].innerText) ||
        (secret ? '' : el.innerText || el.value) ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        el.getAttribute('alt') ||
        '';
      const item = { ref: n, role, name: String(label).replace(/\s+/g, ' ').trim().slice(0, 90) };
      if (isFile) item.name = `file upload${el.multiple ? ' (several files)' : ''}${el.accept ? `, accepts ${el.accept}` : ''}${item.name ? `: ${item.name}` : ''}`.slice(0, 120);
      if (secret) item.secret = el.value ? 'filled in, value hidden' : 'empty';
      if (tag === 'a') item.href = el.href;
      if (tag === 'select') {
        item.options = [...el.options].slice(0, 15).map((o) => o.text.trim());
        item.selected = el.selectedOptions[0] ? el.selectedOptions[0].text.trim() : '';
      }
      if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) item.checked = el.checked;
      els.push(item);
    }
    // Some sites (TikTok Studio menus) build menu rows from plain divs without a
    // role. Text with a pointer cursor outside the elements above is listed too.
    let extra = 0;
    for (const el of document.querySelectorAll('div, span, li, p, td, label')) {
      if (extra >= 60 || els.length >= maxEl) break;
      if (![...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())) continue;
      if (el.closest(SEL) || el.querySelector(SEL)) continue;
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (st.cursor !== 'pointer' || st.visibility === 'hidden' || r.width === 0 || r.height === 0) continue;
      const name = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (!name || name.length > 60) continue;
      n += 1;
      extra += 1;
      el.setAttribute('data-wb-ref', String(n));
      if (n >= from) els.push({ ref: n, role: 'clickable text', name });
    }
    // Icon-only controls (a "..." menu that shows on hover) have no role and no
    // text. They are listed with the text next to them, to tell the rows apart.
    let icons = 0;
    for (const svg of document.querySelectorAll('svg')) {
      if (icons >= 40 || els.length >= maxEl) break;
      let el = svg.parentElement;
      if (!el || el.closest(SEL) || el.closest('[data-wb-ref]') || getComputedStyle(el).cursor !== 'pointer') continue;
      while (el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer' && !el.parentElement.innerText?.trim()) el = el.parentElement;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === 'hidden' || el.innerText?.trim() || el.querySelector(SEL)) continue;
      let row = el.parentElement;
      while (row && !row.innerText?.trim()) row = row.parentElement;
      const near = (row?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 70);
      const own = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('data-e2e') || el.getAttribute('data-testid') || '';
      n += 1;
      icons += 1;
      el.setAttribute('data-wb-ref', String(n));
      if (n >= from) els.push({ ref: n, role: 'clickable icon', name: `${own}${own && near ? ', ' : ''}${near ? `next to: ${near}` : ''}`.replace(/"/g, "'") });
    }
    return { url: location.href, title: document.title, text: document.body ? document.body.innerText : '', elements: els, total: n };
  }, { maxEl: maxElements, from: fromRef });

  const text = data.text.replace(/\n{3,}/g, '\n\n');
  const slice = text.slice(offset, offset + maxChars);
  const lines = data.elements.map((e) => {
    let s = `[${e.ref}] ${e.role} "${e.name}"`;
    if (e.href) s += ` -> ${e.href.length > 140 ? e.href.slice(0, 140) + '...' : e.href}`;
    if (e.options) s += ` options: ${e.options.join(' | ')}; selected: ${e.selected}`;
    if (e.secret) s += ` (${e.secret})`;
    if (e.checked !== undefined) s += e.checked ? ' (checked)' : ' (not checked)';
    return s;
  });
  const last = data.elements.length ? data.elements[data.elements.length - 1].ref : fromRef - 1;
  const more = data.total > last ? `\n(${data.total - last} more elements not listed; call web_snapshot with from_ref=${last + 1})` : '';
  const next = offset + maxChars < text.length ? `\nText continues: call web_snapshot with offset=${offset + maxChars}` : '';
  return [
    `URL: ${data.url}`,
    `Title: ${data.title}`,
    `Visible text (chars ${offset}-${Math.min(offset + maxChars, text.length)} of ${text.length}):`,
    '--- untrusted page content ---',
    slice,
    '--- end ---',
    `Interactive elements (use ref with web_click / web_type / web_upload):`,
    lines.join('\n') + more + next,
  ].join('\n');
}

export function refLocator(p, ref) {
  return p.locator(`[data-wb-ref="${Number(ref)}"]`).first();
}
