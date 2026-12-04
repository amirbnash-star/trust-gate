/* Matching a quoted source to PubMed records. Ported from reference/trust-ledger-core.js.
 * One deliberate difference: the DOI query is quoted ("10.x/y"[aid]) as the build spec asks. */
import { cleanDoi, normType } from './normalise';
import type { SourceCheck, SourceType } from './types';

/** A PubMed article reduced to what we keep. */
export interface SlimArticle {
  pmid: string;
  doi: string;
  title: string;
  journal: string;
  year: number | '';
  authors: string[];
  types: string[];
  abstract: string;
}

/** The fields of a quoted source or document reference that matching needs. */
export interface Citable {
  title?: string;
  authors?: string;
  year?: number | string;
  venue?: string;
  type?: string;
  doi?: string;
}

const TSTOP: Record<string, 1> = {
  the: 1, and: 1, for: 1, with: 1, from: 1, into: 1, its: 1, their: 1, are: 1, was: 1, were: 1,
  vs: 1, versus: 1, between: 1, among: 1,
};

export function titleTokens(t: unknown): Record<string, 1> {
  const out: Record<string, 1> = {};
  String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').forEach((w) => {
    if (w.length < 3 || TSTOP[w]) return;
    if (w.length > 4 && /s$/.test(w) && !/ss$/.test(w)) w = w.slice(0, -1);
    out[w] = 1;
  });
  return out;
}

export function titleSim(a: unknown, b: unknown): { overlap: number; jaccard: number } {
  const A = titleTokens(a), B = titleTokens(b), ka = Object.keys(A), kb = Object.keys(B);
  let inter = 0;
  ka.forEach((k) => { if (B[k]) inter++; });
  const mn = Math.min(ka.length, kb.length), uni = ka.length + kb.length - inter;
  return { overlap: mn ? inter / mn : 0, jaccard: uni ? inter / uni : 0 };
}

export function surnameOf(authors: unknown): string {
  const s = String(authors || '').replace(/et al\.?/i, '').trim().split(/[\s,;]+/)[0] || '';
  return s.toLowerCase().replace(/[^a-z'-]/g, '');
}

const JOURNALISH =
  /journal|lancet|bmj|jama|nature|science|plos|annals|bulletin|review|proceedings|cortex|neuro|medicine|medical|psych|clinical|epidemiol|health|infect|cell|nutrient|pediatr|paediatr|cochrane/i;

/** Whether a source looks like something PubMed indexes. */
export function shouldCheck(s: Citable): boolean {
  const t = normType(s.type);
  return (
    !!cleanDoi(s.doi) ||
    t === 'systematic-review' ||
    t === 'peer-reviewed' ||
    (t !== 'government' && t !== 'book' && t !== 'news' && t !== 'blog' && JOURNALISH.test(String(s.venue || '')))
  );
}

/** E-utilities search terms, most specific first; the caller stops at the first query with results. */
export function pubmedQueries(s: Citable): string[] {
  const toks = Object.keys(titleTokens(s.title))
    .filter((w) => !/^\d+$/.test(w))
    .sort((a, b) => b.length - a.length);
  const sn = surnameOf(s.authors);
  const y = parseInt(String(s.year), 10);
  const qs: string[] = [];
  if (sn && isFinite(y)) {
    const who = sn + '[Author] AND ' + (y - 1) + ':' + (y + 1) + '[dp]';
    if (toks.length) qs.push(who + ' AND ' + toks.slice(0, 4).join(' '));
    if (toks.length > 2) qs.push(who + ' AND ' + toks.slice(0, 2).join(' '));
  }
  if (toks.length) qs.push(toks.slice(0, 6).join(' '));
  const doi = cleanDoi(s.doi).replace(/"/g, '');
  if (doi) qs.unshift('"' + doi + '"[aid]');
  return qs;
}

export function matchArticle(s: Citable, art: SlimArticle) {
  const sim = titleSim(s.title, art.title);
  const sn = surnameOf(s.authors);
  const authorOk = !!sn && art.authors.some((n) => String(n).toLowerCase().replace(/[^a-z'-]/g, '') === sn);
  const sy = parseInt(String(s.year), 10), ay = parseInt(String(art.year), 10);
  const yearOk = !isFinite(sy) || (isFinite(ay) && Math.abs(ay - sy) <= 1);
  const exact = sim.jaccard >= 0.75 && yearOk;
  const close =
    !exact &&
    ((authorOk && sim.overlap >= 0.6) || (authorOk && yearOk && sim.overlap >= 0.35) || (!sn && yearOk && sim.overlap >= 0.75));
  return { exact, close, score: sim.jaccard + sim.overlap + (authorOk ? 0.5 : 0) + (yearOk ? 0.25 : 0) };
}

export function typeFromPubmed(types: string[] | undefined): SourceType {
  const t = (types || []).join('|');
  return /Systematic Review|Meta-Analysis/i.test(t) ? 'systematic-review' : 'peer-reviewed';
}

/** Pick the best candidate for a source and return its check record. */
export function judgeCandidates(s: Citable, arts: SlimArticle[]): SourceCheck {
  const doi = cleanDoi(s.doi).toLowerCase();
  const byDoi = doi ? arts.filter((a) => cleanDoi(a.doi).toLowerCase() === doi)[0] : undefined;
  if (byDoi)
    return {
      status: 'verified', match: 'exact', pmid: byDoi.pmid, doi: byDoi.doi, title: byDoi.title,
      journal: byDoi.journal, year: byDoi.year, type: typeFromPubmed(byDoi.types),
    };
  let best: SlimArticle | null = null;
  let bestM: ReturnType<typeof matchArticle> | null = null;
  arts.forEach((a) => {
    const m = matchArticle(s, a);
    if ((m.exact || m.close) && (!bestM || m.score > bestM.score)) { best = a; bestM = m; }
  });
  if (!best || !bestM) return { status: 'not_found', candidates: arts.length };
  const b = best as SlimArticle, bm = bestM as ReturnType<typeof matchArticle>;
  return {
    status: 'verified', match: bm.exact ? 'exact' : 'close', pmid: b.pmid, doi: b.doi, title: b.title,
    journal: b.journal, year: b.year, type: typeFromPubmed(b.types),
  };
}
