/* Checking cited sources against PubMed. Port of checkItems in reference/prototype-app.js:
 * for each checkable source, run its queries in order and stop at the first with results; then fetch all
 * candidate records in batches of 20 and pick the best match per source. */
import { judgeCandidates, pubmedQueries, shouldCheck, type Citable, type SlimArticle } from '@/core/pubmed-match';
import type { SourceCheck } from '@/core/types';
import { mapLimit } from '../util/limit';
import type { PubMedClient } from './eutils';

export const NOT_CHECKABLE = 'PubMed only indexes biomedical and life-science journal articles.';

export interface CheckResult {
  checks: Record<string, SourceCheck>;
  /** Fetched records by PMID (document mode passes abstracts to the review prompt). */
  arts: Record<string, SlimArticle>;
}

export async function checkItems(
  srcs: Record<string, Citable>, pubmed: PubMedClient, onStep?: (done: number, total: number) => void,
): Promise<CheckResult> {
  const checks: Record<string, SourceCheck> = {};
  const cand: Record<string, string[]> = {};
  const arts: Record<string, SlimArticle> = {};
  const toSearch = Object.keys(srcs).filter((k) => {
    if (shouldCheck(srcs[k]!)) return true;
    checks[k] = { status: 'not_checked', reason: NOT_CHECKABLE };
    return false;
  });
  let done = 0;
  onStep?.(0, toSearch.length);

  await mapLimit(toSearch, 3, async (k) => {
    try {
      for (const q of pubmedQueries(srcs[k]!)) {
        const ids = await pubmed.search(q);
        if (ids.length) { cand[k] = ids.slice(0, 5); break; }
      }
      if (!cand[k]) checks[k] = { status: 'not_found', candidates: 0 };
    } catch {
      checks[k] = { status: 'error', reason: 'search-failed' };
    }
    onStep?.(++done, toSearch.length);
  });

  const all = [...new Set(Object.values(cand).flat())];
  for (let i = 0; i < all.length; i += 20) {
    try {
      for (const a of await pubmed.fetch(all.slice(i, i + 20))) arts[a.pmid] = a;
    } catch {
      /* sources whose records didn't arrive are marked below */
    }
  }
  for (const k of Object.keys(cand)) {
    const list = cand[k]!.map((p) => arts[p]).filter((a): a is SlimArticle => !!a);
    checks[k] = list.length ? judgeCandidates(srcs[k]!, list) : { status: 'error', reason: 'no-metadata' };
  }
  return { checks, arts };
}
