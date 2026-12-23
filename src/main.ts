/* Trust Gate Stop hook. Claude Code runs this when Claude finishes an answer.
 * - No scholarly citations in the answer: exits silently.
 * - Citations present: scores the answer with Trust Ledger's method and either lets it through with a score
 *   card, or blocks it with revision instructions (at most maxRevisions times per prompt).
 * - Any failure lets the answer through with a note: the gate never traps you in a loop.
 * `node trust-gate.mjs --report` prints recent decisions and verifies the local hash chain.
 * `node trust-gate.mjs --check <file>` checks every reference in a file and saves a report next to it. */
import { join } from 'node:path';
import { sha256 } from '@/core/hash';
import { DOC_METHOD } from '@/core/score-constants';
import { createEutils, type PubMedClient } from '@/server/pubmed/eutils';
import { checkFile } from './check';
import { createAsker, createCliAsker, type Asker } from './claude';
import { loadConfig, type Config, CONFIG_PATH } from './config';
import { rankCited, suggestSources, type Suggestion } from './credible';
import { detectCitations } from './detect';
import { revisionPrompt, scoreCard, summarise, CITE_LABEL } from './gate';
import { appendLedger, readLedger, verifyLedger } from './ledger';
import { analyseAnswer } from './pipeline';
import { createRegistry, type RegistryClient } from './registry';
import { getBlocks, setBlocks } from './state';
import { readTurnFile } from './transcript';

export interface HookInput {
  session_id?: string;
  transcript_path?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: string;
}

export interface HookOutput {
  decision?: 'block';
  reason?: string;
  systemMessage?: string;
}

export interface Services {
  asker: Asker;
  pubmed: PubMedClient;
  registry: RegistryClient;
}

const useApi = (cfg: Config) => cfg.backend === 'api' || (cfg.backend === 'auto' && !!cfg.apiKey);

export function makeServices(cfg: Config, registryTimeoutMs?: number): Services {
  return {
    asker: useApi(cfg) ? createAsker(cfg.apiKey, cfg.model, cfg.effort) : createCliAsker(cfg.model, cfg.claudeBin),
    pubmed: createEutils({ email: cfg.ncbiEmail || undefined, apiKey: cfg.ncbiApiKey || undefined }),
    registry: createRegistry({ timeoutMs: registryTimeoutMs }),
  };
}

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${Math.round(ms / 1000)}s`)), ms).unref())]);

export async function runGate(
  input: HookInput, cfg: Config, services: (c: Config) => Services = makeServices, timeoutMs = 270_000,
): Promise<HookOutput | null> {
  if (!cfg.enabled || cfg.trigger === 'off' || process.env.TRUST_GATE_CHILD) return null;

  let turnKey = 'none', text = '';
  if (input.transcript_path) {
    try {
      const turn = readTurnFile(input.transcript_path);
      // A summary of our own report repeats the bad citations it lists: don't score it again.
      if (turn.ranTrustGate) return null;
      turnKey = turn.key;
      text = turn.latest || turn.text;
    } catch { /* fall back below */ }
  }
  if (!text && input.last_assistant_message) text = input.last_assistant_message;
  if (!text || !detectCitations(text).cited) return null;

  const session = input.session_id || 'unknown';
  const ledgerPath = join(cfg.dataDir, 'ledger.jsonl');
  const answerHash = sha256(text);

  if (cfg.backend === 'api' && !cfg.apiKey) {
    return { systemMessage: `Trust Gate: this answer cites sources but could not be scored, because backend is "api" and no ANTHROPIC_API_KEY was found (looked in the environment${cfg.envFile ? ' and ' + cfg.envFile : ''}). Set "envFile" in ${CONFIG_PATH}, or set "backend" to "auto".` };
  }

  const attempt = getBlocks(cfg.dataDir, session, turnKey);
  try {
    const s = services(cfg);
    return await withTimeout((async (): Promise<HookOutput> => {
      const res = await analyseAnswer(text, { ...s, runs: cfg.runs, maxClaims: cfg.maxClaims });
      const sum = summarise(res.score);
      const ranked = rankCited(res.score);
      const card = scoreCard(res.score, sum, ranked);
      const record = (decision: 'pass' | 'revise' | 'pass-after-max', note?: string) => appendLedger(ledgerPath, {
        t: new Date().toISOString(), session, turn: turnKey, answerHash, method: DOC_METHOD, decision, attempt,
        overall: Math.round(sum.overall * 1000) / 1000,
        claims: res.score.claims.map((c) => ({
          statement: c.statement, mean: Math.round(c.mean * 1000) / 1000, lo: Math.round(c.lo * 1000) / 1000,
          hi: Math.round(c.hi * 1000) / 1000, tier: c.tier, cite: c.cite,
        })),
        ...(note ? { note } : {}),
      });

      if (!sum.low.length) {
        record('pass');
        return { systemMessage: card };
      }
      if (attempt >= cfg.maxRevisions) {
        record('pass-after-max');
        const list = sum.low.slice(0, 5).map((c) => `"${c.statement.slice(0, 80)}" (${Math.round(c.mean * 100)}, ${CITE_LABEL[c.cite]})`).join('; ');
        return { systemMessage: `${card}\nWarning: ${sum.low.length} claim(s) still score low after ${attempt} revision(s): ${list}` };
      }

      const suggestions: Record<string, Suggestion[]> = {};
      for (const c of sum.low.slice(0, 5)) {
        try { suggestions[c.id] = await suggestSources(c.statement, s.pubmed, cfg.suggestions); } catch { /* skip */ }
      }
      setBlocks(cfg.dataDir, session, turnKey, attempt + 1);
      record('revise');
      return {
        decision: 'block',
        reason: revisionPrompt(sum, ranked, suggestions, attempt + 1, cfg.maxRevisions, res.wrongDoi),
        systemMessage: `${card}\n${sum.low.length} low-value claim(s): sending the answer back for revision ${attempt + 1} of ${cfg.maxRevisions}.`,
      };
    })(), timeoutMs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      appendLedger(ledgerPath, {
        t: new Date().toISOString(), session, turn: turnKey, answerHash, method: DOC_METHOD, decision: 'error', attempt,
        overall: 0, claims: [], note: msg.slice(0, 200),
      });
    } catch { /* ledger unwritable */ }
    return { systemMessage: `Trust Gate could not score this answer (${msg.slice(0, 160)}). It was let through unchecked.` };
  }
}

function report(cfg: Config, n: number): string {
  const entries = readLedger(join(cfg.dataDir, 'ledger.jsonl'));
  const bad = verifyLedger(entries);
  const out = [
    `Trust Gate ledger: ${entries.length} entries, chain ${bad < 0 ? 'intact' : 'BROKEN at entry ' + bad}`,
    `Settings: runs=${cfg.runs} maxRevisions=${cfg.maxRevisions} model=${cfg.model} effort=${cfg.effort} enabled=${cfg.enabled} reviewer=${useApi(cfg) ? 'API key' : 'claude CLI (your Claude Code login)'}`,
  ];
  for (const e of entries.slice(-n)) {
    out.push(`#${e.i} ${e.t} ${e.decision}${e.attempt ? ' (after ' + e.attempt + ' revision' + (e.attempt > 1 ? 's' : '') + ')' : ''} overall ${Math.round(e.overall * 100)}/100, ${e.claims.length} claims${e.note ? ' — ' + e.note : ''}`);
    for (const c of e.claims) out.push(`    ${Math.round(c.mean * 100)} [${Math.round(c.lo * 100)}–${Math.round(c.hi * 100)}] ${c.tier}/${c.cite}: ${c.statement.slice(0, 100)}`);
  }
  return out.join('\n');
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function cli() {
  const cfg = loadConfig();
  if (process.argv.includes('--report')) {
    const i = process.argv.indexOf('--report');
    console.log(report(cfg, Number(process.argv[i + 1]) || 10));
    return;
  }
  const c = process.argv.indexOf('--check');
  if (c >= 0) {
    try {
      // Claude Code stops a command after 10 minutes, so give up just before that with a clear message.
      console.log(await withTimeout(checkFile(process.argv[c + 1] ?? '', cfg, makeServices(cfg, 30_000)), 570_000));
    } catch (err) {
      console.log(`Trust Gate could not check this file: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }
  let input: HookInput = {};
  try { input = JSON.parse(await readStdin()); } catch { /* no input */ }
  const out = await runGate(input, cfg);
  if (out) process.stdout.write(JSON.stringify(out));
}

if (process.env.TRUST_GATE_NO_CLI !== '1') {
  cli().then(() => process.exit(), (err) => {
    process.stdout.write(JSON.stringify({ systemMessage: 'Trust Gate failed: ' + String(err).slice(0, 160) }));
    process.exit(0);
  });
}
