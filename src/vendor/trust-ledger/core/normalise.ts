/* Small normalisers shared by scoring, matching and the pipelines. Order of checks matters (see tests). */
import type { SourceType, Stance } from './types';

export function normType(t: unknown): SourceType {
  const s = String(t || '').toLowerCase();
  // Systematic first, then peer-reviewed: "peer-reviewed" contains "review" and must not become a systematic review.
  if (/system|meta-?anal/.test(s)) return 'systematic-review';
  if (/peer|journal|trial|rct|cohort|study|review/.test(s)) return 'peer-reviewed';
  if (/gov|guideline|agency|official|nhs|nice|who|cdc/.test(s)) return 'government';
  if (/preprint|arxiv|medrxiv|biorxiv/.test(s)) return 'preprint';
  if (/book/.test(s)) return 'book';
  if (/news|press/.test(s)) return 'news';
  if (/blog/.test(s)) return 'blog';
  return 'other';
}

export function normStance(s: unknown): Stance {
  const v = String(s || '').toLowerCase();
  if (/contra|refut|against|oppos|disput/.test(v)) return 'contradicts';
  if (/support|confirm/.test(v)) return 'supports';
  return 'mentions';
}

export const normTitle = (t: unknown) =>
  String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 90);

export const normQ = (q: unknown) => String(q || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export type ReviewVerdict = 'supported' | 'partly' | 'contradicted' | 'unsure';
export type SourceSupport = 'yes' | 'partly' | 'no' | 'unclear';

export function normVerdict(v: unknown): ReviewVerdict {
  const s = String(v || '').toLowerCase();
  if (/contra|false|wrong|incorrect|refut|unsupported/.test(s)) return 'contradicted';
  if (/part|mixed/.test(s)) return 'partly';
  if (/support|true|correct|accurate/.test(s)) return 'supported';
  return 'unsure';
}

export function normSupport(v: unknown): SourceSupport | null {
  if (v == null) return null;
  const s = String(v).toLowerCase().trim();
  if (!s || s === 'null' || s === 'none' || s === 'n/a') return null;
  if (/part/.test(s)) return 'partly';
  if (/^(no|not|doesn|does not|contra)/.test(s)) return 'no';
  if (/^(yes|support|back)/.test(s)) return 'yes';
  return 'unclear';
}

export function cleanDoi(d: unknown): string {
  return String(d || '')
    .trim()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .replace(/[.,;]+$/, '');
}

export const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
export const r3 = (x: number) => Math.round(x * 1000) / 1000;
