/* Prompts and normalisers for document mode, ported from Trust Ledger's prototype
 * (refsPrompt, claimsPrompt, reviewPrompt and their normalisers). The answer Claude wrote is treated as
 * the document. inlineRefsPrompt is new: chat answers often cite inline with no reference list. */
import { cleanDoi, normSupport, normType, normVerdict } from '@/core/normalise';
import type { SlimArticle } from '@/core/pubmed-match';
import type { DocClaim, DocRef, SourceCheck, Verdict } from '@/core/types';

const REF_TYPES = 'systematic-review | peer-reviewed | government | preprint | book | news | blog | other';
const REF_SHAPE =
  '{"references":[{"marker":"how the text cites it, such as [3] or 3. or Smith 2019","title":"title of the work","firstAuthor":"first author\'s surname only, or the organisation","year":2019,"venue":"journal, publisher or website","doi":"the DOI if one is written, otherwise empty","type":"' + REF_TYPES + '"}]}';

export function refsPrompt(refText: string): string {
  return 'Below is the reference list of a document. Split it into its entries, in order, and give each one a structured record.\n\n' +
    'Reply with JSON only, in exactly this shape:\n' + REF_SHAPE + '\n\n' +
    'Keep the entries in the order they appear, at most 150. Copy titles as written.\n\nReference list:\n<<<\n' + refText + '\n>>>';
}

export function inlineRefsPrompt(body: string): string {
  return 'Below is an answer written by an AI assistant. It cites sources inline (for example "(Smith et al., 2019)", a DOI or a PMID) instead of in a reference list. List every distinct source it cites, in order of first appearance, and give each one a structured record. Use only what the text says about each source; leave a field empty when the text does not give it. Do not add sources the text does not cite.\n\n' +
    'Reply with JSON only, in exactly this shape:\n' + REF_SHAPE + '\n\n' +
    'Use as "marker" the exact words the text uses to cite it. At most 40 entries.\n\nAnswer:\n<<<\n' + body + '\n>>>';
}

export const REFS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['references'],
  properties: {
    references: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['marker', 'title', 'firstAuthor', 'year', 'venue', 'doi', 'type'],
        properties: {
          marker: { type: 'string' }, title: { type: 'string' }, firstAuthor: { type: 'string' },
          year: { type: 'string' }, venue: { type: 'string' }, doi: { type: 'string' }, type: { type: 'string' },
        },
      },
    },
  },
} as const;

interface RawRef { marker?: unknown; title?: unknown; firstAuthor?: unknown; authors?: unknown; year?: unknown; venue?: unknown; doi?: unknown; type?: unknown }

export function normaliseRefs(out: unknown): DocRef[] {
  const raw = (out as { references?: unknown })?.references;
  const list: RawRef[] = Array.isArray(raw) ? raw : [];
  return list.filter((r) => r && (r.title || r.firstAuthor)).slice(0, 150).map((r, i) => {
    const y = parseInt(String(r.year), 10);
    return {
      id: 'R' + (i + 1), marker: String(r.marker || '').slice(0, 30), title: String(r.title || '').slice(0, 300),
      authors: String(r.firstAuthor || r.authors || '').slice(0, 80), year: Number.isFinite(y) ? y : '',
      venue: String(r.venue || '').slice(0, 160), doi: cleanDoi(r.doi).slice(0, 120), type: normType(r.type),
    };
  });
}

export function claimsPrompt(name: string, chunk: string, ci: number, nChunks: number, k: number, refs: DocRef[], hasRefs: boolean): string {
  const index = refs.length
    ? refs.map((r) => r.id + ' ' + r.marker + ' ' + r.authors + ' ' + r.year + ' — ' + r.title.slice(0, 90)).join('\n')
    : hasRefs ? 'The reference list could not be read.' : 'This document has no reference list.';
  return 'You are reading part ' + (ci + 1) + ' of ' + nChunks + ' of a document called "' + name + '". Find the factual claims in this part: statements that assert something about the world that could be checked, such as findings, numbers, causes and effects, or facts presented as established. Skip opinions, aims, descriptions of what the authors did, and sentences that only signpost.\n\n' +
    'Keep the ' + k + ' most important claims in this part, in the order they appear. For each give:\n' +
    '- "text": the claim rewritten so it stands on its own, under 35 words\n' +
    '- "quote": the exact words in the document it comes from, under 30 words\n' +
    '- "markers": the citation markers attached to that sentence, exactly as written, such as "[12]" or "(Smith et al., 2019)". Empty list if none.\n' +
    '- "refs": the ids from the reference index below that those markers point to. Empty list if there are no markers or a marker matches nothing.\n\n' +
    'Reply with JSON only, in exactly this shape:\n{"claims":[{"text":"","quote":"","markers":[],"refs":[]}]}\n\n' +
    'Reference index:\n' + index + '\n\nDocument part:\n<<<\n' + chunk + '\n>>>';
}

export const CLAIMS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['claims'],
  properties: {
    claims: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'quote', 'markers', 'refs'],
        properties: {
          text: { type: 'string' }, quote: { type: 'string' },
          markers: { type: 'array', items: { type: 'string' } }, refs: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
} as const;

interface RawClaim { text?: unknown; quote?: unknown; markers?: unknown; refs?: unknown }

export function normaliseClaims(out: unknown, refs: DocRef[]): DocClaim[] {
  const known = new Set(refs.map((r) => r.id));
  const raw = (out as { claims?: unknown })?.claims;
  const list: RawClaim[] = Array.isArray(raw) ? raw : [];
  return list.filter((c) => c && c.text).map((c) => ({
    id: '',
    text: String(c.text).slice(0, 400),
    quote: String(c.quote || '').slice(0, 300),
    markers: (Array.isArray(c.markers) ? c.markers : []).map(String).filter(Boolean).slice(0, 6).map((m: string) => m.slice(0, 60)),
    refs: (Array.isArray(c.refs) ? c.refs : []).map(String).filter((id: string, i: number, a: string[]) => known.has(id) && a.indexOf(id) === i).slice(0, 6),
  }));
}

export function reviewPrompt(
  refs: DocRef[], checks: Record<string, SourceCheck>, group: DocClaim[], i: number, n: number, nonce: string,
  arts: Record<string, SlimArticle>, abstracts: Record<string, string> = {},
): string {
  const refsById: Record<string, DocRef> = {};
  refs.forEach((r) => { refsById[r.id] = r; });
  const used: string[] = [];
  group.forEach((c) => (c.refs || []).forEach((id) => { if (!used.includes(id)) used.push(id); }));
  const srcLines = used.map((id) => {
    const r = refsById[id]!, k = checks[id];
    let line = id + ': ' + r.authors + ' ' + r.year + '. "' + r.title + '". ' + r.venue + '.';
    if (k && k.status === 'verified') {
      const abstract = k.pmid ? arts[k.pmid]?.abstract : abstracts[id];
      line += (k.pmid ? ' Found on PubMed.' : ' Found in a DOI registry.') + (abstract ? ' Abstract: ' + abstract.slice(0, 800) : ' No abstract available.');
    } else if (k && k.status === 'not_found') line += ' NOT found on PubMed, Crossref or DataCite: it may not exist or may be cited wrongly.';
    else line += ' Could not be checked, which does not mean it is wrong: judge from the title and what you know.';
    return line;
  });
  const claimLines = group.map((c) => {
    const refsOf = c.refs || [], markers = c.markers || [];
    return c.id + ': ' + c.text + (refsOf.length ? ' [cites ' + refsOf.join(', ') + ']'
      : markers.length ? ' [cites "' + markers.join('", "') + '", which matches nothing in the reference list]' : ' [cites nothing]');
  });
  return 'You are reviewer ' + i + ' of ' + n + ', checking claims from a document on your own (batch ' + nonce + '). Use your own knowledge and the source details given, and judge each claim on its merits rather than on how confidently the document states it.\n\n' +
    'For each claim decide:\n' +
    '- "verdict": is the claim accurate, judged against the wider evidence you know? One of "supported", "partly", "contradicted", "unsure".\n' +
    '- "source": if the claim cites sources, do they back this specific claim? Use the abstracts where given. One of "yes", "partly", "no", "unclear". Use "none" when the claim cites nothing.\n\n' +
    'Sources cited by these claims:\n' + (srcLines.length ? srcLines.join('\n') : 'None.') + '\n\n' +
    'Claims:\n' + claimLines.join('\n') + '\n\n' +
    'Reply with JSON only, in exactly this shape:\n{"verdicts":[{"id":"d1","verdict":"supported","source":"yes"}]}\nInclude every claim id exactly once.';
}

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'verdict', 'source'],
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: ['supported', 'partly', 'contradicted', 'unsure'] },
          // "none" instead of null keeps the schema simple for structured outputs; normSupport maps it to null.
          source: { type: 'string', enum: ['yes', 'partly', 'no', 'unclear', 'none'] },
        },
      },
    },
  },
} as const;

export function normaliseVerdicts(out: unknown, group: DocClaim[]): Verdict[] {
  const ids = new Set(group.map((c) => c.id));
  const seen = new Set<string>();
  const raw = (out as { verdicts?: unknown })?.verdicts;
  const list: { id?: unknown; verdict?: unknown; source?: unknown }[] = Array.isArray(raw) ? raw : [];
  return list
    .filter((v) => v && ids.has(String(v.id)) && !seen.has(String(v.id)) && (seen.add(String(v.id)), true))
    .map((v) => ({ id: String(v.id), verdict: normVerdict(v.verdict), source: normSupport(v.source) }));
}
