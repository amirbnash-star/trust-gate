/* Scores one AI answer with Trust Ledger's document method (doc-v1):
 * references → claims → PubMed check, then DOI registries for what PubMed lacks → N independent review runs → scoreDocument (Beta posterior per claim). */
import { randomUUID } from 'node:crypto';
import { sha256 } from '@/core/hash';
import type { Citable, SlimArticle } from '@/core/pubmed-match';
import { DOC_METHOD } from '@/core/score-constants';
import { scoreDocument, type DocumentScore } from '@/core/score-document';
import type { DocClaim, DocRef, DocRun, DocumentAnalysis, SourceCheck } from '@/core/types';
import { checkItems } from '@/server/pubmed/check';
import type { PubMedClient } from '@/server/pubmed/eutils';
import type { Asker } from './claude';
import { prepareAnswer, referenceList, splitReferences } from './detect';
import {
  CLAIMS_SCHEMA, REFS_SCHEMA, REVIEW_SCHEMA, claimsPrompt, inlineRefsPrompt, normaliseClaims, normaliseRefs,
  normaliseVerdicts, refsPrompt, reviewPrompt,
} from './prompts';
import { recheckNotFound, sharesAuthor, titleDiffers, type RegistryClient } from './registry';

export interface Deps {
  asker: Asker;
  pubmed: PubMedClient;
  registry: RegistryClient;
  runs: number;
  maxClaims: number;
  /** Set for a file rather than a chat answer: check every reference, not only those behind the scored claims. */
  file?: {
    name: string;
    /** The file is only a bibliography: there are no claims to score. */
    refsOnly: boolean;
    /** When to stop looking references up (epoch ms). What is left counts as unchecked. */
    lookupsUntil: number;
  };
}

/** References kept from one file. */
export const MAX_FILE_REFS = 150;

export interface AnswerResult {
  analysis: DocumentAnalysis;
  score: DocumentScore;
  arts: Record<string, SlimArticle>;
  refs: DocRef[];
  /** By reference id: the title a cited DOI really belongs to, when the cited work itself was not found (or could not be looked up). Chat answers only. */
  wrongDoi: Record<string, string>;
}

/** PubMed matches on the DOI alone, so a made-up paper given a real DOI looks verified. Takes that back when the
 * title is clearly another one: a "close" match if the author and year still fit (the right paper, loosely
 * titled), otherwise "not found", which sends the reference on to be looked up by its title. */
function distrustDoiOnly(refs: DocRef[], checks: Record<string, SourceCheck>, arts: Record<string, SlimArticle>) {
  const out = { ...checks }, otherTitle: Record<string, string> = {};
  for (const r of refs) {
    const c = checks[r.id];
    if (c?.status !== 'verified' || !titleDiffers(r.title, c.title)) continue;
    const yearFits = r.year === '' || c.year === '' || Math.abs(r.year - c.year) <= 1;
    if (yearFits && sharesAuthor(r.authors, arts[c.pmid]?.authors ?? [])) {
      // PubMed puts its own translation of a non-English title in brackets, so that difference means nothing.
      if (!c.title.startsWith('[')) out[r.id] = { ...c, match: 'close' };
    } else {
      out[r.id] = { status: 'not_found', candidates: 1 };
      otherTitle[r.id] = c.title;
    }
  }
  return { checks: out, otherTitle };
}

const BATCH = 20;

/** Every reference in a file. Long lists are read in parts, so no single reply gets cut off. */
async function fileRefs(text: string, body: string[], refsOnly: boolean, asker: Asker): Promise<DocRef[]> {
  const list = refsOnly ? text : referenceList(text);
  const prompts = list ? splitReferences(list).map(refsPrompt) : body.map(inlineRefsPrompt);
  const parts = await Promise.all(prompts.map((prompt) => asker.ask({
    prompt, schema: REFS_SCHEMA as unknown as Record<string, unknown>, parse: normaliseRefs,
  })));
  const seen = new Set<string>();
  return parts.flat()
    .filter((r) => {
      // Inline citations recur from part to part; entries of a reference list are kept as they are.
      const key = [r.authors, r.year, r.title, r.doi].join('|').toLowerCase();
      return !!list || (!seen.has(key) && !!seen.add(key));
    })
    .slice(0, MAX_FILE_REFS)
    .map((r, i) => ({ ...r, id: 'R' + (i + 1) }));
}

export async function analyseAnswer(text: string, d: Deps): Promise<AnswerResult> {
  const { file } = d, docName = file?.name ?? 'AI answer';
  const split = prepareAnswer(text);
  const body = split.chunks.join('\n\n');

  // 1. References: from the reference list if there is one, otherwise the inline citations.
  const refs = file ? await fileRefs(text, split.chunks, file.refsOnly, d.asker) : await d.asker.ask({
    prompt: split.hasRefs ? refsPrompt(split.refs) : inlineRefsPrompt(body),
    schema: REFS_SCHEMA as unknown as Record<string, unknown>,
    parse: normaliseRefs,
  });
  const hasRefs = split.hasRefs || refs.length > 0;

  // 2. Claims, per chunk (chat answers are usually one chunk).
  const perChunk = Math.max(3, Math.ceil(d.maxClaims / Math.max(1, split.chunks.length)));
  const claimLists = await Promise.all((file?.refsOnly ? [] : split.chunks).map((chunk, ci) => d.asker.ask({
    prompt: claimsPrompt(docName, chunk, ci, split.chunks.length, perChunk, refs, hasRefs),
    schema: CLAIMS_SCHEMA as unknown as Record<string, unknown>,
    parse: (o) => normaliseClaims(o, refs),
  })));
  const claims: DocClaim[] = claimLists.flat().slice(0, d.maxClaims).map((c, i) => ({ ...c, id: 'd' + (i + 1) }));

  // 3. PubMed check of every cited reference that PubMed could hold.
  const used = new Set(claims.flatMap((c) => c.refs || []));
  const srcs: Record<string, Citable> = {};
  refs.forEach((r) => { if (file || used.has(r.id)) srcs[r.id] = r; });
  const { checks: pubmedChecks, arts } = Object.keys(srcs).length
    ? await checkItems(srcs, d.pubmed)
    : { checks: {} as Record<string, SourceCheck>, arts: {} as Record<string, SlimArticle> };

  // A file's report shows a wrong title as its own finding ("Different title"), so only chat answers need this.
  const { checks: trusted, otherTitle } = file ? { checks: pubmedChecks, otherTitle: {} } : distrustDoiOnly(refs, pubmedChecks, arts);

  // PubMed is biomedical only: look for the rest in the DOI registries before calling anything "not found".
  const { checks, abstracts } = await (file
    ? recheckNotFound(refs, trusted, d.registry, file.lookupsUntil - Date.now(), true)
    : recheckNotFound(refs, trusted, d.registry));
  const wrongDoi: Record<string, string> = {};
  for (const [id, title] of Object.entries(otherTitle)) {
    // Even if the title lookup failed, the DOI is known to be another paper's: send it back rather than let it through.
    if (checks[id]?.status === 'error') checks[id] = { status: 'not_found', candidates: 1 };
    if (checks[id]?.status === 'not_found') wrongDoi[id] = title;
  }

  // 4. N independent review runs, each in batches of 20 claims.
  const groups: DocClaim[][] = [];
  for (let i = 0; i < claims.length; i += BATCH) groups.push(claims.slice(i, i + BATCH));
  const runs: DocRun[] = [];
  const results = await Promise.allSettled(
    Array.from({ length: d.runs }, async (_, r) => {
      const verdicts = (await Promise.all(groups.map((g) => d.asker.ask({
        prompt: reviewPrompt(refs, checks, g, r + 1, d.runs, randomUUID().slice(0, 8), arts, abstracts),
        schema: REVIEW_SCHEMA as unknown as Record<string, unknown>,
        parse: (o) => normaliseVerdicts(o, g),
      })))).flat();
      return { i: r + 1, model: 'trust-gate', verdicts };
    }),
  );
  results.forEach((x) => { if (x.status === 'fulfilled' && x.value.verdicts.length) runs.push(x.value); });
  if (claims.length && !runs.length) throw new Error('No review run finished.');

  const analysis: DocumentAnalysis = {
    id: randomUUID(),
    kind: 'document',
    question: '',
    createdAt: new Date().toISOString(),
    doc: {
      file: {
        name: docName, size: text.length, type: 'text/markdown', textHash: sha256(text), chars: text.length,
        bodyChars: split.bodyChars, analysedChars: split.analysedChars, truncated: split.truncated,
      },
      extract: { hasRefs, refs, claims },
    },
    runs,
    checks: [{ method: DOC_METHOD, source: 'pubmed+doi-registries', checkedAt: new Date().toISOString(), checks }],
  };
  return { analysis, score: scoreDocument(analysis), arts, refs, wrongDoi };
}
