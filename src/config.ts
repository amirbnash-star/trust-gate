/* Settings. Read from ~/.config/trust-gate/config.json, then TRUST_GATE_* environment variables.
 * The API key and NCBI details come from the environment or from `envFile` (Trust Ledger's .env by default),
 * so the key is never copied into this plugin's own files. */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Trigger = 'scholarly' | 'off';
export type Backend = 'auto' | 'api' | 'cli';

export interface Config {
  enabled: boolean;
  trigger: Trigger;
  /** Independent reviewer runs per claim (Trust Ledger's N). */
  runs: number;
  /** How many times one answer can be sent back before it is let through with a warning. */
  maxRevisions: number;
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Max claims taken from one answer. */
  maxClaims: number;
  /** Stronger sources suggested per weak claim. */
  suggestions: number;
  /** auto: the API when a key is found, otherwise the claude CLI on your Claude Code login. */
  backend: Backend;
  claudeBin: string;
  envFile: string;
  apiKey: string;
  ncbiEmail: string;
  ncbiApiKey: string;
  dataDir: string;
}

export const CONFIG_PATH = join(homedir(), '.config/trust-gate/config.json');

const DEFAULTS = {
  enabled: true,
  trigger: 'scholarly' as Trigger,
  runs: 3,
  maxRevisions: 2,
  model: 'claude-sonnet-5-5',
  effort: 'low' as Config['effort'],
  maxClaims: 12,
  suggestions: 3,
  envFile: join(homedir(), 'Downloads/trust-ledger/.env'),
};

/** Minimal .env reader: KEY=value, optional quotes, # comments. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2]!;
    const q = v.match(/^(['"])(.*)\1$/);
    if (q) v = q[2]!;
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]!] = v;
  }
  return out;
}

const num = (v: unknown, d: number, lo: number, hi: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env, path = CONFIG_PATH): Config {
  let file: Record<string, unknown> = {};
  if (existsSync(path)) {
    try { file = JSON.parse(readFileSync(path, 'utf8')); } catch { /* bad file: use defaults */ }
  }
  const pick = (k: string) => env['TRUST_GATE_' + k.replace(/[A-Z]/g, (c) => '_' + c).toUpperCase()] ?? file[k];

  const envFile = String(pick('envFile') ?? DEFAULTS.envFile).replace(/^~(?=\/)/, homedir());
  let fromFile: Record<string, string> = {};
  if (existsSync(envFile)) {
    try { fromFile = parseEnvFile(readFileSync(envFile, 'utf8')); } catch { /* unreadable */ }
  }
  const secret = (k: string) => {
    const v = env[k] || fromFile[k] || '';
    return /replace-me|^you@example/.test(v) ? '' : v;
  };

  const effort = String(pick('effort') ?? DEFAULTS.effort);
  const trigger = String(pick('trigger') ?? DEFAULTS.trigger);
  const enabled = pick('enabled');
  const backend = String(pick('backend') ?? 'auto');
  return {
    enabled: enabled === undefined ? DEFAULTS.enabled : !/^(0|false|off|no)$/i.test(String(enabled)),
    trigger: trigger === 'off' ? 'off' : 'scholarly',
    runs: num(pick('runs'), DEFAULTS.runs, 1, 7),
    maxRevisions: num(pick('maxRevisions'), DEFAULTS.maxRevisions, 0, 5),
    model: String(pick('model') ?? DEFAULTS.model),
    effort: (['low', 'medium', 'high', 'xhigh', 'max'].includes(effort) ? effort : DEFAULTS.effort) as Config['effort'],
    maxClaims: num(pick('maxClaims'), DEFAULTS.maxClaims, 1, 40),
    suggestions: num(pick('suggestions'), DEFAULTS.suggestions, 0, 5),
    backend: (['api', 'cli'].includes(backend) ? backend : 'auto') as Backend,
    claudeBin: String(pick('claudeBin') ?? 'claude'),
    envFile,
    apiKey: secret('ANTHROPIC_API_KEY'),
    ncbiEmail: secret('NCBI_EMAIL'),
    ncbiApiKey: secret('NCBI_API_KEY'),
    dataDir: String(env.CLAUDE_PLUGIN_DATA || join(homedir(), '.local/share/trust-gate')),
  };
}
