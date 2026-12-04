import type { SourceCheck, SourceType } from './types';

export const METHOD = 'trust-v2';
export const DOC_METHOD = 'doc-v1';

export const SOURCE_WEIGHT: Record<SourceType, number> = {
  'systematic-review': 0.95,
  'peer-reviewed': 0.85,
  government: 0.8,
  book: 0.65,
  preprint: 0.55,
  news: 0.4,
  other: 0.3,
  blog: 0.25,
};
/** A source nobody has checked counts at half weight. */
export const UNVERIFIED = 0.5;
/** Found on PubMed, but the title Claude quoted differs from the real one. */
export const CLOSE_MATCH = 0.8;
/** A citation that can't be found counts a quarter vote against the claim. */
export const NOT_FOUND_PENALTY = 0.25;
/** A run that simply doesn't mention a claim counts as half a vote against it. */
export const SILENT_WEIGHT = 0.5;
export const TIERS = { strong: 0.6, moderate: 0.35 } as const;

export const weightOf = (type: string): number => SOURCE_WEIGHT[type as SourceType] || 0.3;

/** Check multiplier: exact ×1, close ×0.8, not found ×0, unchecked or not checkable ×0.5. */
export function checkMultiplier(chk: SourceCheck | null): number {
  if (!chk) return UNVERIFIED;
  if (chk.status === 'verified') return chk.match === 'exact' ? 1 : CLOSE_MATCH;
  if (chk.status === 'not_found') return 0;
  return UNVERIFIED;
}
