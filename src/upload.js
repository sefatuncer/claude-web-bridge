// Hands local files to a file field. Playwright copies the bytes through the
// connection and stops at 50 MB when it is attached over CDP; the browser runs
// on this computer, so bigger files are given to it by path.
import { randomUUID } from 'node:crypto';

export const COPY_LIMIT = 45 * 1024 * 1024;
const MARK = 'data-web-bridge-file';

function findMarked(node, id) {
  const a = node.attributes || [];
  for (let i = 0; i < a.length; i += 2) if (a[i] === MARK && a[i + 1] === id) return node.backendNodeId;
  for (const child of [...(node.children || []), ...(node.shadowRoots || []), node.contentDocument]) {
    const found = child && findMarked(child, id);
    if (found) return found;
  }
  return null;
}

export async function setFiles(page, field, list, bytes, { timeout = 120000, limit = COPY_LIMIT } = {}) {
  if (bytes <= limit) return field.setInputFiles(list, { timeout });
  const id = randomUUID();
  const s = await page.context().newCDPSession(page);
  try {
    // The mark is only there while the field is looked up (it can sit in a shadow root).
    await field.evaluate((el, [mark, v]) => el.setAttribute(mark, v), [MARK, id]);
    const { root } = await s.send('DOM.getDocument', { depth: -1, pierce: true });
    const backendNodeId = findMarked(root, id);
    if (!backendNodeId) throw new Error('This upload field cannot take files over 45 MB from the bridge (embedded frame of another site). Ask the user to choose the file in the bridge window (web_open).');
    await field.evaluate((el, mark) => el.removeAttribute(mark), MARK);
    await s.send('DOM.setFileInputFiles', { files: list, backendNodeId });
  } finally {
    await field.evaluate((el, mark) => el.removeAttribute(mark), MARK).catch(() => {});
    await s.detach().catch(() => {});
  }
}
