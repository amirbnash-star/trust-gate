/* Claude calls, with the same request shape as Trust Ledger's src/server/claude/client.ts:
 * structured JSON output, adaptive thinking at the configured effort, server-side refusal fallback,
 * one retry on unusable JSON. */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import Anthropic from '@anthropic-ai/sdk';

export interface AskOptions<T> {
  prompt: string;
  schema: Record<string, unknown>;
  parse: (json: unknown) => T;
  maxTokens?: number;
}

export interface Asker {
  ask<T>(o: AskOptions<T>): Promise<T>;
  usage: { calls: number; inputTokens: number; outputTokens: number };
}

const SYSTEM = 'You are a careful research assistant helping check the evidence behind an AI-written answer. Reply with JSON only.';

export function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('Claude did not return JSON.');
    return JSON.parse(m[0]);
  }
}

export function createAsker(apiKey: string, model: string, effort: string): Asker {
  const client = new Anthropic({ apiKey, maxRetries: 3, timeout: 120_000 });
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };

  async function once<T>(o: AskOptions<T>): Promise<T> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const msg: any = await (client.beta.messages.create as any)({
      model,
      max_tokens: o.maxTokens ?? 8000,
      system: SYSTEM,
      messages: [{ role: 'user', content: o.prompt }],
      output_config: { effort, format: { type: 'json_schema', schema: o.schema } },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    usage.calls++;
    usage.inputTokens += (msg.usage?.input_tokens ?? 0) + (msg.usage?.cache_read_input_tokens ?? 0);
    usage.outputTokens += msg.usage?.output_tokens ?? 0;
    if (msg.stop_reason === 'refusal') throw new Error('Claude declined to review this answer.');
    const text = (msg.content as { type: string; text?: string }[]).flatMap((b) => (b.type === 'text' ? [b.text ?? ''] : [])).join('');
    return o.parse(parseJsonText(text));
  }

  return {
    usage,
    async ask<T>(o: AskOptions<T>) {
      try {
        return await once(o);
      } catch (err) {
        if (err instanceof Anthropic.APIError) throw err;
        return once(o); // unusable output: retry once
      }
    },
  };
}

/** Same contract, run through the Claude Code CLI on the user's own login (no API key needed).
 * The child loads no user settings, plugins, MCP servers, tools or skills, so it is quick and cannot
 * trigger this hook again (TRUST_GATE_CHILD is also checked by the hook). */
export function createCliAsker(model: string, bin = 'claude', timeoutMs = 150_000): Asker {
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };

  function once<T>(o: AskOptions<T>): Promise<T> {
    const args = [
      '-p', '--setting-sources', 'project', '--strict-mcp-config', '--tools', '', '--disable-slash-commands',
      '--no-session-persistence', '--model', model, '--output-format', 'json',
      '--system-prompt', SYSTEM, '--json-schema', JSON.stringify(o.schema),
    ];
    return new Promise<T>((resolve, reject) => {
      const child = spawn(bin, args, {
        cwd: tmpdir(), env: { ...process.env, TRUST_GATE_CHILD: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '', err = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('claude CLI timed out')); }, timeoutMs);
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => { clearTimeout(timer); reject(new Error('could not start claude CLI: ' + e.message)); });
      child.on('close', (code) => {
        clearTimeout(timer);
        try {
          const res = JSON.parse(out) as { is_error?: boolean; result?: string; structured_output?: unknown; usage?: { input_tokens?: number; output_tokens?: number } };
          if (res.is_error) throw new Error('claude CLI error: ' + String(res.result).slice(0, 120));
          usage.calls++;
          usage.inputTokens += res.usage?.input_tokens ?? 0;
          usage.outputTokens += res.usage?.output_tokens ?? 0;
          resolve(o.parse(res.structured_output ?? parseJsonText(String(res.result ?? ''))));
        } catch (e) {
          reject(e instanceof Error && (code === 0 || e.message.startsWith('claude CLI error: ')) ? e : new Error(`claude CLI exited ${code}: ${(err || out).slice(0, 160)}`));
        }
      });
      child.stdin.end(o.prompt);
    });
  }

  return {
    usage,
    async ask<T>(o: AskOptions<T>) {
      try { return await once(o); } catch { return once(o); }
    },
  };
}
