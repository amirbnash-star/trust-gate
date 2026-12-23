/* Second look for references PubMed does not hold. PubMed covers biomedicine only, so "not on PubMed" says
 * nothing about a physics, economics or computer science paper. Each such reference is looked up in the DOI
 * registries: Crossref (journals, conferences, books) and DataCite (arXiv and other repositories).
 * Only a reference that every registry answered for, and none holds, stays "not found".
 * URLs are built from fixed hosts; redirects are refused. */
import { cleanDoi, normType } from '@/core/normalise';
import { titleSim, titleTokens } from '@/core/pubmed-match';
import type { DocRef, SourceCheck, SourceType } from '@/core/types';
import { delay, mapLimit, rateLimiter } from '@/server/util/limit';

export interface RegistryRecord {
  doi: string;
  title: string;
  authors: string[];
  year: number | '';
  venue: string;
  /** The registry's own type, e.g. "journal-article" or "Preprint". */
  kind: string;
  abstract: string;
  /** Retractions and similar notices Crossref links to this work (from Retraction Watch or the publisher). */
  notices?: Notice[];
}

/** A notice that changes whether a work can be relied on. Corrections are left out: they rarely do. */
export interface Notice {
  kind: 'retraction' | 'withdrawal' | 'removal' | 'expression_of_concern';
  /** The notice's own DOI. */
  doi: string;
  year: number | '';
}

const NOTICE_KINDS: readonly string[] = ['retraction', 'withdrawal', 'removal', 'expression_of_concern'];

export interface RegistryClient {
  /** The record for a DOI, or null if neither registry has it. */
  byDoi(doi: string): Promise<RegistryRecord | null>;
  searchCrossref(ref: DocRef): Promise<RegistryRecord[]>;
  searchDatacite(ref: DocRef): Promise<RegistryRecord[]>;
  /** Whether the DOI exists at all, whichever agency registered it. */
  doiExists(doi: string): Promise<boolean>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const plain = (s: unknown) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const list = (x: unknown): any[] => (Array.isArray(x) ? x : []);
const yearOf = (y: unknown): number | '' => (Number(y) > 0 ? Number(y) : '');

const fromCrossref = (m: any): RegistryRecord => ({
  doi: String(m?.DOI || ''),
  title: plain([m?.title?.[0], m?.subtitle?.[0]].filter(Boolean).join(': ')),
  authors: list(m?.author).map((a) => String(a?.family || a?.name || '')),
  year: yearOf(m?.issued?.['date-parts']?.[0]?.[0]),
  venue: plain(m?.['container-title']?.[0]),
  kind: String(m?.type || ''),
  abstract: plain(m?.abstract),
  notices: list(m?.['updated-by'])
    .filter((u) => NOTICE_KINDS.includes(String(u?.type)))
    .map((u) => ({ kind: u.type, doi: String(u?.DOI || ''), year: yearOf(u?.updated?.['date-parts']?.[0]?.[0]) })),
});

const fromDatacite = (d: any): RegistryRecord => {
  const a = d?.attributes || {};
  return {
    doi: String(a.doi || ''),
    title: plain(a.titles?.[0]?.title),
    authors: list(a.creators).map((c) => String(c?.familyName || c?.name || '')),
    year: yearOf(a.publicationYear),
    venue: plain(typeof a.publisher === 'string' ? a.publisher : a.publisher?.name),
    kind: String(a.types?.resourceTypeGeneral || ''),
    abstract: plain(list(a.descriptions).find((x) => x?.descriptionType === 'Abstract')?.description),
  };
};

export interface RegistryOptions {
  fetchImpl?: typeof fetch;
  retryMs?: number;
  /** How long one request may take. DataCite can need 10 seconds for a title it has not searched lately. */
  timeoutMs?: number;
  listPerSecond?: number;
}

export function createRegistry(opts: RegistryOptions = {}): RegistryClient {
  const doFetch = opts.fetchImpl ?? fetch;
  // Crossref's public limits: 1 search and 5 single-record requests a second.
  const waitList = rateLimiter(opts.listPerSecond ?? 0.95);
  const waitOne = rateLimiter(4.5);

  /** Parsed JSON, or null for a 404. Throws when the registry can't answer. */
  async function get(url: URL, wait: () => Promise<void>): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      await wait();
      let res: Response;
      try {
        res = await doFetch(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000), redirect: 'error', headers: { accept: 'application/json', 'user-agent': 'trust-gate (https://github.com/amirbnash-star/trust-gate)' } });
      } catch (err) {
        // Timed out or dropped. A repeat is usually quick, because the registry has cached the search by then.
        if (attempt) throw err;
        await delay(opts.retryMs ?? 1500);
        continue;
      }
      if (res.ok) return res.json();
      if (res.status === 404) return null;
      if (attempt || (res.status !== 429 && res.status < 500)) throw new Error(`${url.host} returned ${res.status}`);
      await delay(opts.retryMs ?? 1500);
    }
  }
  const seg = encodeURIComponent;

  return {
    async byDoi(doi) {
      const c = await get(new URL('https://api.crossref.org/works/' + seg(doi)), waitOne);
      if (c?.message) return fromCrossref(c.message);
      const d = await get(new URL('https://api.datacite.org/dois/' + seg(doi)), waitOne);
      return d?.data ? fromDatacite(d.data) : null;
    },
    async searchCrossref(r) {
      const url = new URL('https://api.crossref.org/works');
      url.searchParams.set('query.bibliographic', [r.title, r.authors, r.year].filter(Boolean).join(' ').slice(0, 400));
      url.searchParams.set('rows', '5');
      return list((await get(url, waitList))?.message?.items).map(fromCrossref);
    },
    async searchDatacite(r) {
      // Lower-case words only, so nothing in a title can act as query syntax.
      // DataCite wants every word to match, so one stray symbol would hide a real paper: ask for the most
      // telling words only, and let matchRecord judge what comes back.
      const all = wordsOf(noTex(r.title)), telling = all.filter((w) => /^\p{L}{4,}$/u.test(w)).sort((a, b) => b.length - a.length).slice(0, 6);
      const words = (telling.length > 1 ? telling : all).map(bothSpellings).join(' '), who = wordsOf(r.authors).map(bothSpellings)[0];
      const url = new URL('https://api.datacite.org/dois');
      url.searchParams.set('query', `titles.title:(${words})` + (who ? ` AND creators.name:(${who})` : ''));
      url.searchParams.set('page[size]', '25'); // short titles ("Black holes") match many records
      return list((await get(url, waitOne))?.data).map(fromDatacite);
    },
    async doiExists(doi) {
      return (await get(new URL('https://doi.org/api/handles/' + seg(doi)), waitOne))?.responseCode === 1;
    },
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** Lower-case words without accents: "Müller, K." → ["muller", "k"]. */
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

/** Lower-case words with their accents. */
const wordsOf = (s: string): string[] => s.normalize('NFC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];

/** DataCite's index keeps accents, so ask for a name with and without: "průša" → "(průša OR prusa)". */
const bothSpellings = (w: string) => {
  const bare = fold(w).join('');
  return !bare || bare === w ? w : `(${w} OR ${bare})`;
};

/** A title without LaTeX commands, which a citation and a registry rarely write the same way. */
const noTex = (s: string) => s.replace(/\\[a-zA-Z]+/g, ' ');

/** Whether a record's title is clearly not the cited one. A title that can't be compared never counts as different. */
export function titleDiffers(cited: string, found: string): boolean {
  const known = Object.keys(titleTokens(cited)).length && Object.keys(titleTokens(found)).length;
  return !!known && titleSim(cited, found).overlap < 0.6;
}

/** Whether one of the cited names is among the record's authors. */
export function sharesAuthor(cited: string, authors: string[]): boolean {
  const known = new Set(authors.flatMap(fold));
  return fold(cited).some((w) => w.length > 1 && w !== 'et' && w !== 'al' && known.has(w));
}

/** Stricter than the PubMed matcher, because the registries are far larger: the title must agree, and so must
 * the author when one is cited. The year decides between an exact and a close match. */
export function matchRecord(r: DocRef, rec: RegistryRecord): 'exact' | 'close' | null {
  const cites = noTex(r.title), title = noTex(rec.title), main = title.split(/[:?]\s/)[0]!;
  if (Math.max(titleSim(cites, title).jaccard, titleSim(cites, main).jaccard) < 0.75) return null;
  const cited = fold(r.authors).filter((w) => w.length > 1 && w !== 'et' && w !== 'al');
  const known = new Set(rec.authors.flatMap(fold));
  if (cited.length && !cited.some((w) => known.has(w))) return null;
  if (r.year === '' || rec.year === '') return cited.length ? 'exact' : 'close';
  return Math.abs(r.year - rec.year) <= 1 ? 'exact' : cited.length ? 'close' : null;
}

function typeOf(kind: string, quoted: SourceType): SourceType {
  if (/journal-?article|proceedings-article|conference-?paper/i.test(kind)) return 'peer-reviewed';
  if (/posted-content|preprint/i.test(kind)) return 'preprint';
  if (/book|monograph/i.test(kind)) return 'book';
  // Reports, theses, datasets: the registry does not say they were peer reviewed, so don't credit that.
  const q = normType(quoted);
  return q === 'peer-reviewed' || q === 'systematic-review' ? 'other' : q;
}

export const NO_DETAILS = 'The citation gives no title or DOI to look up.';
export const NOT_LISTED = 'Not in PubMed, Crossref or DataCite, which do not cover every book, report or web page.';
export const OTHER_AGENCY = 'The DOI exists, but its details are not in Crossref or DataCite.';

async function lookUp(r: DocRef, reg: RegistryClient, deadline: number): Promise<{ check: SourceCheck; abstract: string }> {
  const doi = cleanDoi(r.doi), hasTitle = Object.keys(titleTokens(r.title)).length > 0;
  const plainCheck = (check: SourceCheck) => ({ check, abstract: '' });
  if (!doi && !hasTitle) return plainCheck({ status: 'not_checked', reason: NO_DETAILS });

  const found = (rec: RegistryRecord, match: 'exact' | 'close') => ({
    check: {
      status: 'verified' as const, match, pmid: '', doi: rec.doi, title: rec.title, journal: rec.venue,
      year: rec.year, type: typeOf(rec.kind, r.type),
    },
    abstract: rec.abstract,
  });
  let failed = false;
  const attempt = async <T>(ask: () => Promise<T>, none: T): Promise<T> => {
    try {
      if (Date.now() < deadline) return await ask();
    } catch { /* counted as a failure */ }
    failed = true;
    return none;
  };

  if (doi) {
    const rec = await attempt(() => reg.byDoi(doi), null);
    const m = rec && (hasTitle ? matchRecord(r, rec) : 'close');
    if (rec && m) return found(rec, m);
    // A known DOI whose record is a different work: the reference may still exist under its title.
    if (!rec && !failed && await attempt(() => reg.doiExists(doi), false)) return plainCheck({ status: 'not_checked', reason: OTHER_AGENCY });
  }
  if (hasTitle) {
    let close: RegistryRecord | null = null;
    for (const search of [reg.searchCrossref, reg.searchDatacite]) {
      for (const rec of await attempt(() => search(r), [])) {
        const m = matchRecord(r, rec);
        if (m === 'exact') return found(rec, m);
        if (m && !close) close = rec;
      }
    }
    if (close) return found(close, 'close');
  }
  return plainCheck(failed ? { status: 'error', reason: 'registry-failed' } : { status: 'not_found', candidates: 0 });
}

/** Rechecks every "not found" reference, and with `all` also those PubMed does not cover (preprints, books)
 * or only has a near match for; other results are returned untouched. Abstracts are keyed by reference id.
 * References still waiting after `budgetMs` count as unchecked, so a slow registry can't stall the gate. */
export async function recheckNotFound(
  refs: DocRef[], checks: Record<string, SourceCheck>, reg: RegistryClient, budgetMs = 45_000, all = false,
): Promise<{ checks: Record<string, SourceCheck>; abstracts: Record<string, string> }> {
  const deadline = Date.now() + budgetMs;
  const out = { ...checks }, abstracts: Record<string, string> = {};
  const due = (c?: SourceCheck) => c?.status === 'not_found' || (all && (c?.status === 'not_checked' || (c?.status === 'verified' && c.match === 'close')));
  await mapLimit(refs.filter((r) => due(checks[r.id])), 3, async (r) => {
    const before = checks[r.id]!, res = await lookUp(r, reg, deadline);
    // A near match on PubMed gives way only to an exact one.
    if (before.status === 'verified' && !(res.check.status === 'verified' && res.check.match === 'exact')) return;
    // The registries hold every arXiv and bioRxiv preprint, but not every book, report or web page.
    if (before.status === 'not_checked' && res.check.status === 'not_found' && r.type !== 'preprint') {
      out[r.id] = { status: 'not_checked', reason: NOT_LISTED };
      return;
    }
    out[r.id] = res.check;
    if (res.abstract) abstracts[r.id] = res.abstract;
  });
  return { checks: out, abstracts };
}
