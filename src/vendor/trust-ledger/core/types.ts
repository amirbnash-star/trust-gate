/* Shared data shapes. These mirror the prototype's state objects exactly, because the ledger hashes them. */

export type SourceType =
  | 'systematic-review'
  | 'peer-reviewed'
  | 'government'
  | 'book'
  | 'preprint'
  | 'news'
  | 'other'
  | 'blog';

export type Stance = 'supports' | 'contradicts' | 'mentions';
export type Tier = 'strong' | 'moderate' | 'thin' | 'contested';

/** A source as quoted by Claude in a run. `year` is '' when unknown. */
export interface QuotedSource {
  title: string;
  authors?: string;
  year?: number | string;
  venue?: string;
  type?: string;
  stance?: string;
  doi?: string;
}

export interface RunClaim {
  id: string;
  text: string;
  sources?: QuotedSource[];
}

export interface Run {
  i: number;
  model?: string;
  answer?: string;
  claims: RunClaim[];
}

export interface Cluster {
  id: string;
  statement: string;
  members: string[];
  conflictsWith?: string[];
}

export interface Consensus {
  summary?: string;
  clusters: Cluster[];
}

/** Result of checking one source against PubMed. */
export type SourceCheck =
  | {
      status: 'verified';
      match: 'exact' | 'close';
      pmid: string;
      doi: string;
      title: string;
      journal: string;
      year: number | '';
      type: SourceType;
    }
  | { status: 'not_found'; candidates: number }
  | { status: 'not_checked'; reason?: string }
  /** PubMed couldn't be searched for this source; scored like an unchecked source (×0.5). */
  | { status: 'error'; reason?: string };

export interface CheckRecord {
  method: string;
  source: string;
  checkedAt: string;
  checks: Record<string, SourceCheck>;
  scores?: Record<string, unknown[]>;
}

export interface Seal {
  method: string;
  document?: string;
  merkleRoot: string;
  agreement: number;
  scores: Record<string, unknown[]>;
}

/* ---------- Documents ---------- */
export interface DocRef {
  id: string;
  marker: string;
  title: string;
  authors: string;
  year: number | '';
  venue: string;
  doi: string;
  type: SourceType;
}

export interface DocClaim {
  id: string;
  text: string;
  quote?: string;
  markers?: string[];
  refs?: string[];
}

export interface DocFile {
  name: string;
  size: number;
  type: string;
  textHash: string;
  chars: number;
  bodyChars: number;
  analysedChars: number;
  truncated: boolean;
}

export interface DocExtract {
  hasRefs: boolean;
  refs: DocRef[];
  claims: DocClaim[];
}

export interface Verdict {
  id: string;
  verdict?: string;
  source?: string | null;
  note?: string;
}

export interface DocRun {
  i: number;
  model?: string;
  verdicts: Verdict[];
}

/* ---------- Analyses ---------- */
export interface QuestionAnalysis {
  id: string;
  kind?: 'question';
  example?: boolean;
  question: string;
  createdAt: string;
  runs: Run[];
  consensus: Consensus;
  checks?: CheckRecord[];
  seal?: Seal;
}

export interface DocumentAnalysis {
  id: string;
  kind: 'document';
  question: string;
  createdAt: string;
  doc: { file: DocFile; extract: DocExtract };
  runs: DocRun[];
  checks?: CheckRecord[];
  seal?: Seal;
}

export type Analysis = QuestionAnalysis | DocumentAnalysis;

/* ---------- Ledger ---------- */
export type BlockKind = 'genesis' | 'run' | 'consensus' | 'check' | 'seal' | 'document' | 'extract' | 'tombstone';

export interface BlockHead {
  i: number;
  t: string;
  kind: BlockKind;
  analysisId: string | null;
  ref: string;
  prev: string;
  payloadHash: string;
}

export interface Block extends BlockHead {
  hash: string;
}

export interface BlockCheck {
  i: number;
  ok: boolean;
  payloadOk: boolean;
  hashOk: boolean;
  linkOk: boolean;
}
