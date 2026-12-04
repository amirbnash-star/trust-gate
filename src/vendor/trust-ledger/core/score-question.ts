/* Question scoring (method trust-v2). Must match scoreAnalysis in reference/trust-ledger-core.js exactly. */
import { betaQuantile } from './beta';
import { normStance, normTitle, normType, sum } from './normalise';
import {
  NOT_FOUND_PENALTY, SILENT_WEIGHT, TIERS, checkMultiplier, weightOf,
} from './score-constants';
import type { CheckRecord, QuestionAnalysis, SourceCheck, SourceType, Stance, Tier } from './types';

export interface ScoredSource {
  key: string;
  title: string;
  authors: string;
  year: number | string;
  venue: string;
  type: SourceType;
  quotedType: SourceType;
  stance: Stance;
  recurrence: number;
  weight: number;
  mult: number;
  penalty: number;
  check: SourceCheck | null;
}

export interface ScoredClaim {
  id: string;
  statement: string;
  members: string[];
  conflictsWith: string[];
  inRuns: number[];
  conflictRuns: number[];
  k: number;
  c: number;
  silent: number;
  sources: ScoredSource[];
  sup: number;
  con: number;
  pen: number;
  alpha: number;
  beta: number;
  mean: number;
  lo: number;
  hi: number;
  tier: Tier;
}

export interface SourceCredit {
  key: string;
  title: string;
  authors: string;
  year: number | string;
  venue: string;
  type: SourceType;
  credit: number;
  claims: number;
  share: number;
}

export interface RunReliability {
  i: number;
  model?: string;
  n: number;
  reliability: number;
  unique: number;
}

export interface QuestionScore {
  N: number;
  claims: ScoredClaim[];
  agreement: number;
  sourceCredit: SourceCredit[];
  runReliability: RunReliability[];
  counts: Record<Tier, number>;
}

export function latestChecks(an: { checks?: CheckRecord[] }): Record<string, SourceCheck> | null {
  return an.checks && an.checks.length ? an.checks[an.checks.length - 1]!.checks || {} : null;
}

export function tierOf(contested: boolean, mean: number, lo: number): Tier {
  return contested && mean < 0.6 ? 'contested' : lo >= TIERS.strong ? 'strong' : lo >= TIERS.moderate ? 'moderate' : 'thin';
}

const numKeys = (o: Record<string, true>) => Object.keys(o).map(Number).sort((a, b) => a - b);

export function scoreAnalysis(an: QuestionAnalysis): QuestionScore {
  const runs = an.runs, N = runs.length;
  const checks = latestChecks(an);
  const claimById: Record<string, QuestionAnalysis['runs'][number]['claims'][number]> = {};
  const runOf: Record<string, number> = {};
  const srcRuns: Record<string, Record<string, true>> = {};
  runs.forEach((r) => {
    r.claims.forEach((c) => {
      claimById[c.id] = c;
      runOf[c.id] = r.i;
      (c.sources || []).forEach((s) => {
        const k = normTitle(s.title);
        if (!k) return;
        (srcRuns[k] = srcRuns[k] || {})[r.i] = true;
      });
    });
  });
  const clusterRuns: Record<string, Record<string, true>> = {};
  an.consensus.clusters.forEach((cl) => {
    const set: Record<string, true> = {};
    cl.members.forEach((m) => {
      if (runOf[m] != null) set[runOf[m]!] = true;
    });
    clusterRuns[cl.id] = set;
  });

  const claims: ScoredClaim[] = an.consensus.clusters.map((cl) => {
    const inSet = clusterRuns[cl.id]!;
    const inRuns = numKeys(inSet);
    const k = inRuns.length;
    const conflictSet: Record<string, true> = {};
    (cl.conflictsWith || []).forEach((oid) => {
      Object.keys(clusterRuns[oid] || {}).forEach((ri) => {
        if (!inSet[ri]) conflictSet[ri] = true;
      });
    });
    const conflictRuns = numKeys(conflictSet);
    const c = conflictRuns.length;
    const silent = Math.max(0, N - k - c);

    interface Acc {
      key: string; title: string; authors: string; year: number | string; venue: string; type: SourceType;
      votes: Record<Stance, number>;
    }
    const srcMap: Record<string, Acc> = {};
    cl.members.forEach((m) => {
      const cc = claimById[m];
      if (!cc) return;
      (cc.sources || []).forEach((s) => {
        const key = normTitle(s.title);
        if (!key) return;
        const e = srcMap[key] || (srcMap[key] = {
          key, title: s.title, authors: s.authors || '', year: s.year || '', venue: s.venue || '',
          type: normType(s.type), votes: { supports: 0, contradicts: 0, mentions: 0 },
        });
        e.votes[normStance(s.stance)]++;
      });
    });
    const sources: ScoredSource[] = Object.keys(srcMap)
      .map((key) => {
        const s = srcMap[key]!;
        const stance: Stance =
          s.votes.contradicts > s.votes.supports ? 'contradicts' : s.votes.supports > 0 ? 'supports' : 'mentions';
        const recurrence = Object.keys(srcRuns[key] || {}).length || 1;
        const rec = Math.min(1 + 0.25 * (recurrence - 1), 2);
        const chk = checks ? checks[key] || null : null;
        const type = chk && chk.status === 'verified' && chk.type ? chk.type : s.type;
        const mult = checkMultiplier(chk);
        const weight = stance === 'mentions' ? 0 : weightOf(type) * rec * mult;
        const penalty = chk && chk.status === 'not_found' ? NOT_FOUND_PENALTY : 0;
        return {
          key, title: s.title, authors: s.authors, year: s.year, venue: s.venue, type, quotedType: s.type,
          stance, recurrence, weight, mult, penalty, check: chk,
        };
      })
      .sort((a, b) => b.weight - a.weight);

    const sup = sum(sources.filter((s) => s.stance === 'supports').map((s) => s.weight));
    const con = sum(sources.filter((s) => s.stance === 'contradicts').map((s) => s.weight));
    const alpha = 1 + k + sup;
    const pen = sum(sources.map((s) => s.penalty));
    const beta = 1 + SILENT_WEIGHT * silent + c + con + pen;
    const mean = alpha / (alpha + beta);
    const lo = betaQuantile(0.05, alpha, beta), hi = betaQuantile(0.95, alpha, beta);
    const tier = tierOf(c > 0, mean, lo);
    return {
      id: cl.id, statement: cl.statement, members: cl.members, conflictsWith: cl.conflictsWith || [],
      inRuns, conflictRuns, k, c, silent, sources, sup, con, pen, alpha, beta, mean, lo, hi, tier,
    };
  });
  claims.sort((a, b) => b.mean - a.mean);

  const consensus = claims.filter((x) => x.k * 2 >= N).map((x) => x.id);
  const agreement =
    N && consensus.length
      ? sum(
          runs.map((r) => {
            const mine = claims.filter((x) => x.inRuns.indexOf(r.i) >= 0).map((x) => x.id);
            const inter = mine.filter((id) => consensus.indexOf(id) >= 0).length;
            const uni = mine.length + consensus.length - inter;
            return uni ? inter / uni : 0;
          }),
        ) / N
      : 0;

  const credit: Record<string, Omit<SourceCredit, 'share'> & { share?: number }> = {};
  claims.forEach((cl) => {
    const supp = cl.sources.filter((s) => s.stance === 'supports' && s.weight > 0);
    const tot = sum(supp.map((s) => s.weight));
    supp.forEach((s) => {
      const e = credit[s.key] || (credit[s.key] = {
        key: s.key, title: s.title, authors: s.authors, year: s.year, venue: s.venue, type: s.type, credit: 0, claims: 0,
      });
      e.credit += (cl.mean * s.weight) / tot;
      e.claims++;
    });
  });
  const sourceCredit = Object.keys(credit).map((k) => credit[k]!) as SourceCredit[];
  const totalCredit = sum(sourceCredit.map((s) => s.credit));
  sourceCredit.forEach((s) => { s.share = totalCredit ? s.credit / totalCredit : 0; });
  sourceCredit.sort((a, b) => b.credit - a.credit);

  const runReliability: RunReliability[] = runs.map((r) => {
    const mine = claims.filter((x) => x.inRuns.indexOf(r.i) >= 0);
    return {
      i: r.i, model: r.model, n: mine.length,
      reliability: mine.length ? sum(mine.map((x) => x.mean)) / mine.length : 0,
      unique: mine.filter((x) => x.k === 1).length,
    };
  });

  const counts: Record<Tier, number> = { strong: 0, moderate: 0, thin: 0, contested: 0 };
  claims.forEach((x) => { counts[x.tier]++; });
  return { N, claims, agreement, sourceCredit, runReliability, counts };
}
