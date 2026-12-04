/* Document scoring (method doc-v1). Must match scoreDocument in reference/trust-ledger-core.js exactly. */
import { betaQuantile } from './beta';
import { normSupport, normType, normVerdict, sum, type ReviewVerdict, type SourceSupport } from './normalise';
import { NOT_FOUND_PENALTY, checkMultiplier, weightOf } from './score-constants';
import { latestChecks, tierOf } from './score-question';
import type { DocRef, DocumentAnalysis, SourceCheck, SourceType, Tier } from './types';

export const VERDICT: Record<ReviewVerdict, [number, number]> = {
  supported: [1, 0], partly: [0.5, 0.5], contradicted: [0, 1], unsure: [0.25, 0.25],
};
const SUPPORT: Record<string, number> = { yes: 1, partly: 0.5, no: 0 };

/** Citation verdicts. Labels live in the UI: proper = Properly cited, partial = Cited and partly backed,
 * miscited = Source doesn't back it, not_found = Reference not found, broken = Citation not in reference list,
 * unclear / unchecked = Cited but can't be checked, uncited = No citation. */
export type CiteVerdict = 'uncited' | 'broken' | 'not_found' | 'unclear' | 'proper' | 'partial' | 'miscited' | 'unchecked';

export interface DocVote {
  i: number;
  verdict: ReviewVerdict;
  missing: boolean;
  source: SourceSupport | null;
}

export interface RefInfo {
  ref: DocRef;
  check: SourceCheck | null;
  type: SourceType;
  quotedType: SourceType;
  weight: number;
}

export interface ScoredDocClaim {
  id: string;
  statement: string;
  quote: string;
  markers: string[];
  refs: RefInfo[];
  votes: DocVote[];
  share: number | null;
  runFor: number;
  runAgainst: number;
  sup: number;
  con: number;
  pen: number;
  alpha: number;
  beta: number;
  mean: number;
  lo: number;
  hi: number;
  tier: Tier;
  cite: CiteVerdict;
  against: number;
  k: number;
}

export interface DocumentScore {
  N: number;
  claims: ScoredDocClaim[];
  counts: Record<Tier, number>;
  cites: Partial<Record<CiteVerdict, number>>;
  agreement: number;
}

export function scoreDocument(an: DocumentAnalysis): DocumentScore {
  const ex = an.doc.extract;
  const refsById: Record<string, DocRef> = {};
  const checks = latestChecks(an) || {};
  const runs = an.runs || [];
  const N = runs.length;
  ex.refs.forEach((r) => { refsById[r.id] = r; });

  const claims: ScoredDocClaim[] = ex.claims.map((c) => {
    const votes: DocVote[] = runs.map((r) => {
      const v = (r.verdicts || []).filter((x) => x.id === c.id)[0];
      return { i: r.i, verdict: v ? normVerdict(v.verdict) : 'unsure', missing: !v, source: v ? normSupport(v.source) : null };
    });
    let a = 1, b = 1;
    votes.forEach((v) => { const w = VERDICT[v.verdict]; a += w[0]; b += w[1]; });
    const runFor = a - 1, runAgainst = b - 1;
    const markers = c.markers || [];
    const refs = (c.refs || []).map((id) => refsById[id]).filter((r): r is DocRef => !!r);
    const sVotes = votes.filter((v) => v.source && SUPPORT[v.source] != null);
    const share = sVotes.length ? sum(sVotes.map((v) => SUPPORT[v.source!]!)) / sVotes.length : null;
    let pen = 0;
    const refInfo: RefInfo[] = refs.map((r) => {
      const chk = checks[r.id] || null;
      const type = chk && chk.status === 'verified' && chk.type ? chk.type : normType(r.type);
      const mult = checkMultiplier(chk);
      if (chk && chk.status === 'not_found') pen += NOT_FOUND_PENALTY;
      return { ref: r, check: chk, type, quotedType: normType(r.type), weight: weightOf(type) * mult };
    });
    const broken = markers.length > 0 && refs.length === 0;
    if (broken && ex.hasRefs) pen += NOT_FOUND_PENALTY;
    const bestW = refInfo.reduce((m, x) => Math.max(m, x.weight), 0);
    const sup = share != null ? bestW * share : 0;
    const con = share != null ? bestW * (1 - share) * 0.5 : 0;
    const alpha = a + sup, beta = b + con + pen;
    const mean = alpha / (alpha + beta);
    const lo = betaQuantile(0.05, alpha, beta), hi = betaQuantile(0.95, alpha, beta);
    const against = votes.filter((v) => v.verdict === 'contradicted').length;
    const tier = tierOf(against > 0, mean, lo);
    const anyVerified = refInfo.some((x) => x.check && x.check.status === 'verified');
    const allNotFound = refInfo.length > 0 && refInfo.every((x) => x.check && x.check.status === 'not_found');
    const cite: CiteVerdict =
      !markers.length && !refs.length ? 'uncited'
      : broken ? 'broken'
      : allNotFound ? 'not_found'
      : anyVerified ? (share == null ? 'unclear' : share >= 0.6 ? 'proper' : share >= 0.35 ? 'partial' : 'miscited')
      : share != null && share < 0.35 ? 'miscited' : 'unchecked';
    return {
      id: c.id, statement: c.text, quote: c.quote || '', markers, refs: refInfo, votes, share,
      runFor, runAgainst, sup, con, pen, alpha, beta, mean, lo, hi, tier, cite, against,
      k: votes.filter((v) => v.verdict === 'supported').length,
    };
  });

  const counts: Record<Tier, number> = { strong: 0, moderate: 0, thin: 0, contested: 0 };
  const cites: Partial<Record<CiteVerdict, number>> = {};
  claims.forEach((x) => { counts[x.tier]++; cites[x.cite] = (cites[x.cite] || 0) + 1; });
  const agreement =
    N && claims.length
      ? sum(
          claims.map((x) => {
            const tally: Record<string, number> = {};
            x.votes.forEach((v) => { tally[v.verdict] = (tally[v.verdict] || 0) + 1; });
            return Math.max(...Object.keys(tally).map((k) => tally[k]!)) / N;
          }),
        ) / claims.length
      : 0;
  return { N, claims, counts, cites, agreement };
}
