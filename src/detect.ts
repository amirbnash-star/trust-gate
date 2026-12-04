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
  const t = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^[ \t#*_]*(?:\d+\.?\s*)?(?:references|reference list|bibliography|works cited|literature cited|sources|citations)[ \t*_]*:?[ \t*_]*$/gim, 'References');
  return splitDocument(t);
}
