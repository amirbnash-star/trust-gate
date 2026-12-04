/* A local, append-only hash chain of gate decisions, in the spirit of Trust Ledger's ledger:
 * each entry carries the hash of the one before, so any edit breaks the chain. The answer itself is never
 * stored, only its SHA-256 fingerprint and the scores. */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hashOf } from '@/core/hash';

export interface LedgerEntry {
  i: number;
  t: string;
  session: string;
  turn: string;
  answerHash: string;
  method: string;
  decision: 'pass' | 'revise' | 'pass-after-max' | 'error';
  attempt: number;
  overall: number;
  claims: { statement: string; mean: number; lo: number; hi: number; tier: string; cite: string }[];
  note?: string;
  prev: string;
  hash: string;
}

const GENESIS = '0'.repeat(64);

export function readLedger(path: string): LedgerEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l) as LedgerEntry]; } catch { return []; }
  });
}

export function appendLedger(path: string, e: Omit<LedgerEntry, 'i' | 'prev' | 'hash'>): LedgerEntry {
  mkdirSync(dirname(path), { recursive: true });
  const all = readLedger(path);
  const last = all[all.length - 1];
  const body = { ...e, i: last ? last.i + 1 : 0, prev: last ? last.hash : GENESIS };
  const entry: LedgerEntry = { ...body, hash: hashOf(body) };
  appendFileSync(path, JSON.stringify(entry) + '\n', { mode: 0o600 });
  return entry;
}

/** Index of the first entry whose hash or link is wrong, or -1 if the chain is intact. */
export function verifyLedger(entries: LedgerEntry[]): number {
  let prev = GENESIS;
  for (let k = 0; k < entries.length; k++) {
    const { hash, ...body } = entries[k]!;
    if (body.prev !== prev || hashOf(body) !== hash) return k;
    prev = hash;
  }
  return -1;
}
