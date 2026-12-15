/* Reads the current turn from a Claude Code transcript (JSONL). Each content block is its own line.
 * A "turn" starts at the last user line that is a real prompt (text), not a tool result. */
import { readFileSync } from 'node:fs';

export interface Turn {
  /** Stable id of the prompt that started this turn (its uuid, or its line number). */
  key: string;
  /** All assistant text written since that prompt, in order. */
  text: string;
  /** Assistant text written after the most recent Trust Gate feedback, i.e. the latest version of the answer. */
  latest: string;
  /** Whether Claude ran /trust-gate:check or /trust-gate:trust-report in this turn. */
  ranTrustGate: boolean;
}

interface Line {
  type?: string;
  uuid?: string;
  isMeta?: boolean;
  message?: { role?: string; content?: unknown };
}

function textBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((b: { type?: string; text?: string }) => (b && b.type === 'text' && typeof b.text === 'string' ? [b.text] : []));
}

function isPrompt(l: Line): boolean {
  if (l.message?.role !== 'user' || l.isMeta) return false;
  const c = l.message.content;
  if (typeof c === 'string') return true;
  return Array.isArray(c) && c.some((b: { type?: string }) => b?.type === 'text') && !c.some((b: { type?: string }) => b?.type === 'tool_result');
}

const OWN_COMMAND = /trust-gate\.mjs["']?\s+--(?:check|report)\b/;

const runsTrustGate = (content: unknown) => Array.isArray(content) && content.some(
  (b: { type?: string; input?: { command?: unknown } }) => b?.type === 'tool_use' && OWN_COMMAND.test(String(b.input?.command ?? '')));

export const FEEDBACK_MARK = 'Trust Gate';

export function readTurn(jsonl: string): Turn {
  const lines: Line[] = [];
  for (const raw of jsonl.split('\n')) {
    if (!raw.trim()) continue;
    try { lines.push(JSON.parse(raw)); } catch { /* partial line */ }
  }
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    // Stop-hook feedback arrives as a user line too; it must not start a new turn.
    if (isPrompt(l) && !textBlocks(l.message?.content).join('').includes(FEEDBACK_MARK)) { start = i; break; }
  }
  const key = start >= 0 ? lines[start]!.uuid || 'line-' + start : 'none';
  const parts: string[] = [];
  let latestFrom = 0, ranTrustGate = false;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.message?.role === 'assistant') {
      parts.push(...textBlocks(l.message.content));
      ranTrustGate ||= runsTrustGate(l.message.content);
    }
    else if (l.message?.role === 'user' && textBlocks(l.message.content).join('').includes(FEEDBACK_MARK)) latestFrom = parts.length;
  }
  return { key, text: parts.join('\n\n').trim(), latest: parts.slice(latestFrom).join('\n\n').trim(), ranTrustGate };
}

export const readTurnFile = (path: string) => readTurn(readFileSync(path, 'utf8'));
