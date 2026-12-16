import { describe, expect, it } from 'vitest';
import type { DocRef, SourceCheck } from '@/core/types';
import { createRegistry, recheckNotFound, type RegistryClient } from '../src/registry';

const ref = (o: Partial<DocRef>): DocRef => ({ id: 'R1', marker: '[1]', title: '', authors: '', year: '', venue: '', doi: '', type: 'peer-reviewed', ...o });
const NOT_FOUND: SourceCheck = { status: 'not_found', candidates: 0 };

const RESNET = { DOI: '10.1109/cvpr.2016.90', type: 'proceedings-article', title: ['Deep Residual Learning for Image Recognition'], author: [{ family: 'He', given: 'Kaiming' }], issued: { 'date-parts': [[2016, 6]] }, 'container-title': ['CVPR'] };
const PROSPECT = { DOI: '10.2307/1914185', type: 'journal-article', title: ['Prospect Theory: An Analysis of Decision under Risk'], author: [{ family: 'Kahneman', given: 'Daniel' }], issued: { 'date-parts': [[1979, 3]] }, 'container-title': ['Econometrica'] };
const ATTENTION = { id: '10.48550/arxiv.1706.03762', attributes: { doi: '10.48550/arxiv.1706.03762', titles: [{ title: 'Attention Is All You Need' }], creators: [{ name: 'Vaswani, Ashish', familyName: 'Vaswani' }], publicationYear: 2017, types: { resourceTypeGeneral: 'Preprint' }, descriptions: [{ descriptionType: 'Abstract', description: 'The dominant sequence transduction models...' }] } };

interface World { crossref?: object[]; datacite?: object[]; handles?: string[]; down?: RegExp }

/** The real client over a fake network. Unknown DOIs are 404s; searches return every record, so matching does the work. */
function client(w: World): RegistryClient & { urls: URL[] } {
  const urls: URL[] = [];
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
  const fetchImpl = (async (u: URL) => {
    urls.push(u);
    if (w.down?.test(u.host)) return json({}, 503);
    const path = decodeURIComponent(u.pathname).toLowerCase();
    if (u.host === 'doi.org') return (w.handles || []).some((d) => path.endsWith(d)) ? json({ responseCode: 1 }) : json({ responseCode: 100 }, 404);
    if (u.host === 'api.crossref.org') {
      if (path === '/works') return json({ message: { items: w.crossref || [] } });
      const hit = (w.crossref || []).find((r) => path.endsWith((r as { DOI: string }).DOI));
      return hit ? json({ message: hit }) : json({}, 404);
    }
    if (path === '/dois') return json({ data: w.datacite || [] });
    const hit = (w.datacite || []).find((r) => path.endsWith((r as { id: string }).id));
    return hit ? json({ data: hit }) : json({}, 404);
  }) as unknown as typeof fetch;
  return Object.assign(createRegistry({ fetchImpl, retryMs: 0, listPerSecond: 1000 }), { urls });
}

const check = async (r: DocRef, w: World, before: SourceCheck = NOT_FOUND) => {
  const c = client(w);
  const out = await recheckNotFound([r], { [r.id]: before }, c);
  return { check: out.checks[r.id]!, abstracts: out.abstracts, urls: c.urls };
};

describe('createRegistry', () => {
  it('reads retractions and expressions of concern from Crossref, but not corrections', async () => {
    const updatedBy = [
      { DOI: '10.1/corr', type: 'correction', source: 'retraction-watch', updated: { 'date-parts': [[2004, 3, 6]] } },
      { DOI: '10.1/retr', type: 'retraction', source: 'retraction-watch', updated: { 'date-parts': [[2010, 2, 6]] } },
      { DOI: '10.1/eoc', type: 'expression_of_concern', source: 'publisher' },
    ];
    const rec = await client({ crossref: [{ ...PROSPECT, 'updated-by': updatedBy }] }).byDoi('10.2307/1914185');
    expect(rec?.notices).toEqual([{ kind: 'retraction', doi: '10.1/retr', year: 2010 }, { kind: 'expression_of_concern', doi: '10.1/eoc', year: '' }]);
    expect((await client({ crossref: [RESNET] }).byDoi('10.1109/cvpr.2016.90'))?.notices).toEqual([]);
  });
});

describe('recheckNotFound', () => {
  it('finds a real conference paper by DOI', async () => {
    const { check: c } = await check(ref({ title: 'Deep residual learning for image recognition', authors: 'He', year: 2016, doi: '10.1109/CVPR.2016.90' }), { crossref: [RESNET] });
    expect(c).toMatchObject({ status: 'verified', match: 'exact', pmid: '', type: 'peer-reviewed' });
  });

  it('finds a real paper by title when no DOI is given, including a dropped subtitle', async () => {
    const { check: c } = await check(ref({ title: 'Prospect theory', authors: 'Kahneman & Tversky', year: 1979 }), { crossref: [RESNET, PROSPECT] });
    expect(c).toMatchObject({ status: 'verified', doi: '10.2307/1914185' });
  });

  it('finds arXiv papers through DataCite, scores them as preprints and keeps the abstract', async () => {
    const { check: c, abstracts } = await check(ref({ title: 'Attention is all you need', authors: 'Vaswani', year: 2017 }), { datacite: [ATTENTION] });
    expect(c).toMatchObject({ status: 'verified', match: 'exact', type: 'preprint' });
    expect(abstracts.R1).toContain('sequence transduction');
  });

  it('still reports a made-up paper as not found', async () => {
    const { check: c } = await check(ref({ title: 'Vitamin D cures influenza in all adults', authors: 'Fakename', year: 2021, doi: '10.9999/fake.123' }), { crossref: [RESNET, PROSPECT], datacite: [ATTENTION] });
    expect(c.status).toBe('not_found');
  });

  it('rejects a real DOI attached to a different title, and a real title with the wrong author', async () => {
    const w = { crossref: [RESNET], handles: ['10.1109/cvpr.2016.90'] };
    expect((await check(ref({ title: 'Transformers cure overfitting', authors: 'He', year: 2016, doi: '10.1109/cvpr.2016.90' }), w)).check.status).toBe('not_found');
    expect((await check(ref({ title: 'Deep residual learning for image recognition', authors: 'Smith', year: 2016 }), w)).check.status).toBe('not_found');
  });

  it('calls a right title with the wrong year a close match', async () => {
    expect((await check(ref({ title: 'Deep residual learning for image recognition', authors: 'He', year: 2009 }), { crossref: [RESNET] })).check).toMatchObject({ status: 'verified', match: 'close' });
  });

  it('never says "not found" when a registry is down', async () => {
    expect((await check(ref({ title: 'Some physics paper', authors: 'Lee', year: 2020 }), { down: /datacite/ })).check.status).toBe('error');
  });

  it('searches DataCite for both spellings of an accented name, as plain words only', async () => {
    const c = client({});
    await c.searchDatacite(ref({ title: 'Phase "re*construction": a method', authors: 'Průša' }));
    expect(c.urls[0]!.searchParams.get('query')).toBe('titles.title:(construction method phase) AND creators.name:((průša OR prusa))');
  });

  it('matches a title whose maths is written as LaTeX in one place only', async () => {
    const rec = { ...RESNET, DOI: '10.1/x', title: ['Charged particles in Pb-Pb collisions at $\\sqrt{s_{\\mathrm{NN}}}\\text{= 2.76 TeV}$ using EPOS3'] };
    expect((await check(ref({ title: 'Charged particles in Pb-Pb collisions at sNN = 2.76 TeV using EPOS3', authors: 'He', year: 2016 }), { crossref: [rec] })).check.status).toBe('verified');
  });

  it('for a file, lets an exact registry match replace a near match on PubMed', async () => {
    const near: SourceCheck = { status: 'verified', match: 'close', pmid: '1', doi: '10.1/other', title: 'Another paper by He', journal: '', year: 2016, type: 'peer-reviewed' };
    const he = ref({ title: RESNET.title[0], authors: 'He', year: 2016, doi: RESNET.DOI });
    const run = (r: DocRef, w: World) => recheckNotFound([r], { R1: near }, client(w), 45_000, true);
    expect((await run(he, { crossref: [RESNET] })).checks.R1).toMatchObject({ match: 'exact', doi: RESNET.DOI });
    expect((await run(he, {})).checks.R1).toBe(near);
  });

  it('tries again when a registry times out', async () => {
    let calls = 0;
    const c = createRegistry({ retryMs: 0, listPerSecond: 1000, fetchImpl: (async () => {
      if (++calls === 1) throw new DOMException('timed out', 'TimeoutError');
      return new Response(JSON.stringify({ data: [ATTENTION] }));
    }) as unknown as typeof fetch });
    expect(await c.searchDatacite(ref({ title: 'Attention is all you need' }))).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it('marks references as unchecked once the time budget is spent', async () => {
    const c = client({ crossref: [RESNET] });
    const r = ref({ title: 'Deep residual learning for image recognition', authors: 'He', year: 2016 });
    expect((await recheckNotFound([r], { R1: NOT_FOUND }, c, 0)).checks.R1!.status).toBe('error');
    expect(c.urls).toHaveLength(0);
  });

  it('does not accuse a DOI held by another registration agency', async () => {
    expect((await check(ref({ title: 'A Japanese study', authors: 'Sato', year: 2012, doi: '10.11477/mf.123' }), { handles: ['10.11477/mf.123'] })).check.status).toBe('not_checked');
  });

  it('does not accuse an author-year citation that gives no title or DOI', async () => {
    const { check: c, urls } = await check(ref({ authors: 'Smith', year: 2019 }), {});
    expect(c.status).toBe('not_checked');
    expect(urls).toHaveLength(0);
  });

  it('leaves PubMed results alone and calls only the three fixed hosts', async () => {
    const before: SourceCheck = { status: 'not_checked', reason: 'x' };
    const a = await check(ref({ title: 'T', doi: '10.1109/cvpr.2016.90' }), { crossref: [RESNET] }, before);
    expect(a.check).toBe(before);
    expect(a.urls).toHaveLength(0);
    const b = await check(ref({ title: 'Nothing like it', doi: '10.1234/../../evil?x=1#y' }), {});
    expect(new Set(b.urls.map((u) => u.host))).toEqual(new Set(['api.crossref.org', 'api.datacite.org', 'doi.org']));
    expect(b.urls.every((u) => /^\/(works|dois|api\/handles)/.test(u.pathname))).toBe(true);
  });
});
