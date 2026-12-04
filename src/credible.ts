/* Source credibility: ranks the sources an answer cited, and finds stronger PubMed sources
 * (systematic reviews and meta-analyses first) for claims that scored low. Weights are Trust Ledger's. */
import { titleTokens, typeFromPubmed, type SlimArticle } from '@/core/pubmed-match';
import { checkMultiplier, weightOf } from '@/core/score-constants';
import type { DocumentScore } from '@/core/score-document';
import type { SourceType } from '@/core/types';
import type { PubMedClient } from '@/server/pubmed/eutils';

export interface RankedSource {
  id: string;
  label: string;
  type: SourceType;
  status: string;
  credibility: number;
}

/** Every cited source, most credible first: Trust Ledger weight by type × PubMed check multiplier. */
export function rankCited(score: DocumentScore): RankedSource[] {
  const seen = new Map<string, RankedSource>();
  for (const c of score.claims) {
    for (const r of c.refs) {
      if (seen.has(r.ref.id)) continue;
      const chk = r.check;
      const status = !chk ? 'unchecked' : chk.status === 'verified' ? 'verified' + (chk.match === 'close' ? ' (close match)' : '') : chk.status.replace('_', ' ');
      seen.set(r.ref.id, {
        id: r.ref.id,
        label: [r.ref.authors, r.ref.year].filter(Boolean).join(' ') + (r.ref.title ? ', "' + r.ref.title.slice(0, 90) + '"' : ''),
        type: r.type,
        status,
        credibility: weightOf(r.type) * checkMultiplier(chk),
      });
    }
  }
  return [...seen.values()].sort((a, b) => b.credibility - a.credibility);
}

export interface Suggestion {
  pmid: string;
  doi: string;
  title: string;
  journal: string;
  year: number | '';
  type: SourceType;
  weight: number;
}

function keywords(text: string): string[] {
  return Object.keys(titleTokens(text)).filter((w) => !/^\d+$/.test(w)).sort((a, b) => b.length - a.length);
}

/** Up to n PubMed records on the claim's topic, systematic reviews and meta-analyses first, newest first. */
export async function suggestSources(claim: string, pubmed: PubMedClient, n: number): Promise<Suggestion[]> {
  if (n <= 0) return [];
  const kw = keywords(claim);
  if (kw.length < 2) return [];
  const filt = ' AND (systematic[sb] OR meta-analysis[pt])';
  // Longest words first; widen step by step so a noisy word (e.g. "outright") doesn't sink the search.
  const queries = [
    kw.slice(0, 4).join(' ') + filt, kw.slice(0, 3).join(' ') + filt, kw.slice(0, 2).join(' ') + filt,
    [kw[0], kw[2]].filter(Boolean).join(' ') + filt, [kw[1], kw[2]].filter(Boolean).join(' ') + filt,
  ];
  let ids: string[] = [];
  for (const q of queries) {
    ids = await pubmed.search(q);
    if (ids.length) break;
  }
  if (!ids.length) return [];
  const arts: SlimArticle[] = await pubmed.fetch(ids);
  return arts
    .map((a) => {
      const type = typeFromPubmed(a.types);
      return { pmid: a.pmid, doi: a.doi, title: a.title, journal: a.journal, year: a.year, type, weight: weightOf(type) };
    })
    .sort((a, b) => b.weight - a.weight || Number(b.year || 0) - Number(a.year || 0))
    .slice(0, n);
}
