/* Decides whether an answer carries scholarly citations, and splits it into body and reference list.
 * Plain web links ("Sources: https://...") alone do not trigger a check; DOIs, PMIDs, author–year
 * citations, or numbered markers with a reference list do. */
import { splitDocument, type SplitDocument } from '@/core/split-document';

const DOI = /\b10\.\d{4,9}\/[^\s"'<>)\]]+/;
const PMID = /\bPMID[:\s]*\d{4,9}\b|pubmed\.ncbi\.nlm\.nih\.gov\/\d+/i;
const ET_AL = /\bet al\.?,?\s*\(?(?:19|20)\d{2}/;
const AUTHOR_YEAR = /\(\s*[A-Z][A-Za-z'’-]+(?:\s+(?:and|&)\s+[A-Z][A-Za-z'’-]+)?(?:\s+et al\.?)?,?\s+(?:19|20)\d{2}[a-z]?\s*[);]/;
const NUM_MARKER = /\[\d{1,3}(?:[,–-]\s*\d{1,3})*\]/;
const REF_HEADING = /^[ \t#*_]*(?:\d+\.?\s*)?(references|reference list|bibliography|works cited|literature cited|sources|citations)[ \t*_]*:?[ \t*_]*$/im;

export interface Detection {
  cited: boolean;
  reasons: string[];
}

export function detectCitations(text: string): Detection {
  const reasons: string[] = [];
  if (DOI.test(text)) reasons.push('doi');
  if (PMID.test(text)) reasons.push('pmid');
  if (ET_AL.test(text)) reasons.push('et-al');
  if (AUTHOR_YEAR.test(text)) reasons.push('author-year');
  if (NUM_MARKER.test(text) && REF_HEADING.test(text)) reasons.push('numbered-refs');
  return { cited: reasons.length > 0, reasons };
}

/** Markdown answers use headings like "## Sources" or "**References**"; turn them into a bare
 * "References" line so Trust Ledger's splitter (which must stay identical to the app's) finds them. */
export function prepareAnswer(text: string): SplitDocument {
  return splitDocument(withBareHeadings(text));
}

const withBareHeadings = (text: string) =>
  text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^[ \t#*_]*(?:\d+\.?\s*)?(?:references|reference list|bibliography|works cited|literature cited|sources|citations)[ \t*_]*:?[ \t*_]*$/gim, 'References');

/** The whole reference list of a document, or '' if it has none. splitDocument keeps only the first 20,000
 * characters, and finds no list at all when it takes up most of the file; a file check needs both. */
export function referenceList(text: string): string {
  const plain = withBareHeadings(text);
  const strict = /^[ \t#*_]*(?:\d+\.?\s*)?(?:references|reference list|bibliography|works cited|literature cited)[ \t*_]*:?[ \t*_]*$/im;
  if (!splitDocument(plain).hasRefs && !strict.test(text)) return '';
  return plain.split(/^References$/m).slice(1).pop()?.trim() || '';
}

/** Cuts a reference list into parts of at most `max` characters, between entries where they can be told apart. */
export function splitReferences(list: string, max = 6000): string[] {
  const parts: string[] = [];
  let rest = list.trim();
  while (rest.length > max) {
    const head = rest.slice(0, max);
    // A blank line, a numbered, bulleted or BibTeX entry, a line that ends a sentence, or any line break.
    const cut = [/\n\s*\n/g, /\n(?=\s*(?:\[\d+\]|\d+[.)]|[-*•]|@\w+\s*\{))/g, /(?<=[.\d])\n(?=\p{Lu})/gu, /\n/g]
      .map((re) => [...head.matchAll(re)].pop()?.index ?? -1)
      .find((i) => i > max * 0.3) ?? max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}
