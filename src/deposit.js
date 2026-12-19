import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { FETCH_USER_AGENT } from './config.js';
import { uploadRefusal } from './policy.js';
import { userVar } from './userenv.js';
import { log } from './log.js';

// Zenodo and OSF through their official REST APIs, with personal access
// tokens that the user made and keeps as Windows user variables (ZENODO_TOKEN,
// ZENODO_SANDBOX_TOKEN, OSF_TOKEN). No browser and no sign-in window.
//
// The user asked for these to run end to end, publishing included. Publishing
// is permanent: a Zenodo record gets a DOI and cannot be deleted, only
// versioned; an OSF registration is frozen and can only be withdrawn. So a
// call publishes only when it says publish / submit: true, and the result
// says what became permanent. Tokens are never logged or returned.

// The addresses can be pointed at a local test server (WEB_BRIDGE_ZENODO_URL,
// WEB_BRIDGE_OSF_API); nothing else changes them.
const ZENODO = { live: process.env.WEB_BRIDGE_ZENODO_URL || 'https://zenodo.org', sandbox: process.env.WEB_BRIDGE_ZENODO_URL || 'https://sandbox.zenodo.org' };
const OSF_API = process.env.WEB_BRIDGE_OSF_API || 'https://api.osf.io/v2';
const OSF_WEB = 'https://osf.io';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function saveTokenLine(name, prompt) {
  return `[Environment]::SetEnvironmentVariable('${name}', (Read-Host '${prompt}'), 'User')`;
}

function zenodoHelp(sandbox) {
  const host = sandbox ? 'sandbox.zenodo.org' : 'zenodo.org';
  const name = sandbox ? 'ZENODO_SANDBOX_TOKEN' : 'ZENODO_TOKEN';
  return (
    `No ${sandbox ? 'Zenodo sandbox' : 'Zenodo'} token on this computer. Ask the user to create a personal access token at ` +
    `https://${host}/account/settings/applications/tokens/new/ with the scopes deposit:write and deposit:actions, and to save ` +
    `it in a PowerShell window of their own (not in this chat): ${saveTokenLine(name, 'Zenodo token')}. No restart is needed. ` +
    'Meanwhile web_upload can fill in the Zenodo form in the bridge window with their sign-in.'
  );
}

const OSF_HELP =
  'No OSF token on this computer. Ask the user to create a personal access token at https://osf.io/settings/tokens/ with ' +
  `the scope osf.full_write, and to save it in a PowerShell window of their own (not in this chat): ${saveTokenLine('OSF_TOKEN', 'OSF token')}. ` +
  'No restart is needed. Meanwhile web_upload can upload in the bridge window with their sign-in.';

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, detail, method, url) {
    super(`${method} ${new URL(url).pathname} -> HTTP ${status}: ${detail}`);
    this.status = status;
  }
}

function describe(data, text) {
  if (data && typeof data === 'object') {
    const parts = [];
    if (data.message) parts.push(String(data.message));
    if (Array.isArray(data.errors)) {
      for (const e of data.errors.slice(0, 12)) {
        if (!e) continue;
        const where = e.field || (e.source && (e.source.pointer || e.source.parameter)) || '';
        const what = e.detail || e.message || (Array.isArray(e.messages) ? e.messages.join(' ') : '') || JSON.stringify(e);
        parts.push(where ? `${where}: ${what}` : what);
      }
    }
    if (parts.length) return parts.join('; ').slice(0, 1500);
  }
  return String(text || '').replace(/\s+/g, ' ').slice(0, 500) || '(no details)';
}

async function request(method, url, { token, json, ok = [200, 201, 202, 204], timeoutMs = 120000 } = {}) {
  const headers = { 'User-Agent': FETCH_USER_AGENT, Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let body;
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      if (attempt < 2 && method !== 'POST') {
        await sleep(3000);
        continue;
      }
      throw new Error(`${method} ${new URL(url).pathname} failed: ${e.message}`);
    }
    // 429: nothing was done, safe to repeat. 5xx: repeat only what is idempotent.
    if ((res.status === 429 || (res.status >= 502 && method !== 'POST')) && attempt < 2) {
      const wait = Math.min(60, Number(res.headers.get('retry-after')) || 5 * (attempt + 1));
      await res.arrayBuffer().catch(() => {});
      await sleep(wait * 1000);
      continue;
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!ok.includes(res.status)) throw new ApiError(res.status, describe(data, text), method, url);
    return data;
  }
}

// Streams a file with its length (some storage servers refuse chunked bodies).
function putFile(url, { file, size }, token) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('http:') ? http : https).request(
      url,
      {
        method: 'PUT',
        headers: {
          'User-Agent': FETCH_USER_AGENT,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
          'Content-Length': size,
          Accept: 'application/json',
        },
        timeout: 10 * 60 * 1000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {
            // not JSON
          }
          resolve({ status: res.statusCode, data, text });
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('the upload stalled for 10 minutes')));
    req.on('error', reject);
    const rs = fs.createReadStream(file);
    rs.on('error', (e) => req.destroy(e));
    rs.pipe(req);
  });
}

function checkUploads(files = [], { max, maxBytes }) {
  const out = [];
  const names = new Set();
  for (const f of files) {
    const file = path.resolve(String(f));
    const refusal = uploadRefusal(file);
    if (refusal) throw new Error(refusal);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      throw new Error(`No such file: ${file}`);
    }
    if (!st.isFile()) throw new Error(`${file} is not a file. Zip a folder first.`);
    if (!st.size) throw new Error(`${file} is empty.`);
    if (maxBytes && st.size > maxBytes) throw new Error(`${file} is ${size(st.size)}; the limit here is ${size(maxBytes)} per file.`);
    const name = path.basename(file);
    if (names.has(name.toLowerCase())) throw new Error(`Two files are named ${name}; rename one.`);
    names.add(name.toLowerCase());
    out.push({ file, name, size: st.size });
  }
  if (out.length > max) throw new Error(`${out.length} files; at most ${max} per record. Zip them.`);
  return out;
}

function size(n) {
  if (n == null) return '?';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// ---------------------------------------------------------------------------
// Zenodo (legacy deposit API, still the documented one)
// ---------------------------------------------------------------------------

const ZENODO_TYPES = ['publication', 'poster', 'presentation', 'dataset', 'image', 'video', 'software', 'lesson', 'physicalobject', 'other'];

function htmlParagraphs(s) {
  const t = String(s);
  if (/<\/?(p|br|ul|ol|li|strong|em|a|h\d)\b/i.test(t)) return t;
  const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return t
    .split(/\n\s*\n/)
    .map((p) => `<p>${esc(p.trim()).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function zenodoMetadata(m) {
  const out = { ...m };
  if (out.description) out.description = htmlParagraphs(out.description);
  if (typeof out.license === 'string') out.license = out.license.trim().toLowerCase();
  if (typeof out.keywords === 'string') out.keywords = out.keywords.split(/[;,]/).map((k) => k.trim()).filter(Boolean);
  return out;
}

function checkZenodo(m) {
  const missing = [];
  for (const k of ['title', 'upload_type', 'description']) if (!m[k] || !String(m[k]).trim()) missing.push(k);
  if (!Array.isArray(m.creators) || !m.creators.length) missing.push('creators');
  if (m.upload_type === 'publication' && !m.publication_type) missing.push('publication_type');
  if (m.upload_type === 'image' && !m.image_type) missing.push('image_type');
  if (m.access_right === 'embargoed' && !m.embargo_date) missing.push('embargo_date');
  if (m.access_right === 'restricted' && !m.access_conditions) missing.push('access_conditions');
  if (missing.length) throw new Error(`Zenodo metadata is missing: ${missing.join(', ')}.`);
  if (!ZENODO_TYPES.includes(m.upload_type)) throw new Error(`upload_type must be one of: ${ZENODO_TYPES.join(', ')}.`);
  for (const c of m.creators) {
    if (!c || !c.name || !String(c.name).trim()) throw new Error('Each creator needs a name, written "Family name, Given names".');
  }
}

function zenodoSummary(dep, { sandbox, published, notes }) {
  const md = dep.metadata || {};
  const reserved = md.prereserve_doi && md.prereserve_doi.doi;
  const links = dep.links || {};
  const lines = [`Zenodo${sandbox ? ' SANDBOX (test DOIs, may be wiped)' : ''}: ${published ? 'PUBLISHED' : 'draft saved, not published'}: ${dep.title || md.title || '(no title yet)'}`];
  lines.push(`Deposit id: ${dep.id}${dep.state ? ` (state ${dep.state})` : ''}`);
  if (published && dep.doi) {
    lines.push(`DOI: ${dep.doi} (https://doi.org/${dep.doi})${dep.conceptdoi ? `; all versions: ${dep.conceptdoi}` : ''}`);
    lines.push(`Record: ${links.record_html || links.html || dep.record_url || ''}`);
  } else {
    if (reserved) lines.push(`Reserved DOI: ${reserved} (becomes active when the record is published)`);
    lines.push(`Draft page: ${links.html || links.latest_draft_html || ''}`);
  }
  const files = dep.files || [];
  lines.push(files.length ? `Files (${files.length}): ${files.map((f) => `${f.filename} (${size(f.filesize)})`).join(', ')}` : 'Files: none');
  if (md.license) lines.push(`License: ${typeof md.license === 'string' ? md.license : md.license.id || JSON.stringify(md.license)}; access: ${md.access_right || 'open'}`);
  if (notes.length) lines.push(...notes);
  lines.push(
    published
      ? `A published Zenodo record cannot be deleted, and its files cannot change. A correction is a new version: zenodo_deposit with new_version_of: ${dep.id}. Metadata can be edited with draft_id: ${dep.id} and publish: true.`
      : `To publish: zenodo_deposit with draft_id: ${dep.id} and publish: true. To drop the draft: draft_id: ${dep.id}, delete_draft: true.`
  );
  return lines.join('\n');
}

export async function zenodoDeposit({ files = [], metadata, publish = false, draft_id, new_version_of, replace_files = false, delete_draft = false, list = false, sandbox = false }) {
  const host = sandbox ? ZENODO.sandbox : ZENODO.live;
  const token = await userVar(sandbox ? 'ZENODO_SANDBOX_TOKEN' : 'ZENODO_TOKEN');
  if (!token) throw new Error(zenodoHelp(sandbox));
  const api = (method, p, opts = {}) => request(method, p.startsWith('http') ? p : `${host}/api${p}`, { token, ...opts });
  const notes = [];

  if (list) {
    const deps = (await api('GET', '/deposit/depositions?size=25&sort=mostrecent')) || [];
    if (!deps.length) return 'No Zenodo deposits in this account.';
    return ['Zenodo deposits (most recent first):', ...deps.map((d) => `- ${d.id} | ${d.submitted ? 'published' : 'DRAFT'} | ${d.title || '(no title)'}${d.doi ? ` | ${d.doi}${d.submitted ? '' : ' (reserved)'}` : ''}`)].join('\n');
  }

  if (delete_draft) {
    if (!draft_id) throw new Error('delete_draft needs draft_id.');
    const dep = await api('GET', `/deposit/depositions/${draft_id}`);
    if (dep.submitted) throw new Error(`Deposit ${draft_id} is published. Published records cannot be deleted; a correction is a new version.`);
    await api('DELETE', `/deposit/depositions/${draft_id}`, { ok: [201, 202, 204] });
    log('zenodo_deposit', null, { deleted: draft_id, sandbox });
    return `Deleted the unpublished Zenodo draft ${draft_id}.`;
  }

  if (draft_id && new_version_of) throw new Error('Pass draft_id or new_version_of, not both.');
  const uploads = checkUploads(files, { max: 100, maxBytes: 50 * 1024 ** 3 });

  let dep;
  let wasPublished = false;
  if (draft_id) {
    dep = await api('GET', `/deposit/depositions/${draft_id}`);
    if (dep.submitted) {
      wasPublished = true;
      if (uploads.length) throw new Error(`Deposit ${draft_id} is published; its files cannot change. Use new_version_of: ${draft_id} for a new version with these files.`);
      if (!metadata) throw new Error(`Deposit ${draft_id} is published. Pass metadata to edit it, or new_version_of for a new version.`);
      dep = await api('POST', `/deposit/depositions/${draft_id}/actions/edit`, { ok: [200, 201] });
      notes.push('Opened the published record for a metadata edit.');
    }
  } else if (new_version_of) {
    const r = await api('POST', `/deposit/depositions/${new_version_of}/actions/newversion`, { ok: [200, 201] });
    const latest = r && r.links && r.links.latest_draft;
    if (!latest) throw new Error('Zenodo did not return the new version draft.');
    dep = await api('GET', latest);
    notes.push(`New version draft ${dep.id} of ${new_version_of}.`);
    if (replace_files && dep.files && dep.files.length) {
      for (const f of dep.files) await api('DELETE', `/deposit/depositions/${dep.id}/files/${f.id}`, { ok: [200, 204] });
      notes.push(`Removed ${dep.files.length} file(s) carried over from the previous version.`);
    }
  } else {
    if (!metadata) throw new Error('A new Zenodo deposit needs metadata: title, upload_type, description, creators (publication_type for a publication).');
    checkZenodo(zenodoMetadata(metadata)); // before anything is created
    dep = await api('POST', '/deposit/depositions', { json: {}, ok: [201] });
    notes.push(`Created draft ${dep.id}.`);
  }

  const keep = `The draft ${dep.id} is kept; call again with draft_id: ${dep.id}.`;
  try {
    // Files go into the draft's bucket.
    if (uploads.length) {
      const bucket = dep.links && dep.links.bucket;
      if (!bucket) throw new Error('Zenodo gave no file bucket for this draft.');
      for (const u of uploads) {
        const r = await putFile(`${bucket}/${encodeURIComponent(u.name)}`, u, token);
        if (r.status !== 200 && r.status !== 201) throw new Error(`Uploading ${u.name} failed (HTTP ${r.status}): ${describe(r.data, r.text)}`);
      }
      notes.push(`Uploaded ${uploads.length} file(s), ${size(uploads.reduce((a, u) => a + u.size, 0))}.`);
    }

    // Metadata replaces the record's whole metadata: changes go on top of what is there.
    if (metadata) {
      const base = { ...(dep.metadata || {}) };
      const next = { ...base, ...zenodoMetadata(metadata) };
      // A new version must not carry the previous version's DOI.
      if (new_version_of && !metadata.doi && base.doi && base.prereserve_doi && base.prereserve_doi.doi && base.doi !== base.prereserve_doi.doi) delete next.doi;
      checkZenodo(next);
      dep = await api('PUT', `/deposit/depositions/${dep.id}`, { json: { metadata: next } });
    }

    if (publish) {
      checkZenodo(dep.metadata || {});
      if (!wasPublished && !(dep.files && dep.files.length) && !uploads.length) {
        const fresh = await api('GET', `/deposit/depositions/${dep.id}`);
        if (!(fresh.files && fresh.files.length)) throw new Error('A Zenodo record needs at least one file before it is published.');
      }
      dep = await api('POST', `/deposit/depositions/${dep.id}/actions/publish`, { ok: [200, 201, 202] });
    }
  } catch (e) {
    throw new Error(`${e.message}\n${keep}`);
  }

  dep = await api('GET', `/deposit/depositions/${dep.id}`).catch(() => dep);
  const published = Boolean(dep.submitted) && dep.state === 'done';
  log('zenodo_deposit', null, { id: dep.id, published, files: uploads.length, sandbox });
  return zenodoSummary(dep, { sandbox, published, notes });
}

// ---------------------------------------------------------------------------
// OSF (API v2, JSON:API)
// ---------------------------------------------------------------------------

function osfApi(token) {
  return (method, p, opts = {}) => request(method, p.startsWith('http') ? p : `${OSF_API}${p}`, { token, ...opts });
}

async function osfAll(api, p) {
  const out = [];
  let url = p;
  for (let i = 0; url && i < 20; i++) {
    const r = await api('GET', url);
    out.push(...(r.data || []));
    url = r.links && (r.links.next || (r.links.meta && r.links.meta.next));
  }
  return out;
}

const LICENSE_ALIASES = {
  'cc-by': 'CC-By Attribution 4.0 International',
  'cc-by-4.0': 'CC-By Attribution 4.0 International',
  'cc0': 'CC0 1.0 Universal',
  'cc0-1.0': 'CC0 1.0 Universal',
  'cc-by-nc-4.0': 'CC-BY Attribution-NonCommercial 4.0 International',
  'cc-by-nd-4.0': 'CC-BY Attribution-No Derivatives 4.0 International',
  'cc-by-nc-sa-4.0': 'CC-BY Attribution-NonCommercial-ShareAlike 4.0 International',
  mit: 'MIT License',
  'apache-2.0': 'Apache License 2.0',
  'gpl-3.0': 'GNU General Public License (GPL) 3.0',
  'gpl-2.0': 'GNU General Public License (GPL) 2.0',
  'lgpl-3.0': 'GNU Lesser General Public License (LGPL) 3.0',
  'lgpl-2.1': 'GNU Lesser General Public License (LGPL) 2.1',
  'mpl-2.0': 'Mozilla Public License 2.0',
  'bsd-2-clause': 'BSD 2-Clause "Simplified" License',
  'bsd-3-clause': 'BSD 3-Clause "New"/"Revised" License',
  'epl-1.0': 'Eclipse Public License 1.0',
  'afl-3.0': 'Academic Free License (AFL) 3.0',
  'artistic-2.0': 'Artistic License 2.0',
  none: 'No license',
};

async function osfLicense(api, want) {
  const spec = typeof want === 'string' ? { name: want } : want || {};
  const asked = String(spec.id || spec.name || '').trim();
  if (!asked) throw new Error('license needs a name, e.g. "CC-BY-4.0", "CC0", "MIT".');
  const all = await osfAll(api, '/licenses/?page%5Bsize%5D=100');
  const name = LICENSE_ALIASES[asked.toLowerCase()] || asked;
  const n = norm(name);
  const lic = all.find((l) => l.id === asked) || all.find((l) => norm(l.attributes.name) === n) || all.find((l) => norm(l.attributes.name).startsWith(n));
  if (!lic) throw new Error(`OSF has no license "${asked}". OSF licenses: ${all.map((l) => l.attributes.name).join('; ')}.`);
  const holders = Array.isArray(spec.copyright_holders) ? spec.copyright_holders.map(String).filter(Boolean) : spec.copyright_holders ? [String(spec.copyright_holders)] : [];
  const needs = lic.attributes.required_fields || [];
  if (needs.includes('copyrightHolders') && !holders.length) throw new Error(`The ${lic.attributes.name} license needs copyright_holders (the names to print in it).`);
  return { id: lic.id, name: lic.attributes.name, node_license: { year: String(spec.year || new Date().getFullYear()), copyright_holders: holders } };
}

// Where files live: a project ({kind: 'nodes'}) or the storage OSF gives a
// registration made without a project ({kind: 'draft_nodes'}).
const projectStore = (id) => ({ kind: 'nodes', id });

async function osfFiles(api, store) {
  return (await osfAll(api, `/${store.kind}/${store.id}/files/osfstorage/?page%5Bsize%5D=100`)).filter((f) => f.attributes.kind === 'file');
}

async function osfUpload(api, token, where, uploads, notes) {
  const providers = (await api('GET', `/${where.kind}/${where.id}/files/`)).data || [];
  const store = providers.find((p) => p.attributes && p.attributes.provider === 'osfstorage');
  const root = store && store.links && store.links.upload;
  if (!root) throw new Error('OSF gave no upload address for this OSF Storage.');
  let existing = null;
  for (const u of uploads) {
    const target = new URL(root);
    target.searchParams.set('kind', 'file');
    target.searchParams.set('name', u.name);
    let r = await putFile(target.toString(), u, token);
    if (r.status === 409) {
      // The name is taken: upload a new version of that file.
      existing = existing || (await osfFiles(api, where));
      const old = existing.find((f) => f.attributes.name === u.name);
      if (!old || !old.links || !old.links.upload) throw new Error(`OSF already has a ${u.name} that could not be updated.`);
      const again = new URL(old.links.upload);
      again.searchParams.set('kind', 'file');
      r = await putFile(again.toString(), u, token);
      if (r.status === 200 || r.status === 201) notes.push(`${u.name}: uploaded as a new version of the existing file.`);
    }
    if (r.status !== 200 && r.status !== 201) throw new Error(`Uploading ${u.name} to OSF failed (HTTP ${r.status}): ${describe(r.data, r.text)}`);
  }
  notes.push(`Uploaded ${uploads.length} file(s), ${size(uploads.reduce((a, u) => a + u.size, 0))}.`);
}

export async function osfProject({ project_id, parent_id, title, description, category, tags, public: makePublic, license, files = [], doi = false, list = false }) {
  const token = await userVar('OSF_TOKEN');
  if (!token) throw new Error(OSF_HELP);
  const api = osfApi(token);
  const notes = [];

  if (list) {
    const nodes = await osfAll(api, '/users/me/nodes/?page%5Bsize%5D=50');
    if (!nodes.length) return 'No OSF projects in this account.';
    return ['OSF projects and components:', ...nodes.slice(0, 100).map((n) => `- ${n.id} | ${n.attributes.public ? 'public' : 'private'} | ${n.attributes.category} | ${n.attributes.title}`)].join('\n');
  }

  const uploads = checkUploads(files, { max: 200, maxBytes: 5 * 1024 ** 3 });
  let node;
  if (project_id) {
    node = (await api('GET', `/nodes/${project_id}/`)).data;
  } else {
    if (!title) throw new Error('title is required to create an OSF project (or pass project_id for an existing one).');
    const attributes = { title, category: category || 'project', public: false };
    if (description) attributes.description = description;
    if (tags) attributes.tags = tags;
    const where = parent_id ? `/nodes/${parent_id}/children/` : '/nodes/';
    try {
      node = (await api('POST', where, { json: { data: { type: 'nodes', attributes } }, ok: [201] })).data;
    } catch (e) {
      if (e.status === 405 && /creation is currently disabled/i.test(e.message)) {
        throw new Error(
          'OSF has switched off creating new projects and components for all users (a site-wide setting, the same in the ' +
            'web interface; existing projects can still be updated). For a registration or preregistration, call osf_register ' +
            'without project_id: it keeps its files in the registration\'s own storage. For sharing data or code with a DOI, ' +
            'use zenodo_deposit. Tell the user.'
        );
      }
      throw e;
    }
    notes.push(`Created ${parent_id ? `a component under ${parent_id}` : 'a private project'}.`);
  }
  const id = node.id;
  const keep = `The project exists at ${OSF_WEB}/${id}/; call again with project_id: "${id}".`;

  try {
    if (project_id) {
      const attributes = {};
      if (title) attributes.title = title;
      if (description != null) attributes.description = description;
      if (category) attributes.category = category;
      if (tags) attributes.tags = tags;
      if (Object.keys(attributes).length) {
        node = (await api('PATCH', `/nodes/${id}/`, { json: { data: { type: 'nodes', id, attributes } } })).data;
        notes.push(`Updated: ${Object.keys(attributes).join(', ')}.`);
      }
    }
    let licName = null;
    if (license) {
      const lic = await osfLicense(api, license);
      node = (
        await api('PATCH', `/nodes/${id}/`, {
          json: { data: { type: 'nodes', id, attributes: { node_license: lic.node_license }, relationships: { license: { data: { type: 'licenses', id: lic.id } } } } },
        })
      ).data;
      licName = lic.name;
      notes.push(`License: ${lic.name}.`);
    }
    if (uploads.length) await osfUpload(api, token, projectStore(id), uploads, notes);
    if (makePublic === true || makePublic === false) {
      node = (await api('PATCH', `/nodes/${id}/`, { json: { data: { type: 'nodes', id, attributes: { public: makePublic } } } })).data;
      notes.push(makePublic ? 'Made the project public.' : 'Made the project private.');
    }
    let doiValue = null;
    if (doi) {
      if (!node.attributes.public) throw new Error('OSF gives a DOI only to a public project: pass public: true as well.');
      const ids = (await api('GET', `/nodes/${id}/identifiers/`)).data || [];
      let d = ids.find((x) => x.attributes && x.attributes.category === 'doi');
      if (!d) {
        d = (await api('POST', `/nodes/${id}/identifiers/`, { json: { data: { type: 'identifiers', attributes: { category: 'doi' } } }, ok: [201] })).data;
        notes.push('Minted a DOI for the project (permanent).');
      }
      doiValue = d.attributes.value;
    }
    const listing = await osfFiles(api, projectStore(id)).catch(() => []);
    log('osf_project', null, { id, created: !project_id, files: uploads.length, public: node.attributes.public });
    return [
      `OSF ${node.attributes.category || 'project'}: ${node.attributes.title}`,
      `Id: ${id} | ${node.attributes.public ? 'PUBLIC' : 'private'} | ${OSF_WEB}/${id}/`,
      doiValue ? `DOI: ${doiValue} (https://doi.org/${doiValue})` : '',
      licName || node.attributes.node_license || (node.relationships && node.relationships.license && node.relationships.license.data) ? '' : 'License: none set (a registration needs one).',
      listing.length ? `Files in OSF Storage (${listing.length}): ${listing.slice(0, 30).map((f) => `${f.attributes.name} (${size(f.attributes.size)})`).join(', ')}` : 'Files in OSF Storage: none',
      ...notes,
      `To freeze it as a registration (preregistration or open-ended): osf_register with project_id: "${id}".`,
    ]
      .filter(Boolean)
      .join('\n');
  } catch (e) {
    throw new Error(`${e.message}\n${keep}`);
  }
}

// --- Registrations ---------------------------------------------------------

async function findSchema(api, wanted) {
  const all = (await osfAll(api, '/schemas/registrations/?page%5Bsize%5D=100')).filter((s) => s.attributes.active !== false);
  const n = norm(wanted);
  const exact = all.find((s) => s.id === wanted) || all.find((s) => norm(s.attributes.name) === n);
  if (exact) return exact;
  const near = all.filter((s) => norm(s.attributes.name).includes(n));
  if (near.length === 1) return near[0];
  const names = (near.length ? near : all).map((s) => s.attributes.name);
  throw new Error(`${near.length ? 'Several' : 'No'} OSF registration templates match "${wanted}". ${near.length ? 'Candidates' : 'Templates'}: ${names.join('; ')}.`);
}

const INPUTS = new Set(['short-text-input', 'long-text-input', 'single-select-input', 'multi-select-input', 'file-input', 'contributors-input']);

async function schemaQuestions(api, schemaId) {
  const blocks = await osfAll(api, `/schemas/registrations/${schemaId}/schema_blocks/?page%5Bsize%5D=200`);
  const groups = new Map();
  let page = '';
  for (const b of blocks) {
    const a = b.attributes || {};
    if (a.block_type === 'page-heading') page = a.display_text || page;
    const g = a.schema_block_group_key;
    if (!g) continue;
    if (!groups.has(g)) groups.set(g, { page, label: '', help: '', key: null, type: null, required: false, options: [] });
    const q = groups.get(g);
    if (a.block_type === 'question-label') q.label = a.display_text || q.label;
    else if (a.block_type === 'paragraph') q.help = [q.help, a.display_text].filter(Boolean).join(' ');
    else if (INPUTS.has(a.block_type)) {
      q.key = a.registration_response_key;
      q.type = a.block_type.replace(/-input$/, '');
      q.required = Boolean(a.required);
    } else if (a.block_type === 'select-input-option' || a.block_type === 'select-other-option') q.options.push(a.display_text);
  }
  return [...groups.values()].filter((q) => q.key);
}

function formatQuestions(schema, questions) {
  const lines = [`OSF registration template "${schema.attributes.name}" (id ${schema.id}). Answer by response key:`];
  for (const q of questions) {
    lines.push(`- ${q.key} [${q.type}${q.required ? ', REQUIRED' : ''}] ${q.label}${q.page ? ` (page: ${q.page})` : ''}`);
    if (q.help) lines.push(`    help: ${q.help.replace(/\s+/g, ' ').slice(0, 300)}`);
    if (q.options.length) for (const o of q.options) lines.push(`    option: ${o.replace(/\s+/g, ' ')}`);
  }
  lines.push('single-select: one option text (a unique beginning is enough); multi-select: a list of them; file: a list of file names already in the project\'s OSF Storage; text and contributors: plain text.');
  return lines.join('\n');
}

function pickOption(q, value) {
  const v = String(value).trim();
  const exact = q.options.find((o) => o === v) || q.options.find((o) => norm(o) === norm(v));
  if (exact) return exact;
  const starts = q.options.filter((o) => norm(o).startsWith(norm(v)));
  if (starts.length === 1) return starts[0];
  throw new Error(`"${v}" is not ${starts.length ? 'a unique' : 'an'} option of ${q.key} (${q.label}). Options: ${q.options.join(' | ')}`);
}

async function buildResponses(api, store, questions, responses) {
  const byKey = new Map(questions.map((q) => [q.key, q]));
  const out = {};
  let files = null;
  for (const [key, value] of Object.entries(responses || {})) {
    const q = byKey.get(key);
    if (!q) throw new Error(`${key} is not a question of this template. Keys: ${[...byKey.keys()].join(', ')}`);
    if (q.type === 'single-select') out[key] = pickOption(q, value);
    else if (q.type === 'multi-select') out[key] = (Array.isArray(value) ? value : [value]).map((v) => pickOption(q, v));
    else if (q.type === 'file') {
      if (!store) throw new Error(`${key} asks for files; pass them in files so they are uploaded first.`);
      files = files || (await osfFiles(api, store));
      out[key] = (Array.isArray(value) ? value : [value]).map((name) => {
        const f = files.find((x) => x.attributes.name === String(name));
        if (!f) throw new Error(`${name} is not in the registration's OSF Storage; pass it in files.`);
        return {
          file_id: f.id,
          file_name: f.attributes.name,
          file_urls: { html: f.links.html, download: f.links.download },
          file_hashes: { sha256: (f.attributes.extra && f.attributes.extra.hashes && f.attributes.extra.hashes.sha256) || '' },
        };
      });
    } else out[key] = String(value);
  }
  return out;
}

function nodeRef(rel) {
  if (!rel) return null;
  const href = String((rel.links && rel.links.related && (rel.links.related.href || rel.links.related)) || '');
  const m = href.match(/\/(draft_nodes|nodes)\/([^/?]+)/);
  if (rel.data && rel.data.id) return { kind: rel.data.type === 'draft_nodes' || (m && m[1] === 'draft_nodes') ? 'draft_nodes' : 'nodes', id: rel.data.id };
  return m ? { kind: m[1], id: m[2] } : null;
}

function relId(rel, re) {
  if (!rel) return null;
  if (rel.data && rel.data.id) return rel.data.id;
  const href = (rel.links && rel.links.related && (rel.links.related.href || rel.links.related)) || '';
  return (String(href).match(re) || [])[1] || null;
}

export async function osfRegister({ project_id, draft_id, template = 'Open-Ended Registration', responses, files = [], title, description, license, embargo_until, submit = false, questions_only = false }) {
  const token = await userVar('OSF_TOKEN');
  // The templates are public: listing questions works without a token.
  const api = osfApi(token || undefined);
  if (questions_only) {
    const schema = await findSchema(api, template);
    return formatQuestions(schema, await schemaQuestions(api, schema.id));
  }
  if (!token) throw new Error(OSF_HELP);
  if (embargo_until && !/^\d{4}-\d{2}-\d{2}$/.test(embargo_until)) throw new Error('embargo_until must be a date, YYYY-MM-DD (more than 2 days and less than 4 years ahead).');
  const uploads = checkUploads(files, { max: 200, maxBytes: 5 * 1024 ** 3 });

  let draft;
  let schema;
  let store = project_id ? projectStore(project_id) : null;
  const notes = [];
  if (draft_id) {
    draft = (await api('GET', `/draft_registrations/${draft_id}/`)).data;
    const schemaId = relId(draft.relationships && draft.relationships.registration_schema, /schemas\/registrations\/([^/?]+)/);
    schema = schemaId ? (await api('GET', `/schemas/registrations/${schemaId}/`)).data : null;
    store = nodeRef(draft.relationships && draft.relationships.branched_from) || store;
    if (!schema) throw new Error('Could not read the template of this draft.');
  } else {
    schema = await findSchema(api, template);
    if (!project_id && !title) throw new Error('A registration without a project needs a title.');
  }
  const questions = await schemaQuestions(api, schema.id);
  const typeOf = (k) => (questions.find((q) => q.key === k) || {}).type;
  const given = responses || {};
  const fileKeys = Object.keys(given).filter((k) => typeOf(k) === 'file');
  const answers = await buildResponses(api, store, questions, Object.fromEntries(Object.entries(given).filter(([k]) => !fileKeys.includes(k))));

  if (!draft) {
    const attributes = { registration_responses: answers, acceptable_use_confirmed: true };
    if (title) attributes.title = title;
    if (description) attributes.description = description;
    const relationships = { registration_schema: { data: { type: 'registration_schemas', id: schema.id } } };
    if (project_id) relationships.branched_from = { data: { type: 'nodes', id: project_id } };
    draft = (await api('POST', '/draft_registrations/', { json: { data: { type: 'draft_registrations', attributes, relationships } }, ok: [201] })).data;
    store = nodeRef(draft.relationships && draft.relationships.branched_from) || store;
    notes.push(
      project_id
        ? `Created draft registration ${draft.id} from project ${project_id} with the template "${schema.attributes.name}".`
        : `Created draft registration ${draft.id} with the template "${schema.attributes.name}", without a project; its files go into the registration's own storage.`
    );
  }
  const keep = `The draft registration ${draft.id} is kept (${OSF_WEB}/registries/drafts/${draft.id}/); call again with draft_id: "${draft.id}".`;
  const source = store ? (store.kind === 'nodes' ? `project ${store.id}` : `its own storage (${store.id})`) : 'no storage';

  try {
    if (uploads.length) {
      if (!store) throw new Error('OSF did not say where this registration keeps its files.');
      await osfUpload(api, token, store, uploads, notes);
    }
    const fileAnswers = fileKeys.length ? await buildResponses(api, store, questions, Object.fromEntries(fileKeys.map((k) => [k, given[k]]))) : {};
    const attributes = {};
    const relationships = {};
    const changed = { ...(draft_id ? answers : {}), ...fileAnswers };
    if (Object.keys(changed).length) attributes.registration_responses = changed;
    // OSF takes title and description only on an update, not when a draft is created.
    if (title) attributes.title = title;
    if (description) attributes.description = description;
    if (license) {
      const lic = await osfLicense(api, license);
      attributes.node_license = lic.node_license;
      relationships.license = { data: { type: 'licenses', id: lic.id } };
      notes.push(`License: ${lic.name}.`);
    }
    if (Object.keys(attributes).length || Object.keys(relationships).length) {
      const data = { type: 'draft_registrations', id: draft.id, attributes };
      if (Object.keys(relationships).length) data.relationships = relationships;
      draft = (await api('PATCH', `/draft_registrations/${draft.id}/`, { json: { data } })).data;
    }

    const have = (draft.attributes && draft.attributes.registration_responses) || {};
    const empty = (v) => v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
    const missing = questions.filter((q) => q.required && empty(have[q.key]));

    if (!submit) {
      log('osf_register', null, { draft: draft.id, submitted: false });
      return [
        `OSF draft registration ${draft.id} saved, NOT submitted. Template: ${schema.attributes.name}. Files: ${source}.`,
        `Draft page: ${OSF_WEB}/registries/drafts/${draft.id}/`,
        missing.length ? `Required answers still missing: ${missing.map((q) => `${q.key} (${q.label})`).join('; ')}` : 'All required answers are in.',
        ...notes,
        `To submit: osf_register with draft_id: "${draft.id}" and submit: true. Submitting freezes the files and answers; a registration cannot be deleted or edited, only withdrawn.`,
      ].join('\n');
    }

    if (missing.length) throw new Error(`Required answers are missing: ${missing.map((q) => `${q.key} (${q.label})`).join('; ')}. Get the questions with questions_only: true.`);
    const regAttrs = { draft_registration: draft.id, registration_choice: embargo_until ? 'embargo' : 'immediate' };
    if (embargo_until) regAttrs.lift_embargo = `${embargo_until}T00:00:00`;
    const reg = (await api('POST', '/registrations/', { json: { data: { type: 'registrations', attributes: regAttrs } }, ok: [201] })).data;
    const a = reg.attributes || {};
    log('osf_register', null, { draft: draft.id, registration: reg.id, embargo: Boolean(embargo_until) });
    const state = a.pending_embargo_approval
      ? `pending approval, then embargoed until ${embargo_until}`
      : a.pending_registration_approval
        ? 'pending approval: OSF makes it public when the approval window ends (other admin contributors of the project get the chance to approve or cancel)'
        : a.embargoed
          ? `embargoed until ${embargo_until}`
          : a.public
            ? 'public'
            : 'submitted';
    return [
      `OSF REGISTRATION SUBMITTED (permanent): ${a.title || title || ''}`,
      `Id: ${reg.id} | ${OSF_WEB}/${reg.id}/ | state: ${state}`,
      `Template: ${schema.attributes.name}. Files from ${source} are archived into the registration (archiving can take a while for large files).`,
      ...notes,
      'A registration cannot be deleted or edited. If it must come down, the project admins can withdraw it on OSF, which leaves a public tombstone.',
    ].join('\n');
  } catch (e) {
    throw new Error(`${e.message}\n${keep}`);
  }
}
