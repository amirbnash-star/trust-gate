/* Turns a Trust Ledger document score into a decision, a short score card for the user,
 * and revision instructions for Claude. */
import type { CiteVerdict, DocumentScore, ScoredDocClaim } from '@/core/score-document';
import type { RankedSource, Suggestion } from './credible';

/** Citation verdict labels, as Trust Ledger's UI words them. */
export const CITE_LABEL: Record<CiteVerdict, string> = {
  proper: 'Properly cited',
  partial: 'Cited and partly backed',
  miscited: "Source doesn't back it",
  not_found: 'Reference not found',
  broken: 'Citation not in reference list',
  unclear: "Cited but can't be checked",
  unchecked: "Cited but can't be checked",
  uncited: 'No citation',
};

export const LOW_CITES: CiteVerdict[] = ['not_found', 'broken', 'miscited'];

export function lowReasons(c: ScoredDocClaim): string[] {
  const why: string[] = [];
  if (c.tier === 'contested') why.push('reviewers contradicted it');
  else if (c.tier === 'thin') why.push('evidence is thin (lower bound of the 90% band is under 0.35)');
  if (LOW_CITES.includes(c.cite)) why.push(CITE_LABEL[c.cite].toLowerCase());
  return why;
}

export const isLow = (c: ScoredDocClaim) => lowReasons(c).length > 0;

export interface Summary {
  claims: number;
  low: ScoredDocClaim[];
  /** Mean of the claims' posterior means. */
  overall: number;
  weakest: ScoredDocClaim | null;
}

export function summarise(score: DocumentScore): Summary {
  const low = score.claims.filter(isLow);
  const overall = score.claims.length ? score.claims.reduce((s, c) => s + c.mean, 0) / score.claims.length : 0;
  const weakest = score.claims.reduce<ScoredDocClaim | null>((w, c) => (!w || c.lo < w.lo ? c : w), null);
  return { claims: score.claims.length, low, overall, weakest };
}

const pct = (x: number) => Math.round(x * 100);
const band = (c: ScoredDocClaim) => `${pct(c.mean)} (90% band ${pct(c.lo)}–${pct(c.hi)})`;

export function scoreCard(score: DocumentScore, s: Summary, ranked: RankedSource[]): string {
  const k = score.counts;
  const parts = [
    `Trust Gate: ${s.claims} claim${s.claims === 1 ? '' : 's'} scored by ${score.N} reviewer run${score.N === 1 ? '' : 's'}`,
    `strong ${k.strong} · moderate ${k.moderate} · thin ${k.thin} · contested ${k.contested}`,
    `overall ${pct(s.overall)}/100`,
  ];
  let card = parts.join(' | ');
  if (ranked.length) {
    const top = ranked.slice(0, 3).map((r) => `${r.label} [${r.type}, ${r.status}]`).join('; ');
    card += `\nMost credible sources cited: ${top}`;
  }
  return card;
}

function fmtSuggestion(x: Suggestion): string {
  const id = [x.doi ? 'doi:' + x.doi : '', 'PMID ' + x.pmid].filter(Boolean).join(', ');
  return `  - ${x.title} ${x.journal}${x.year ? ' ' + x.year : ''} [${x.type}] (${id})`;
}

export function revisionPrompt(
  s: Summary, ranked: RankedSource[], suggestions: Record<string, Suggestion[]>, attempt: number, max: number,
  wrongDoi: Record<string, string> = {},
): string {
  const lines: string[] = [];
  lines.push(`Trust Gate review (revision ${attempt} of ${max}). Your answer was scored with Trust Ledger's Bayesian method: sources were checked on PubMed and in DOI registries, claims by independent reviewer runs, and each claim's score is the mean of a Beta posterior out of 100. These claims scored as low value:`);
  lines.push('');
  for (const c of s.low) {
    lines.push(`- ${c.id}: "${c.statement}"`);
    lines.push(`  Score ${band(c)}, tier ${c.tier}, ${CITE_LABEL[c.cite]}. Why: ${lowReasons(c).join('; ')}.`);
    for (const { ref } of c.refs) {
      if (wrongDoi[ref.id]) lines.push(`  The DOI given for "${ref.title}" belongs to a different paper: "${wrongDoi[ref.id]}".`);
    }
    const sug = suggestions[c.id] || [];
    if (sug.length) {
      lines.push('  Stronger sources found on PubMed (systematic reviews and meta-analyses first):');
      sug.forEach((x) => lines.push(fmtSuggestion(x)));
    }
  }
  const good = ranked.filter((r) => r.status.startsWith('verified'));
  if (good.length) {
    lines.push('');
    lines.push('Sources you cited that were verified, most credible first: ' + good.map((r) => `${r.id} ${r.label} [${r.type}]`).join('; '));
  }
  lines.push('');
  lines.push('Rewrite the complete answer now, so it reads as one finished answer:');
  lines.push('- Drop each low-value claim, or state it with the uncertainty the evidence allows.');
  lines.push('- Replace any citation that was not found or does not back its claim. Use the verified sources above, and only one that actually backs the claim; do not invent or guess a citation.');
  lines.push('- Prefer systematic reviews and meta-analyses over single studies.');
  lines.push('- Keep the claims that scored well, and end with a reference list giving a DOI or PMID for each source.');
  lines.push('Do not mention this review in the answer.');
  return lines.join('\n');
}
