import fs from 'node:fs';
import { LOG_FILE } from './config.js';

const MAX_LOG_BYTES = 1024 * 1024;

// Logs only what is needed for diagnosis: no query strings (they can carry
// tokens), no cookies, no page content. Past 1 MB the log moves to
// bridge.log.1, so at most two small files exist.
export function log(tool, url, fields = {}) {
  let where = '';
  if (url) {
    try {
      const u = new URL(url);
      where = u.hostname + u.pathname;
    } catch {
      where = /^(doi:|https?:\/\/(dx\.)?doi\.org\/)?10\.\d{4,9}\//i.test(url) ? `doi:${String(url).replace(/^.*?(10\.)/i, '$1').slice(0, 120)}` : '(invalid url)';
    }
  }
  const line = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, tool, where, ...fields });
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {
    // logging must never break a tool call
  }
}
