/* Split extracted document text into the body (in chunks) and the reference list.
 * Ported from splitDocument in reference/trust-ledger-core.js. */

export const CHUNK = 9000;
export const MAX_BODY = 45000;
export const MAX_REFS = 20000;

export interface SplitDocument {
  chunks: string[];
  refs: string;
  hasRefs: boolean;
  bodyChars: number;
  analysedChars: number;
  truncated: boolean;
}

export function splitDocument(input: unknown): SplitDocument {
  const text = String(input || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/ /g, ' ')
    .replace(/\n{3,}/g, '\n\n');
  const re = /^[ \t]*(?:\d+\.?\s*)?(references|reference list|bibliography|works cited|literature cited)[ \t]*:?[ \t]*$/gim;
  let m: RegExpExecArray | null;
  let last: RegExpExecArray | null = null;
  while ((m = re.exec(text))) last = m;
  let body = text, refs = '';
  if (last && last.index > text.length * 0.3) {
    body = text.slice(0, last.index);
    refs = text.slice(last.index + last[0].length).trim();
  }
  const bodyChars = body.trim().length, truncated = body.length > MAX_BODY;
  body = body.slice(0, MAX_BODY);
  const chunks: string[] = [];
  let cur = '';
  const push = (p: string) => {
    if (cur && cur.length + p.length + 2 > CHUNK) { chunks.push(cur); cur = ''; }
    cur = cur ? cur + '\n\n' + p : p;
  };
  body.split(/\n\s*\n/).forEach((para) => {
    let p = para.trim();
    if (!p) return;
    while (p.length > CHUNK) {
      let cut = p.lastIndexOf('. ', CHUNK);
      if (cut < CHUNK * 0.5) cut = CHUNK;
      push(p.slice(0, cut + 1));
      p = p.slice(cut + 1).trim();
    }
    push(p);
  });
  if (cur.trim()) chunks.push(cur);
  return {
    chunks, refs: refs.slice(0, MAX_REFS), hasRefs: !!refs, bodyChars,
    analysedChars: Math.min(bodyChars, MAX_BODY), truncated,
  };
}
