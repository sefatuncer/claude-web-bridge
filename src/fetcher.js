import { FETCH_USER_AGENT, MAX_FETCH_BYTES } from './config.js';

export function decodeBody(buf, contentType) {
  let charset = (contentType.match(/charset=([\w-]+)/i) || [])[1];
  if (!charset) {
    const head = buf.subarray(0, 4096).toString('latin1');
    charset = (head.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1];
  }
  try {
    return new TextDecoder(charset || 'utf-8').decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

export function isPdf(buf) {
  return buf && buf.length > 4 && buf.subarray(0, 1024).toString('latin1').includes('%PDF-');
}

// Plain HTTP request from this machine, no cookies. Used first for ordinary
// public pages because it is fast and does not need the browser.
export async function directFetch(url, { timeoutMs = 20000 } = {}) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'User-Agent': FETCH_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9,tr;q=0.8',
    },
  });
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_FETCH_BYTES) throw new Error(`response too large (${len} bytes)`);
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, finalUrl: res.url, contentType: res.headers.get('content-type') || '', disposition: res.headers.get('content-disposition') || '', body };
}
