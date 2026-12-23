import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { SlimArticle } from '@/core/pubmed-match';
import type { PubMedClient } from '@/server/pubmed/eutils';
import type { Asker, AskOptions } from '../src/claude';
import { loadConfig, parseEnvFile, type Config } from '../src/config';
import { detectCitations } from '../src/detect';
import { readLedger, verifyLedger } from '../src/ledger';
import type { runGate as RunGate } from '../src/main';
import type { RegistryClient, RegistryRecord } from '../src/registry';
import { readTurn } from '../src/transcript';

let runGate: typeof RunGate;
beforeAll(async () => {
  process.env.TRUST_GATE_NO_CLI = '1';
  ({ runGate } = await import('../src/main'));
});

const ANSWER = `Vitamin D supplementation modestly reduces the risk of acute respiratory infection [1]. Daily dosing works better than large bolus doses [1]. Vitamin D also cures influenza outright [2].

## References
1. Martineau AR, et al. Vitamin D supplementation to prevent acute respiratory tract infections: systematic review and meta-analysis of individual participant data. BMJ. 2017. doi:10.1136/bmj.i6583
2. Fakename Q. Vitamin D cures influenza in all adults. Journal of Imaginary Medicine. 2021. doi:10.9999/fake.123`;

const REAL: SlimArticle = {
  pmid: '28202713', doi: '10.1136/bmj.i6583',
  title: 'Vitamin D supplementation to prevent acute respiratory tract infections: systematic review and meta-analysis of individual participant data.',
  journal: 'BMJ', year: 2017, authors: ['Martineau AR'], types: ['Journal Article', 'Meta-Analysis', 'Systematic Review'],
  abstract: 'Vitamin D supplementation was safe and protected against acute respiratory tract infection overall. Patients who were very vitamin D deficient and those not receiving bolus doses experienced the most benefit.',
};
const SR: SlimArticle = { ...REAL, pmid: '33798465', doi: '10.1016/s2213-8587(21)00051-6', title: 'Vitamin D supplementation to prevent acute respiratory infections: updated meta-analysis.', journal: 'Lancet Diabetes Endocrinol', year: 2021 };

function fakePubmed(): PubMedClient & { searches: string[] } {
  const searches: string[] = [];
  return {
    searches,
    async search(term) {
      searches.push(term);
      if (/bmj\.i6583/.test(term) || /Martineau/.test(term)) return [REAL.pmid];
      if (/systematic\[sb\]/.test(term)) return [SR.pmid];
      return [];
    },
    async fetch(ids) {
      return [REAL, SR].filter((a) => ids.includes(a.pmid));
    },
  };
}

/** Registries that hold only `rec`, or nothing. */
const fakeRegistry = (rec: RegistryRecord | null = null): RegistryClient => ({
  byDoi: async () => rec, searchCrossref: async () => [], searchDatacite: async () => [], doiExists: async () => false,
});

/** Reviewers back d1 and d2 and contradict d3 ("cures influenza"). */
function fakeAsker(verdictFor: (id: string) => [string, string] = (id) => (id === 'd3' ? ['contradicted', 'no'] : ['supported', 'yes'])): Asker {
  return {
    usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
    async ask<T>(o: AskOptions<T>): Promise<T> {
      const p = o.prompt;
      if (p.startsWith('Below is the reference list')) {
        return o.parse({ references: [
          { marker: '1.', title: REAL.title, firstAuthor: 'Martineau', year: '2017', venue: 'BMJ', doi: '10.1136/bmj.i6583', type: 'systematic-review' },
          { marker: '2.', title: 'Vitamin D cures influenza in all adults', firstAuthor: 'Fakename', year: '2021', venue: 'Journal of Imaginary Medicine', doi: '10.9999/fake.123', type: 'peer-reviewed' },
        ] });
      }
      if (p.startsWith('You are reading part')) {
        return o.parse({ claims: [
          { text: 'Vitamin D supplementation modestly reduces the risk of acute respiratory infection.', quote: 'modestly reduces', markers: ['[1]'], refs: ['R1'] },
          { text: 'Daily vitamin D dosing works better than large bolus doses.', quote: 'Daily dosing', markers: ['[1]'], refs: ['R1'] },
          { text: 'Vitamin D cures influenza outright.', quote: 'cures influenza', markers: ['[2]'], refs: ['R2'] },
        ] });
      }
      if (p.startsWith('You are reviewer')) {
        const ids = [...p.matchAll(/^(d\d+): /gm)].map((m) => m[1]!);
        return o.parse({ verdicts: ids.map((id) => { const [verdict, source] = verdictFor(id); return { id, verdict, source }; }) });
      }
      throw new Error('unexpected prompt');
    },
  };
}

function setup(answer: string): { cfg: Config; transcript: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tg-'));
  const transcript = join(dir, 't.jsonl');
  const lines = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'Does vitamin D prevent colds? Cite sources.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } },
  ];
  writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n'));
  const cfg: Config = {
    ...loadConfig({}, join(dir, 'none.json')),
    apiKey: 'test', runs: 3, maxRevisions: 2, dataDir: join(dir, 'data'),
  };
  return { cfg, transcript };
}

describe('detectCitations', () => {
  it('triggers on scholarly citations', () => {
    expect(detectCitations(ANSWER).cited).toBe(true);
    expect(detectCitations('Rates fell (Smith et al., 2019).').cited).toBe(true);
    expect(detectCitations('See PMID: 28202713.').cited).toBe(true);
  });
  it('ignores plain web source lists and code', () => {
    expect(detectCitations('Top repos.\n\nSources:\n- [Repo](https://github.com/a/b)').cited).toBe(false);
    expect(detectCitations('Fixed the bug in src/app.ts:42.').cited).toBe(false);
  });
});

describe('readTurn', () => {
  it('takes the text since the last real prompt and the latest version after gate feedback', () => {
    const jsonl = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'old' } },
      { message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: 'new question' } },
      { message: { role: 'assistant', content: [{ type: 'text', text: 'first draft' }] } },
      { message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } },
      { type: 'user', uuid: 'u3', message: { role: 'user', content: 'Stop hook feedback:\nTrust Gate review (revision 1 of 2)...' } },
      { message: { role: 'assistant', content: [{ type: 'text', text: 'revised answer' }] } },
    ].map((l) => JSON.stringify(l)).join('\n');
    const t = readTurn(jsonl);
    expect(t.key).toBe('u2');
    expect(t.latest).toBe('revised answer');
    expect(t.text).toContain('first draft');
  });
});

describe('runGate', () => {
  it('stays silent when the answer cites nothing', async () => {
    const { cfg, transcript } = setup('Here is the refactor you asked for.');
    expect(await runGate({ session_id: 's', transcript_path: transcript }, cfg, () => ({ asker: fakeAsker(), pubmed: fakePubmed(), registry: fakeRegistry() }))).toBeNull();
  });

  it('blocks an answer with a made-up, contradicted claim and suggests stronger sources', async () => {
    const { cfg, transcript } = setup(ANSWER);
    const pubmed = fakePubmed();
    const out = await runGate({ session_id: 's', transcript_path: transcript }, cfg, () => ({ asker: fakeAsker(), pubmed, registry: fakeRegistry() }));
    expect(out?.decision).toBe('block');
    expect(out?.reason).toContain('Vitamin D cures influenza outright');
    expect(out?.reason).toContain('Reference not found');
    expect(out?.reason).toContain('PMID 33798465');
    expect(out?.reason).not.toContain('modestly reduces the risk of acute respiratory infection."\n  Score');
    expect(out?.systemMessage).toMatch(/revision 1 of 2/);
    const led = readLedger(join(cfg.dataDir, 'ledger.jsonl'));
    expect(led).toHaveLength(1);
    expect(led[0]!.decision).toBe('revise');
    expect(led[0]!.claims.find((c) => c.statement.includes('cures'))!.cite).toBe('not_found');
    expect(led[0]!.claims.find((c) => c.statement.includes('modestly'))!.cite).toBe('proper');
  });

  it('passes a well-supported claim whose source is real but not on PubMed', async () => {
    const { cfg, transcript } = setup(ANSWER);
    const registry = fakeRegistry({ doi: '10.9999/fake.123', title: 'Vitamin D cures influenza in all adults', authors: ['Fakename'], year: 2021, venue: '', kind: 'journal-article', abstract: '' });
    const out = await runGate({ session_id: 's', transcript_path: transcript }, cfg, () => ({ asker: fakeAsker(() => ['supported', 'yes']), pubmed: fakePubmed(), registry }));
    expect(out?.decision).toBeUndefined();
    expect(readLedger(join(cfg.dataDir, 'ledger.jsonl'))[0]!.claims[2]!.cite).toBe('proper');
  });

  describe('a real DOI on another title', () => {
    /** ANSWER's second reference, given a DOI that PubMed holds. Reviewers back every claim. */
    const run = async (second: Partial<SlimArticle>, registry = fakeRegistry()) => {
      const { cfg, transcript } = setup(ANSWER);
      const other: SlimArticle = { ...REAL, pmid: '9', doi: '10.9999/fake.123', title: 'Surgical repair of the torn rotator cuff', authors: ['Jones'], year: 2004, ...second };
      const base = fakePubmed();
      const pubmed: PubMedClient = {
        search: async (t) => (t.includes('10.9999/fake.123') ? ['9'] : base.search(t)),
        fetch: async (ids) => [...await base.fetch(ids), ...(ids.includes('9') ? [other] : [])],
      };
      const out = await runGate({ session_id: 's', transcript_path: transcript }, cfg, () => ({ asker: fakeAsker(() => ['supported', 'yes']), pubmed, registry }));
      const { cite, mean } = readLedger(join(cfg.dataDir, 'ledger.jsonl'))[0]!.claims[2]!;
      return { out, cite, mean };
    };

    it('blocks a made-up paper and names the paper the DOI belongs to', async () => {
      const { out, cite } = await run({});
      expect(cite).toBe('not_found');
      expect(out?.decision).toBe('block');
      expect(out?.reason).toContain('belongs to a different paper: "Surgical repair of the torn rotator cuff"');
      expect(out?.reason).not.toMatch(/were verified.*Fakename/);
    });

    it('passes a real paper that was only given the wrong DOI', async () => {
      const rec: RegistryRecord = { doi: '10.1/right', title: 'Vitamin D cures influenza in all adults', authors: ['Fakename'], year: 2021, venue: '', kind: 'journal-article', abstract: '' };
      const { out, cite } = await run({}, { ...fakeRegistry(), searchCrossref: async () => [rec] });
      expect(cite).toBe('proper');
      expect(out?.decision).toBeUndefined();
    });

    it('keeps a loosely titled paper whose author and year fit', async () => {
      const { out, cite } = await run({ authors: ['Fakename'], year: 2020 });
      expect(cite).toBe('proper');
      expect(out?.decision).toBeUndefined();
    });

    it('does not mark down a title PubMed has translated', async () => {
      const translated = await run({ authors: ['Fakename'], year: 2021, title: '[Diagnostics of dermatomycoses].' });
      const loose = await run({ authors: ['Fakename'], year: 2021, title: 'Diagnostics of dermatomycoses.' });
      expect(translated.mean).toBeGreaterThan(loose.mean);
    });

    it('still sends it back when the title lookup fails', async () => {
      const { out, cite } = await run({}, { ...fakeRegistry(), searchCrossref: async () => { throw new Error('down'); } });
      expect(cite).toBe('not_found');
      expect(out?.reason).toContain('belongs to a different paper');
    });
  });

  it('lets the answer through with a warning once revisions are used up', async () => {
    const { cfg, transcript } = setup(ANSWER);
    const svc = () => ({ asker: fakeAsker(), pubmed: fakePubmed(), registry: fakeRegistry() });
    await runGate({ session_id: 's', transcript_path: transcript }, cfg, svc);
    await runGate({ session_id: 's', transcript_path: transcript }, cfg, svc);
    const third = await runGate({ session_id: 's', transcript_path: transcript }, cfg, svc);
    expect(third?.decision).toBeUndefined();
    expect(third?.systemMessage).toMatch(/still score low after 2 revision/);
    const led = readLedger(join(cfg.dataDir, 'ledger.jsonl'));
    expect(led.map((e) => e.decision)).toEqual(['revise', 'revise', 'pass-after-max']);
    expect(verifyLedger(led)).toBe(-1);
  });

  it('passes a well-supported answer with a score card', async () => {
    const good = ANSWER.replace(' Vitamin D also cures influenza outright [2].', '');
    const { cfg, transcript } = setup(good);
    const asker = fakeAsker(() => ['supported', 'yes']);
    // Only the real reference is extracted for this answer.
    const ask = asker.ask.bind(asker);
    asker.ask = async <T,>(o: AskOptions<T>) => {
      const v = await ask(o);
      if (Array.isArray(v) && (v as { id?: string }[])[0]?.id === 'R1') return (v as unknown[]).slice(0, 1) as T;
      if (Array.isArray(v) && (v as { text?: string }[])[0]?.text) return (v as unknown[]).slice(0, 2) as T;
      return v;
    };
    const out = await runGate({ session_id: 's2', transcript_path: transcript }, cfg, () => ({ asker, pubmed: fakePubmed(), registry: fakeRegistry() }));
    expect(out?.decision).toBeUndefined();
    expect(out?.systemMessage).toMatch(/^Trust Gate: 2 claims/);
    expect(out?.systemMessage).toContain('Most credible sources cited: Martineau 2017');
  });

  it('fails open when scoring breaks', async () => {
    const { cfg, transcript } = setup(ANSWER);
    const broken: Asker = { usage: { calls: 0, inputTokens: 0, outputTokens: 0 }, ask: async () => { throw new Error('network down'); } };
    const out = await runGate({ session_id: 's', transcript_path: transcript }, cfg, () => ({ asker: broken, pubmed: fakePubmed(), registry: fakeRegistry() }));
    expect(out?.decision).toBeUndefined();
    expect(out?.systemMessage).toContain('let through unchecked');
  });
});

describe('ledger', () => {
  it('detects tampering', async () => {
    const { cfg, transcript } = setup(ANSWER);
    await runGate({ session_id: 's', transcript_path: transcript }, cfg, () => ({ asker: fakeAsker(), pubmed: fakePubmed(), registry: fakeRegistry() }));
    const path = join(cfg.dataDir, 'ledger.jsonl');
    const led = readLedger(path);
    led[0]!.claims[0]!.mean = 0.99;
    expect(verifyLedger(led)).toBe(0);
    expect(readFileSync(path, 'utf8')).not.toContain('Journal of Imaginary Medicine. 2021'); // no answer text stored
  });
});

describe('config', () => {
  it('reads .env files and ignores placeholders', () => {
    expect(parseEnvFile('A="x"\nexport B=y # c\n#C=z')).toEqual({ A: 'x', B: 'y' });
    const dir = mkdtempSync(join(tmpdir(), 'tgc-'));
    writeFileSync(join(dir, '.env'), 'ANTHROPIC_API_KEY="sk-ant-replace-me"\n');
    writeFileSync(join(dir, 'c.json'), JSON.stringify({ envFile: join(dir, '.env'), runs: 99 }));
    const cfg = loadConfig({}, join(dir, 'c.json'));
    expect(cfg.apiKey).toBe('');
    expect(cfg.runs).toBe(7);
  });
});
