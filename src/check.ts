/* Checks a whole file (a draft paper, or a bibliography) and saves a Markdown report next to it.
 * Nothing is written to the decision log: a draft's claims stay in the report. */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { cleanDoi } from '@/core/normalise';
import { titleSim, titleTokens } from '@/core/pubmed-match';
import type { DocRef, SourceCheck } from '@/core/types';
import type { ScoredDocClaim } from '@/core/score-document';
import type { Config } from './config';
import { CITE_LABEL, LOW_CITES } from './gate';
import { analyseAnswer, MAX_FILE_REFS, type AnswerResult } from './pipeline';
import type { Services } from './main';
import type { Notice, RegistryClient } from './registry';
import { mapLimit } from '@/server/util/limit';

const READABLE = ['.md', '.markdown', '.txt', '.bib', '.tex'];
const MAX_BYTES = 2_000_000;
/** More than a chat answer's 12: a paper makes more claims. */
const MIN_CLAIMS = 30;
const LOOKUP_MS = 400_000;
/** Claims and reviews get until this long after the start, and retraction lookups until NOTICES_END_MS. A lookup
 * already under way can overrun by a minute, which still fits the 570 s the whole check may take (main.ts). */
const REVIEW_MS = 450_000;
const NOTICES_END_MS = 500_000;
const TITLE = '# Citation report: ';
/** Time allowed for the retraction lookups, after the references are found. About 35 s for 150 references. */
const NOTICE_MS = 90_000;

export type RefStatus = 'found' | 'differs' | 'not_found' | 'unchecked';

/** What the report says about one reference. "differs" is a real record under a clearly different title:
 * often a real DOI attached to a made-up paper. */
export function refStatus(r: DocRef, c: SourceCheck | undefined): RefStatus {
  if (c?.status === 'not_found') return 'not_found';
  if (c?.status !== 'verified') return 'unchecked';
  const known = Object.keys(titleTokens(r.title)).length && Object.keys(titleTokens(c.title)).length;
  return known && titleSim(r.title, c.title).overlap < 0.6 ? 'differs' : 'found';
}

/** A lookup that broke down, as opposed to one that came back empty: worth another try. */
const lookupFailed = (c: SourceCheck | undefined) => !c || c.status === 'error';

export interface NoticeCheck {
  /** Retraction notices and the like, by reference id. Only references that have one are listed. */
  byRef: Record<string, Notice[]>;
  /** Found references with a DOI whose notices could not be fetched. */
  failed: number;
}

const doiOf = (r: DocRef, c: SourceCheck | undefined) => (c?.status === 'verified' && (cleanDoi(c.doi) || cleanDoi(r.doi))) || '';

/** Asks Crossref, which carries the Retraction Watch database, whether any found reference with a DOI has been
 * retracted, withdrawn or given an expression of concern. A lookup that fails or runs out of time is counted. */
export async function findNotices(refs: DocRef[], checks: Record<string, SourceCheck>, reg: RegistryClient, budgetMs = NOTICE_MS): Promise<NoticeCheck> {
  const until = Date.now() + budgetMs, out: NoticeCheck = { byRef: {}, failed: 0 };
  await mapLimit(refs.filter((r) => doiOf(r, checks[r.id])), 3, async (r) => {
    try {
      if (Date.now() >= until) throw new Error('out of time');
      const rec = await reg.byDoi(doiOf(r, checks[r.id]));
      if (rec?.notices?.length) out.byRef[r.id] = rec.notices;
    } catch {
      out.failed++;
    }
  });
  return out;
}

const NOTICE_LABEL: Record<Notice['kind'], string> = {
  retraction: 'Retracted', withdrawal: 'Withdrawn', removal: 'Removed', expression_of_concern: 'Expression of concern',
};
const noticeText = (ns: Notice[]) => ns.map((n) => `${NOTICE_LABEL[n.kind]}${n.year ? ' ' + n.year : ''}${n.doi ? ` <https://doi.org/${encodeURI(cleanDoi(n.doi))}>` : ''}`).join('; ');

const needsAttention = (c: ScoredDocClaim) => c.tier === 'contested' || LOW_CITES.includes(c.cite);

/** Text from the draft or a registry, made safe to place in a Markdown line or table cell. */
const md = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>|]/g, '\\$&');
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const refName = (r: DocRef) => [[r.authors, r.year].filter(Boolean).join(' '), r.title && `"${r.title}"`].filter(Boolean).join(', ');

function link(c: SourceCheck | undefined): string {
  if (c?.status !== 'verified') return '';
  const doi = cleanDoi(c.doi);
  if (doi) return `<https://doi.org/${encodeURI(doi)}>`;
  return c.pmid ? `<https://pubmed.ncbi.nlm.nih.gov/${c.pmid}/>` : '';
}

export function buildReport(name: string, res: AnswerResult, runsWanted: number, notices: NoticeCheck = { byRef: {}, failed: 0 }, now = new Date()): { report: string; summary: string } {
  const { refs, score, analysis } = res;
  const checks = analysis.checks?.[0]?.checks ?? {};
  const file = analysis.doc.file;
  const rows = refs.map((r) => ({ r, c: checks[r.id], s: refStatus(r, checks[r.id]) }));
  const of = (s: RefStatus) => rows.filter((x) => x.s === s);
  const bad = score.claims.filter(needsAttention);
  const failed = rows.filter((x) => lookupFailed(x.c)).length;
  const flagged = rows.filter((x) => notices.byRef[x.r.id]);
  const label: Record<RefStatus, string> = { found: 'Found', differs: 'Different title', not_found: 'Not found', unchecked: 'Not listed' };

  const reviewed = score.claims.length ? `${many(score.claims.length, 'claim')} reviewed: ${bad.length} to look at.` : '';
  // Can quote an error message, so it is escaped below.
  const claimsLine = [reviewed, res.claimsGap].filter(Boolean).join(' ') || 'No claims were reviewed.';
  const counts = [
    `${many(refs.length, 'reference')}: ${of('found').length} found, ${of('not_found').length} not found, ${of('differs').length} found under a different title, ${of('unchecked').length} could not be checked.`,
    ...(failed ? [`${many(failed, 'lookup')} failed or ran out of time. Run the check again later to complete them.`] : []),
    `${flagged.length} retracted, withdrawn or under an expression of concern.`
      + (notices.failed ? ` ${many(notices.failed, 'reference')} could not be checked for retractions; run the check again later.` : ''),
    claimsLine,
  ];
  const out = [TITLE + md(name), '', `Checked ${now.toISOString().slice(0, 10)} by [Trust Gate](https://github.com/amirbnash-star/trust-gate).`, '', ...counts.map((x) => '- ' + (x === claimsLine ? md(x) : x)), ''];

  out.push('## Look at these first', '');
  if (!of('not_found').length && !of('differs').length && !flagged.length && !bad.length) {
    out.push(!res.claimsGap ? 'Nothing was flagged.' : `Nothing was flagged in the references${score.claims.length ? ' or the claims that were reviewed' : ''}. ${score.claims.length ? 'Some claims' : 'The claims'} were not checked.`, '');
  }
  if (flagged.length) {
    out.push('**References that were retracted, withdrawn or given an expression of concern.** Read the notice. If you still cite the paper, say so in the text.', '');
    flagged.forEach(({ r }) => out.push(`- ${md(r.marker)} ${md(refName(r))}. ${noticeText(notices.byRef[r.id]!)}`));
    out.push('');
  }
  if (of('not_found').length) {
    out.push('**References not found in PubMed, Crossref or DataCite.** Open the source yourself before you keep it: some real papers are in none of the three.', '');
    of('not_found').forEach(({ r }) => out.push(`- ${md(r.marker)} ${md(refName(r))}`));
    out.push('');
  }
  if (of('differs').length) {
    out.push('**References whose record has a different title.** The DOI or the title may be wrong, or the paper may not exist.', '');
    of('differs').forEach(({ r, c }) => out.push(`- ${md(r.marker)} ${md(refName(r))}. The record says: "${md(c?.status === 'verified' ? c.title : '')}" ${link(c)}`));
    out.push('');
  }
  if (bad.length) {
    out.push('**Claims to look at.**', '');
    bad.forEach((c) => {
      const why = [LOW_CITES.includes(c.cite) ? CITE_LABEL[c.cite] : '', c.tier === 'contested' ? `${c.against} of ${many(c.votes.length, 'reviewer')} contradicted it` : ''].filter(Boolean).join('; ');
      out.push(`- ${md(c.quote || c.statement)} (${why}${c.refs.length ? '; cites ' + c.refs.map((x) => md(x.ref.marker || x.ref.id)).join(', ') : ''})`);
    });
    out.push('');
  }

  if (rows.length) {
    out.push('## All references', '', '| | Reference | Result | Record |', '|---|---|---|---|');
    rows.forEach(({ r, c, s }) => out.push(`| ${md(r.marker)} | ${md(refName(r))} | ${lookupFailed(c) ? 'Lookup failed' : label[s]}${notices.byRef[r.id] ? ', ' + notices.byRef[r.id]!.map((n) => NOTICE_LABEL[n.kind].toLowerCase()).join(', ') : ''} | ${link(c)} |`));
    out.push('');
  }
  if (score.claims.length) {
    out.push('## Claims reviewed', '', 'Scores are out of 100, with a 90% band. How they are worked out: [README](https://github.com/amirbnash-star/trust-gate#how-the-score-works).', '', '| Claim | Score | Citation |', '|---|---|---|');
    const p = (x: number) => Math.round(x * 100);
    score.claims.forEach((c) => out.push(`| ${md(c.statement)} | ${p(c.mean)} (${p(c.lo)}–${p(c.hi)}) | ${CITE_LABEL[c.cite]} |`));
    out.push('');
  }

  out.push('## What this does not cover', '');
  if (!refs.length) out.push('- **No references were read from this file.** If it has some, check that the list sits under a "References" heading.');
  if (refs.length >= MAX_FILE_REFS) out.push(`- **Only the first ${MAX_FILE_REFS} references were checked.**`);
  if (file.truncated && score.claims.length) out.push(`- **Long file: claims come from the first ${file.analysedChars.toLocaleString('en')} of ${file.bodyChars.toLocaleString('en')} characters of the text.**`);
  if (score.claims.length && score.N < runsWanted) out.push(`- **Only ${score.N} of ${runsWanted} reviewer runs finished**, so the claim scores are less certain.`);
  if (score.claims.length) out.push('- Claims are a selection of the main ones, not every sentence. Reviewers are AI models reading abstracts, not full papers.');
  out.push('- "Found" means a matching record exists. It does not mean every detail of the reference is right.');
  out.push('- Retractions come from Crossref, which includes the Retraction Watch database. Only found references with a DOI are checked.');
  out.push('- "Not listed" is not a warning sign. The registries do not cover every book, report or web page, so check these yourself.', '');
  out.push('## Something wrong?', '', `If a result was wrong, or the check caught something you fixed, [tell us](${FEEDBACK_URL}). It takes two minutes and needs no text from your paper.`, '');

  return { report: out.join('\n'), summary: counts.join('\n') };
}

/** A LaTeX draft as text the checker can read: comments dropped, and the reference list put under a "References"
 * line. That list is the .bib files named by \bibliography or \addbibresource (read from next to the draft), or
 * an inline thebibliography. Files pulled in with \input or \include are not followed. */
/** Where the report sends readers to say what went wrong or right (the repo's issue forms). */
export const FEEDBACK_URL = 'https://github.com/amirbnash-star/trust-gate/issues/new/choose';

export function readTex(text: string, dir: string): string {
  const body = text.replace(/(?<!\\)%.*$/gm, '');
  const names = [...body.matchAll(/\\(?:bibliography|addbibresource)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g)]
    .flatMap((m) => m[1]!.split(',')).map((n) => n.trim()).filter(Boolean)
    .map((n) => (extname(n) ? n : n + '.bib'));
  if (names.length) {
    const bibs = names.map((n) => {
      const full = resolve(dir, n);
      if (extname(full).toLowerCase() !== '.bib') throw new Error(`the draft names ${n} as its bibliography, but only .bib files are read.`);
      if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`the draft names ${n} as its bibliography, but there is no file at ${full}. Put it next to the draft, or check the .bib on its own.`);
      return readFileSync(full, 'utf8');
    });
    return body + '\n\nReferences\n\n' + bibs.join('\n\n');
  }
  return body
    .replace(/\\begin\{thebibliography\}(?:\{[^}]*\})?/, '\n\nReferences\n')
    .replace(/\\end\{thebibliography\}/, '')
    .replace(/\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g, '\n[$1]');
}

/** Checks `path`, writes the report and returns a short summary for the terminal. */
export async function checkFile(path: string, cfg: Config, s: Services): Promise<string> {
  if (!path) throw new Error('give the path of a .md, .txt, .tex or .bib file.');
  const full = resolve(path), name = basename(full), ext = extname(full).toLowerCase();
  if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`there is no file at ${full}.`);
  if (!READABLE.includes(ext)) {
    throw new Error(`it reads .md, .txt, .tex and .bib files, not ${ext || 'files without an extension'}. `
      + (ext === '.pdf' ? 'Convert it first: pdftotext paper.pdf paper.txt' : 'Convert it first, for example: pandoc paper.docx -t plain -o paper.txt'));
  }
  if (statSync(full).size > MAX_BYTES) throw new Error('the file is over 2 MB.');
  const raw = readFileSync(full, 'utf8');
  const text = ext === '.tex' ? readTex(raw, dirname(full)) : raw;
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('the file and its bibliography are over 2 MB.');
  if (!text.trim()) throw new Error('the file is empty.');
  if (cfg.backend === 'api' && !cfg.apiKey) throw new Error('"backend" is set to "api" but no ANTHROPIC_API_KEY was found. Set "backend" to "auto" to use your Claude Code login.');

  const target = join(dirname(full), name + '.citation-report.md');
  // Checking again replaces an earlier report, but never a file that isn't one.
  if (existsSync(target) && !readFileSync(target, 'utf8').startsWith(TITLE)) throw new Error(`${target} exists and is not a Trust Gate report. Move it first.`);

  const start = Date.now();
  const res = await analyseAnswer(text, {
    ...s, runs: cfg.runs, maxClaims: Math.max(MIN_CLAIMS, cfg.maxClaims),
    file: { name, refsOnly: ext === '.bib', lookupsUntil: start + LOOKUP_MS, reviewsUntil: start + REVIEW_MS },
  });
  const checks = res.analysis.checks?.[0]?.checks ?? {};
  const notices = await findNotices(res.refs, checks, s.registry, Math.min(NOTICE_MS, start + NOTICES_END_MS - Date.now()));
  const { report, summary } = buildReport(name, res, cfg.runs, notices);
  writeFileSync(target, report, { mode: 0o600 });
  return `${summary}\nReport: ${target}`;
}
