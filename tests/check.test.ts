import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { PubMedClient } from '@/server/pubmed/eutils';
import type { DocRef, SourceCheck } from '@/core/types';
import { checkFile, FEEDBACK_URL, findNotices, readTex, refStatus } from '../src/check';
import type { Asker, AskOptions } from '../src/claude';
import { loadConfig } from '../src/config';
import { referenceList, splitReferences } from '../src/detect';
import type { runGate as RunGate, Services } from '../src/main';
import type { RegistryClient, RegistryRecord } from '../src/registry';

let runGate: typeof RunGate;
beforeAll(async () => {
  process.env.TRUST_GATE_NO_CLI = '1';
  ({ runGate } = await import('../src/main'));
});

const record = (title: string, author: string, year: number, doi: string, kind = 'journal-article'): RegistryRecord =>
  ({ doi, title, authors: [author], year, venue: '', kind, abstract: '' });
const KNOWN = [
  record('Deep residual learning for image recognition', 'He', 2016, '10.1109/cvpr.2016.90'),
  record('Attention is all you need', 'Vaswani', 2017, '10.48550/arxiv.1706.03762', 'Preprint'),
];
const registry: RegistryClient = {
  byDoi: async (doi) => KNOWN.find((r) => r.doi === doi.toLowerCase()) ?? null,
  searchCrossref: async () => KNOWN, searchDatacite: async () => [], doiExists: async () => false,
};
const ref = (id: string, doi: string): DocRef => ({ id, marker: '', title: 't', authors: '', year: '', venue: '', doi, type: 'peer-reviewed' });
const pubmed: PubMedClient = { search: async () => [], fetch: async () => [] };

const raw = (marker: string, firstAuthor: string, year: string, title: string, doi = '', type = 'peer-reviewed') => ({ marker, title, firstAuthor, year, venue: '', doi, type });
const REFS = [
  raw('[1]', 'He', '2016', 'Deep residual learning for image recognition', '10.1109/CVPR.2016.90'),
  raw('[2]', 'Fakename', '2021', 'Residual | networks cure <b>overfitting</b>'),
  raw('[3]', 'Vaswani', '2017', 'Attention is all you need', '', 'preprint'),
  raw('[4]', 'Knuth', '1984', 'The TeXbook', '', 'book'),
];
const DRAFT = `Residual connections ease training [1]. They remove overfitting entirely [2].\n\n## References\n${REFS.map((r) => `${r.marker} ${r.firstAuthor}. ${r.title}. ${r.year}.`).join('\n')}`;

/** Reads `refs` out of any reference prompt, and two claims citing [1] and [2]. */
function services(refs = REFS): Services & { prompts: string[] } {
  const prompts: string[] = [];
  const asker: Asker = {
    usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
    async ask<T>(o: AskOptions<T>): Promise<T> {
      prompts.push(o.prompt);
      if (o.prompt.startsWith('You are reading part')) {
        return o.parse({ claims: [
          { text: 'Residual connections ease training.', quote: 'ease training', markers: ['[1]'], refs: ['R1'] },
          { text: 'Residual connections remove overfitting.', quote: 'remove overfitting entirely', markers: ['[2]'], refs: ['R2'] },
        ] });
      }
      if (o.prompt.startsWith('You are reviewer')) {
        return o.parse({ verdicts: [{ id: 'd1', verdict: 'supported', source: 'yes' }, { id: 'd2', verdict: 'contradicted', source: 'no' }] });
      }
      return o.parse({ references: refs.filter((r) => o.prompt.includes(r.title)) });
    },
  };
  return { asker, pubmed, registry, prompts };
}

function file(name: string, text: string) {
  const dir = mkdtempSync(join(tmpdir(), 'tgf-'));
  const path = join(dir, name);
  writeFileSync(path, text);
  return { path, target: path + '.citation-report.md', cfg: { ...loadConfig({}, join(dir, 'none.json')), dataDir: join(dir, 'data') } };
}

describe('checkFile', () => {
  it('checks every reference, cited by a claim or not, and saves a report', async () => {
    const { path, target, cfg } = file('paper.md', DRAFT);
    const summary = await checkFile(path, cfg, services());
    expect(summary).toContain('4 references: 2 found, 1 not found, 0 found under a different title, 1 could not be checked.');
    expect(summary).toContain('2 claims reviewed: 1 to look at.');
    expect(summary).toContain(target);
    const report = readFileSync(target, 'utf8');
    const [first, rest] = report.split('## All references') as [string, string];
    expect(first).toContain('Fakename 2021');
    expect(first).toContain('remove overfitting entirely (Reference not found; 3 of 3 reviewers contradicted it; cites \\[2\\])');
    expect(first).not.toContain('Knuth'); // a book no registry lists is not an accusation
    expect(rest).toMatch(/Vaswani 2017.*\| Found \| <https:\/\/doi\.org\/10\.48550\/arxiv\.1706\.03762>/);
    expect(rest).toMatch(/Knuth 1984.*\| Not listed/);
  });

  it('ends the report with a feedback link to forms that ask for no paper text', async () => {
    const { path, target, cfg } = file('paper.md', DRAFT);
    await checkFile(path, cfg, services());
    const report = readFileSync(target, 'utf8');
    expect(report.trimEnd().split('\n').at(-1)).toContain(`[tell us](${FEEDBACK_URL})`);
    expect(FEEDBACK_URL).toBe('https://github.com/amirbnash-star/trust-gate/issues/new/choose');
    for (const form of ['wrong-result.yml', 'i-checked-a-paper.yml']) {
      expect(readFileSync(join(__dirname, '..', '.github', 'ISSUE_TEMPLATE', form), 'utf8')).toContain('Do not paste unpublished text');
    }
  });

  it('keeps text from the draft from breaking the report or adding HTML', async () => {
    const { path, target, cfg } = file('paper.md', DRAFT);
    await checkFile(path, cfg, services());
    expect(readFileSync(target, 'utf8')).toContain('Residual \\| networks cure \\<b\\>overfitting\\</b\\>');
  });

  it('leaves the draft and the decision log alone', async () => {
    const { path, cfg } = file('paper.md', DRAFT);
    await checkFile(path, cfg, services());
    expect(readFileSync(path, 'utf8')).toBe(DRAFT);
    expect(existsSync(cfg.dataDir)).toBe(false);
  });

  it('checks a .bib file without reviewing claims', async () => {
    const { path, target, cfg } = file('refs.bib', REFS.map((r, i) => `@article{k${i},\n  title = {${r.title}},\n  year = ${r.year}\n}`).join('\n'));
    const s = services();
    expect(await checkFile(path, cfg, s)).toContain('4 references: 2 found');
    expect(s.prompts.every((p) => p.startsWith('Below is the reference list'))).toBe(true);
    expect(readFileSync(target, 'utf8')).not.toContain('## Claims reviewed');
  });

  it('replaces its own earlier report but no other file', async () => {
    const { path, target, cfg } = file('paper.md', DRAFT);
    await checkFile(path, cfg, services());
    await checkFile(path, cfg, services());
    writeFileSync(target, 'my notes');
    await expect(checkFile(path, cfg, services())).rejects.toThrow('not a Trust Gate report');
    expect(readFileSync(target, 'utf8')).toBe('my notes');
  });

  it('says how to convert a file it cannot read', async () => {
    const { path, cfg } = file('paper.docx', DRAFT);
    await expect(checkFile(path, cfg, services())).rejects.toThrow('pandoc paper.docx -t plain');
    await expect(checkFile('/no/such/paper.md', cfg, services())).rejects.toThrow('there is no file');
  });

  it('tells a failed lookup apart from a missing reference', async () => {
    const { path, target, cfg } = file('paper.md', DRAFT);
    const down: RegistryClient = { ...registry, searchDatacite: async () => { throw new Error('timed out'); } };
    expect(await checkFile(path, cfg, { ...services(), registry: down })).toMatch(/0 not found.*\n2 lookups failed/);
    expect(readFileSync(target, 'utf8')).toMatch(/Fakename 2021.*\| Lookup failed/);
  });

  it('reports a preprint that no registry holds as not found', async () => {
    const { path, cfg } = file('paper.md', DRAFT);
    const none: RegistryClient = { ...registry, byDoi: async () => null, searchCrossref: async () => [] };
    expect(await checkFile(path, cfg, { ...services(), registry: none })).toContain('3 not found, 0 found under a different title, 1 could not be checked');
  });

  it('flags a retracted reference first, and in the table', async () => {
    const { path, target, cfg } = file('paper.md', DRAFT);
    const retracted: RegistryClient = {
      ...registry,
      byDoi: async (doi) => {
        const r = await registry.byDoi(doi);
        return r && r.doi === '10.1109/cvpr.2016.90' ? { ...r, notices: [{ kind: 'retraction', doi: '10.1/notice', year: 2020 }] } : r;
      },
    };
    expect(await checkFile(path, cfg, { ...services(), registry: retracted })).toContain('1 retracted, withdrawn or under an expression of concern.');
    const [first, rest] = readFileSync(target, 'utf8').split('## All references') as [string, string];
    expect(first).toContain('He 2016, "Deep residual learning for image recognition". Retracted 2020 <https://doi.org/10.1/notice>');
    expect(rest).toMatch(/He 2016.*\| Found, retracted \|/);
    expect(rest).toMatch(/Vaswani 2017.*\| Found \|/);
  });

  it('says nothing is retracted when nothing is, and counts retraction lookups that failed', async () => {
    const { path, target, cfg } = file('paper.md', DRAFT);
    expect(await checkFile(path, cfg, services())).toContain('0 retracted, withdrawn or under an expression of concern.');
    expect(readFileSync(target, 'utf8')).not.toContain('could not be checked for retractions');
    const refs = [ref('R1', '10.1/a'), ref('R2', '10.1/b'), ref('R3', '')];
    const found = (doi: string): SourceCheck => ({ status: 'verified', match: 'exact', pmid: '', doi, title: 't', journal: '', year: '', type: 'peer-reviewed' });
    const checks = { R1: found('10.1/a'), R2: found('10.1/b'), R3: found('') };
    const asked: string[] = [];
    const flaky: RegistryClient = { ...registry, byDoi: async (doi) => { asked.push(doi); if (doi === '10.1/b') throw new Error('503'); return null; } };
    expect(await findNotices(refs, checks, flaky)).toEqual({ byRef: {}, failed: 1 });
    expect(asked.sort()).toEqual(['10.1/a', '10.1/b']); // no DOI, no lookup
    expect((await findNotices(refs, checks, flaky, 0)).failed).toBe(2); // out of time
  });

  /** The usual services, except that prompts starting with `start` get `reply` instead. */
  const failing = (start: string, reply: () => Promise<never>): Services => {
    const s = services();
    return { ...s, asker: { usage: s.asker.usage, ask: (o) => (o.prompt.startsWith(start) ? reply() : s.asker.ask(o)) } };
  };

  it('still reports the references when no reviewer finishes, and says the claims were not checked', async () => {
    const { path, target, cfg } = file('paper.md', DRAFT);
    const summary = await checkFile(path, cfg, failing('You are reviewer', async () => { throw new Error('claude CLI error: usage | limit reached'); }));
    expect(summary).toContain('4 references: 2 found, 1 not found');
    expect(summary).toContain('No claims were reviewed: no reviewer run finished (claude CLI error: usage | limit reached). Run the check again to review them.');
    const report = readFileSync(target, 'utf8');
    expect(report).toContain('Fakename 2021');
    expect(report).toContain('usage \\| limit reached');
    expect(report).not.toContain('## Claims reviewed');
  });

  it('still reports the references when the claims cannot be read, without calling the file clean', async () => {
    const { path, target, cfg } = file('paper.md', DRAFT);
    const s = failing('You are reading part', async () => { throw new Error('no JSON'); });
    const all: RegistryClient = { ...registry, searchCrossref: async (r) => [record(r.title, r.authors.split(' ')[0]!, Number(r.year), '10.1/x')] };
    expect(await checkFile(path, cfg, { ...s, registry: all })).toContain('No claims were reviewed: they could not be read from the text (no JSON).');
    const report = readFileSync(target, 'utf8');
    expect(report).toContain('Nothing was flagged in the references. The claims were not checked.');
    expect(report).not.toContain('Nothing was flagged.');
  });

  it('says when only part of the text had its claims read', async () => {
    const { path, target, cfg } = file('paper.md', 'Filler sentence for a long draft. '.repeat(40).concat('\n\n').repeat(30) + DRAFT);
    let n = 0;
    const s = services(), ask = s.asker.ask;
    s.asker.ask = (o) => (o.prompt.startsWith('You are reading part') && !n++ ? Promise.reject(new Error('timed out')) : ask(o));
    const summary = await checkFile(path, cfg, s);
    expect(n).toBeGreaterThan(1);
    expect(summary).toMatch(/claims? reviewed: \d+ to look at\. Claims from 1 of \d+ parts of the text could not be read \(timed out\)/);
    expect(readFileSync(target, 'utf8')).toContain('## Claims reviewed');
  });

  it('stops waiting for reviewers in time to save the references', async () => {
    const { path, cfg } = file('paper.md', DRAFT);
    vi.useFakeTimers();
    try {
      const done = checkFile(path, cfg, failing('You are reviewer', () => new Promise<never>(() => {})));
      await vi.advanceTimersByTimeAsync(569_000);
      const settled = await Promise.race([done, Promise.resolve().then(() => 'still waiting')]);
      expect(settled).toContain('no reviewer run finished (out of time)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when it read no references', async () => {
    const { path, target, cfg } = file('notes.md', 'Plain notes.');
    await checkFile(path, cfg, services());
    expect(readFileSync(target, 'utf8')).toContain('No references were read from this file');
  });
});

const BIB = REFS.map((r, i) => `@article{k${i},\n  author = {${r.firstAuthor}},\n  title = {${r.title}},\n  year = ${r.year}\n}`).join('\n');
const TEX = `\\documentclass{article}\n\\begin{document}\nResidual connections ease training \\cite{k0}. They remove overfitting entirely \\cite{k1}.\n% \\bibliography{old}\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n`;

describe('checkFile on LaTeX', () => {
  it('reads the .bib a .tex draft names, and reviews its claims', async () => {
    const { path, target, cfg } = file('paper.tex', TEX);
    writeFileSync(join(path, '../refs.bib'), BIB);
    const s = services();
    const summary = await checkFile(path, cfg, s);
    expect(summary).toContain('4 references: 2 found, 1 not found');
    expect(summary).toContain('2 claims reviewed: 1 to look at.');
    expect(s.prompts.some((p) => p.includes('@article{k3'))).toBe(true);
    expect(s.prompts.some((p) => p.includes('bibliography{old}'))).toBe(false); // commented out
    expect(readFileSync(target, 'utf8')).toContain('# Citation report: paper.tex');
  });

  it('reads an inline thebibliography and biblatex resources', () => {
    const inline = readTex('Text \\cite{he}.\n\\begin{thebibliography}{9}\n\\bibitem{he} He. Deep residual learning. 2016.\n\\end{thebibliography}', '/x');
    expect(referenceList(inline)).toBe('[he] He. Deep residual learning. 2016.');
    const { path } = file('main.tex', '\\addbibresource[label=x]{lib.bib}');
    writeFileSync(join(path, '../lib.bib'), BIB);
    expect(referenceList(readTex(readFileSync(path, 'utf8'), join(path, '..')))).toContain('@article{k0');
  });

  it('names a bibliography it cannot find', async () => {
    const { path, cfg } = file('paper.tex', TEX);
    await expect(checkFile(path, cfg, services())).rejects.toThrow(/names refs\.bib .* no file at/);
  });
});

describe('refStatus', () => {
  const ref = (title: string) => ({ title } as DocRef);
  const found = (title: string): SourceCheck => ({ status: 'verified', match: 'exact', pmid: '1', doi: '', title, journal: '', year: 2017, type: 'peer-reviewed' });
  it('catches a real DOI attached to a made-up title, but allows a dropped subtitle', () => {
    expect(refStatus(ref('Coffee prevents all cancers'), found('Vitamin D and respiratory infection: a meta-analysis'))).toBe('differs');
    expect(refStatus(ref('Vitamin D and respiratory infection'), found('Vitamin D and respiratory infection: a meta-analysis'))).toBe('found');
  });
});

describe('reference lists', () => {
  const entries = Array.from({ length: 140 }, (_, i) => `[${i + 1}] Author${i}. ${'A long descriptive title about something. '.repeat(5)}Journal, 2020.\n    doi:10.1234/x${i}`);
  it('keeps a list longer than 20,000 characters, and one that takes up most of the file', () => {
    expect(referenceList('Body text. '.repeat(3000) + '\n\n# References\n' + entries.join('\n'))).toContain('doi:10.1234/x139');
    expect(referenceList('Short note [1].\n\nReferences\n' + entries.join('\n'))).toContain('[1] Author0.');
    expect(referenceList('No list here.')).toBe('');
  });
  it('splits a long list only between entries and loses none', () => {
    const parts = splitReferences(entries.join('\n'));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 6000 && /^\[\d+\] Author/.test(p) && /doi:10\.1234\/x\d+$/.test(p))).toBe(true);
    expect(parts.join('\n')).toBe(entries.join('\n'));
  });
});

describe('the hook after a check', () => {
  it('does not score the summary of its own report', async () => {
    const { path, cfg } = file('t.jsonl', [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: '/trust-gate:check paper.md' } },
      { message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: `node "/p/dist/trust-gate.mjs" --check 'paper.md'` } }] } },
      { message: { role: 'assistant', content: [{ type: 'text', text: 'Not found: (Fakename et al., 2021).' }] } },
    ].map((l) => JSON.stringify(l)).join('\n'));
    expect(await runGate({ session_id: 's', transcript_path: path }, cfg, () => { throw new Error('should not score'); })).toBeNull();
  });
});
