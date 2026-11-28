import fs from 'node:fs';
import { LOG_FILE } from './config.js';

// Logs only what is needed for diagnosis: no query strings (they can carry
// tokens), no cookies, no page content.
export function log(tool, url, fields = {}) {
  let where = '';
  try {
    if (url) {
      const u = new URL(url);
      where = u.hostname + u.pathname;
    }
  } catch {
    where = '(invalid url)';
  }
  const line = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, tool, where, ...fields });
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {
    // logging must never break a tool call
  }
}
