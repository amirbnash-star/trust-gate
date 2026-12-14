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
import { prepareAnswer } from './detect';
import {
  CLAIMS_SCHEMA, REFS_SCHEMA, REVIEW_SCHEMA, claimsPrompt, inlineRefsPrompt, normaliseClaims, normaliseRefs,
  normaliseVerdicts, refsPrompt, reviewPrompt,
} from './prompts';
import { recheckNotFound, type RegistryClient } from './registry';

export interface Deps {
  asker: Asker;
  pubmed: PubMedClient;
  registry: RegistryClient;
  runs: number;
  maxClaims: number;
}

export interface AnswerResult {
  analysis: DocumentAnalysis;
  score: DocumentScore;
  arts: Record<string, SlimArticle>;
  refs: DocRef[];
}

const BATCH = 20;

export async function analyseAnswer(text: string, d: Deps): Promise<AnswerResult> {
  const split = prepareAnswer(text);
  const body = split.chunks.join('\n\n');

  // 1. References: from the reference list if there is one, otherwise the inline citations.
  const refs = await d.asker.ask({
    prompt: split.hasRefs ? refsPrompt(split.refs) : inlineRefsPrompt(body),
    schema: REFS_SCHEMA as unknown as Record<string, unknown>,
    parse: normaliseRefs,
  });
  const hasRefs = split.hasRefs || refs.length > 0;

  // 2. Claims, per chunk (chat answers are usually one chunk).
  const perChunk = Math.max(3, Math.ceil(d.maxClaims / Math.max(1, split.chunks.length)));
  const claimLists = await Promise.all(split.chunks.map((chunk, ci) => d.asker.ask({
    prompt: claimsPrompt('AI answer', chunk, ci, split.chunks.length, perChunk, refs, hasRefs),
    schema: CLAIMS_SCHEMA as unknown as Record<string, unknown>,
    parse: (o) => normaliseClaims(o, refs),
  })));
  const claims: DocClaim[] = claimLists.flat().slice(0, d.maxClaims).map((c, i) => ({ ...c, id: 'd' + (i + 1) }));

  // 3. PubMed check of every cited reference that PubMed could hold.
  const used = new Set(claims.flatMap((c) => c.refs || []));
  const srcs: Record<string, Citable> = {};
  refs.forEach((r) => { if (used.has(r.id)) srcs[r.id] = r; });
  const { checks: pubmedChecks, arts } = Object.keys(srcs).length
    ? await checkItems(srcs, d.pubmed)
    : { checks: {} as Record<string, SourceCheck>, arts: {} as Record<string, SlimArticle> };

  // PubMed is biomedical only: look for the rest in the DOI registries before calling anything "not found".
  const { checks, abstracts } = await recheckNotFound(refs, pubmedChecks, d.registry);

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
        name: 'AI answer', size: text.length, type: 'text/markdown', textHash: sha256(text), chars: text.length,
        bodyChars: split.bodyChars, analysedChars: split.analysedChars, truncated: split.truncated,
      },
      extract: { hasRefs, refs, claims },
    },
    runs,
    checks: [{ method: DOC_METHOD, source: 'pubmed+doi-registries', checkedAt: new Date().toISOString(), checks }],
  };
  return { analysis, score: scoreDocument(analysis), arts, refs };
}
