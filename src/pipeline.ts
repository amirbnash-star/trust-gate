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
import { recheckNotFound, type RegistryClient } from './registry';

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
    /** When to stop waiting for claims and reviewers (epoch ms), so there is time left to save the report. */
    reviewsUntil: number;
  };
}

/** References kept from one file. */
export const MAX_FILE_REFS = 150;

export interface AnswerResult {
  analysis: DocumentAnalysis;
  score: DocumentScore;
  arts: Record<string, SlimArticle>;
  refs: DocRef[];
  /** Files only: why some or all claims are missing from the score. The references are still complete. */
  claimsGap?: string;
}

const BATCH = 20;

/** The task's result, or an "out of time" error once `until` (epoch ms) has passed. */
async function before<T>(until: number, task: () => Promise<T>): Promise<T> {
  const left = until - Date.now();
  if (left <= 0) throw new Error('out of time');
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([task(), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('out of time')), left); })]);
  } finally {
    clearTimeout(timer);
  }
}

const isFailed = (x: PromiseSettledResult<unknown>): x is PromiseRejectedResult => x.status === 'rejected';
const why = (x: PromiseRejectedResult) => (x.reason instanceof Error ? x.reason.message : String(x.reason)).replace(/\s+/g, ' ').trim().slice(0, 160);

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

  // For a file, trouble with the claims must not lose the reference results: note it and carry on.
  let claimsGap = '';
  const inTime = <T>(task: () => Promise<T>) => (file ? before(file.reviewsUntil, task) : task());

  // 2. Claims, per chunk (chat answers are usually one chunk).
  const perChunk = Math.max(3, Math.ceil(d.maxClaims / Math.max(1, split.chunks.length)));
  const claimParts = await Promise.allSettled((file?.refsOnly ? [] : split.chunks).map((chunk, ci) => inTime(() => d.asker.ask({
    prompt: claimsPrompt(docName, chunk, ci, split.chunks.length, perChunk, refs, hasRefs),
    schema: CLAIMS_SCHEMA as unknown as Record<string, unknown>,
    parse: (o) => normaliseClaims(o, refs),
  }))));
  const unread = claimParts.filter(isFailed);
  if (unread.length) {
    if (!file) throw unread[0]!.reason;
    claimsGap = unread.length === claimParts.length
      ? `No claims were reviewed: they could not be read from the text (${why(unread[0]!)}). Run the check again to review them.`
      : `Claims from ${unread.length} of ${claimParts.length} parts of the text could not be read (${why(unread[0]!)}). Run the check again to include them.`;
  }
  const claimLists = claimParts.flatMap((x) => (x.status === 'fulfilled' ? [x.value] : []));
  let claims: DocClaim[] = claimLists.flat().slice(0, d.maxClaims).map((c, i) => ({ ...c, id: 'd' + (i + 1) }));

  // 3. PubMed check of every cited reference that PubMed could hold.
  const used = new Set(claims.flatMap((c) => c.refs || []));
  const srcs: Record<string, Citable> = {};
  refs.forEach((r) => { if (file || used.has(r.id)) srcs[r.id] = r; });
  const { checks: pubmedChecks, arts } = Object.keys(srcs).length
    ? await checkItems(srcs, d.pubmed)
    : { checks: {} as Record<string, SourceCheck>, arts: {} as Record<string, SlimArticle> };

  // PubMed is biomedical only: look for the rest in the DOI registries before calling anything "not found".
  const { checks, abstracts } = await (file
    ? recheckNotFound(refs, pubmedChecks, d.registry, file.lookupsUntil - Date.now(), true)
    : recheckNotFound(refs, pubmedChecks, d.registry));

  // 4. N independent review runs, each in batches of 20 claims.
  const groups: DocClaim[][] = [];
  for (let i = 0; i < claims.length; i += BATCH) groups.push(claims.slice(i, i + BATCH));
  const runs: DocRun[] = [];
  const results = await Promise.allSettled(
    Array.from({ length: d.runs }, async (_, r) => {
      const verdicts = (await inTime(() => Promise.all(groups.map((g) => d.asker.ask({
        prompt: reviewPrompt(refs, checks, g, r + 1, d.runs, randomUUID().slice(0, 8), arts, abstracts),
        schema: REVIEW_SCHEMA as unknown as Record<string, unknown>,
        parse: (o) => normaliseVerdicts(o, g),
      }))))).flat();
      return { i: r + 1, model: 'trust-gate', verdicts };
    }),
  );
  results.forEach((x) => { if (x.status === 'fulfilled' && x.value.verdicts.length) runs.push(x.value); });
  if (claims.length && !runs.length) {
    if (!file) throw new Error('No review run finished.');
    const failed = results.find(isFailed);
    claimsGap = `No claims were reviewed: no reviewer run finished${failed ? ` (${why(failed)})` : ''}. Run the check again to review them.`;
    claims = []; // a score without a single review would only be the starting guess
  }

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
  return { analysis, score: scoreDocument(analysis), arts, refs, ...(claimsGap ? { claimsGap } : {}) };
}
