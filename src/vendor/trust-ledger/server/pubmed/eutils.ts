/* NCBI E-utilities client. The only hosts this app calls are api.anthropic.com and this one; URLs are built
 * from a fixed base with parsed fields, never taken from user input or model output. */
import type { SlimArticle } from '@/core/pubmed-match';
import { delay, rateLimiter } from '../util/limit';
import { parseEfetchXml } from './parse-xml';

const BASE = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/';
const TOOL = 'trust-ledger';

export interface PubMedClient {
  /** PMIDs for a search term, most relevant first (at most 5). */
  search(term: string): Promise<string[]>;
  /** Article records for up to 20 PMIDs. */
  fetch(pmids: string[]): Promise<SlimArticle[]>;
}

export class PubMedError extends Error {}

export interface EutilsOptions {
  email?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

export function createEutils(opts: EutilsOptions): PubMedClient {
  // NCBI allows 3 requests a second without a key, 10 with one. Stay just under.
  const wait = rateLimiter(opts.apiKey ? 9 : 2.8);
  const doFetch = opts.fetchImpl ?? fetch;

  async function get(endpoint: 'esearch.fcgi' | 'efetch.fcgi', params: Record<string, string>): Promise<string> {
    const url = new URL(BASE + endpoint);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('tool', TOOL);
    if (opts.email) url.searchParams.set('email', opts.email);
    if (opts.apiKey) url.searchParams.set('api_key', opts.apiKey);
    for (let attempt = 0; ; attempt++) {
      await wait();
      let res: Response;
      try {
        res = await doFetch(url, { signal: AbortSignal.timeout(20_000), redirect: 'error' });
      } catch {
        if (attempt < 2) { await delay(1000 * (attempt + 1)); continue; }
        throw new PubMedError('PubMed did not answer.');
      }
      if (res.ok) return res.text();
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await delay(1500 * (attempt + 1) + Math.random() * 500);
        continue;
      }
      throw new PubMedError(`PubMed returned ${res.status}.`);
    }
  }

  return {
    async search(term) {
      const text = await get('esearch.fcgi', { db: 'pubmed', term: term.slice(0, 500), retmode: 'json', retmax: '5', sort: 'relevance' });
      let ids: unknown;
      try {
        ids = (JSON.parse(text) as { esearchresult?: { idlist?: unknown } }).esearchresult?.idlist;
      } catch {
        throw new PubMedError('PubMed returned an unreadable search result.');
      }
      return (Array.isArray(ids) ? ids : []).map(String).filter((p) => /^\d{1,9}$/.test(p)).slice(0, 5);
    },
    async fetch(pmids) {
      const ids = pmids.filter((p) => /^\d{1,9}$/.test(p)).slice(0, 20);
      if (!ids.length) return [];
      return parseEfetchXml(await get('efetch.fcgi', { db: 'pubmed', id: ids.join(','), retmode: 'xml', rettype: 'abstract' }));
    },
  };
}
